import * as dns from 'dns';
try {
  dns.setDefaultResultOrder('ipv4first');
} catch {
  // Ignore on runtimes that do not support setDefaultResultOrder
}

import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';

import { ConsoleLogger, Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { config as loadDotEnv } from 'dotenv';
import Redis from 'ioredis';
import { join } from 'path';
import { GlobalExceptionFilter } from './common/filters/global-exception.filter';
import { SecurityConfigValidator } from './common/utils/security-config.validator';

const noisyStartupContexts = new Set([
  'InstanceLoader',
  'RoutesResolver',
  'RouterExplorer',
]);

class ApplicationLogger extends ConsoleLogger {
  log(message: unknown, ...optionalParams: unknown[]): void {
    const context = optionalParams.at(-1);
    if (typeof context === 'string' && noisyStartupContexts.has(context)) {
      return;
    }
    super.log(message, ...optionalParams);
  }
}

type RedisStartupStatus = 'connected' | 'not configured' | 'unavailable';

function loadEnvironment(): void {
  const apiRoot = join(__dirname, '..');
  loadDotEnv({
    path: [join(apiRoot, '.env.local'), join(apiRoot, '.env')],
    quiet: true,
  });
}

async function checkRedisAtStartup(
  logger: Logger,
): Promise<RedisStartupStatus> {
  const redisUrl = process.env.REDIS_URL?.trim();
  const isProduction = process.env.NODE_ENV === 'production';

  if (!redisUrl) {
    process.env.REDIS_RUNTIME_AVAILABLE = 'false';
    if (isProduction) {
      throw new Error('[FATAL] REDIS_URL is mandatory in production.');
    }
    return 'not configured';
  }

  const parsedUrl = new URL(redisUrl);
  const isTls = parsedUrl.protocol === 'rediss:';
  if (!['redis:', 'rediss:'].includes(parsedUrl.protocol)) {
    throw new Error(
      '[FATAL] REDIS_URL must use the redis:// or rediss:// protocol.',
    );
  }
  const isLocal = ['localhost', '127.0.0.1', '::1'].includes(
    parsedUrl.hostname,
  );
  if (
    !isProduction &&
    !isLocal &&
    process.env.ALLOW_REMOTE_REDIS_IN_DEVELOPMENT !== 'true'
  ) {
    process.env.REDIS_RUNTIME_AVAILABLE = 'false';
    logger.warn(
      '[QUEUE] Remote REDIS_URL refused outside production. Set ALLOW_REMOTE_REDIS_IN_DEVELOPMENT=true only for an explicitly isolated non-production Redis instance.',
    );
    return 'unavailable';
  }

  const redactedTarget = `${parsedUrl.protocol}//${parsedUrl.hostname}:${parsedUrl.port || '6379'}`;
  const maxAttempts = isProduction ? 3 : 1;
  const connectTimeout = isProduction ? 10000 : 1500;
  let lastFailureReason = 'Unknown Redis connection error';

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let lastClientError: Error | undefined;
    const client = new Redis(redisUrl, {
      lazyConnect: true,
      enableOfflineQueue: false,
      enableReadyCheck: false,
      maxRetriesPerRequest: 0,
      connectTimeout,
      tls: isTls
        ? {
            rejectUnauthorized:
              process.env.REDIS_TLS_REJECT_UNAUTHORIZED !== 'false',
          }
        : undefined,
      retryStrategy: () => null,
    });
    // Capture the underlying connection error so ioredis's generic
    // "Connection is closed." doesn't hide the real cause (e.g. ENOTFOUND,
    // ETIMEDOUT, WRONGPASS, TLS handshake errors), while still preventing
    // unhandled error event crashes.
    client.on('error', (err: Error) => {
      lastClientError = err;
    });

    try {
      await client.connect();
      await client.ping();
      await client.quit();
      process.env.REDIS_RUNTIME_AVAILABLE = 'true';
      return 'connected';
    } catch (error: unknown) {
      client.disconnect(false);
      const primaryError = lastClientError ?? error;
      const errObj = primaryError as { code?: string; message?: string };
      const code = errObj?.code ? `[${errObj.code}] ` : '';
      const message =
        primaryError instanceof Error
          ? primaryError.message
          : String(primaryError);
      lastFailureReason = `${code}${message}`;

      if (attempt < maxAttempts) {
        logger.warn(
          `[QUEUE] Redis readiness attempt ${attempt}/${maxAttempts} failed for ${redactedTarget}: ${lastFailureReason}. Retrying...`,
        );
        await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
      }
    }
  }

  process.env.REDIS_RUNTIME_AVAILABLE = 'false';
  if (isProduction) {
    throw new Error(
      `[FATAL] Production Redis readiness check failed (${redactedTarget}): ${lastFailureReason}`,
    );
  }
  return 'unavailable';
}

async function bootstrap() {
  loadEnvironment();
  const applicationLogger = new ApplicationLogger('ClixProCRM', {
    logLevels: ['log', 'warn', 'error'],
  });
  const logger = new Logger('Bootstrap');

  const redisStatus = await checkRedisAtStartup(logger);
  process.env.REDIS_RUNTIME_STATUS = redisStatus;

  // Comprehensive fail-fast startup security validation
  const validation = SecurityConfigValidator.validateEnvironment();
  if (!validation.valid && process.env.NODE_ENV === 'production') {
    logger.error(
      '[FATAL] Production security configuration check failed. Refusing to boot.',
    );
    process.exit(1);
  }

  // Import after environment and Redis readiness are known so QueueModule can
  // omit all BullMQ clients/workers in safe development mode.
  const { AppModule } = await import('./app.module.js');
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({
      bodyLimit: 30 * 1024 * 1024, // 30MB
    }),
    { rawBody: true, logger: applicationLogger },
  );

  // Register fastify-multipart to support file uploads
  type FastifyRegisterPlugin = Parameters<typeof app.register>[0];
  await app.register(multipart as unknown as FastifyRegisterPlugin, {
    limits: {
      fileSize: 25 * 1024 * 1024, // 25MB
    },
  });

  // Register @fastify/helmet for production security headers
  await app.register(helmet as unknown as FastifyRegisterPlugin, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'https:'],
        scriptSrc: ["'self'", 'https://checkout.razorpay.com'],
        frameSrc: [
          "'self'",
          'https://api.razorpay.com',
          'https://checkout.razorpay.com',
        ],
        connectSrc: ["'self'", 'https:', 'https://api.razorpay.com'],
      },
    },
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    hsts: {
      maxAge: 31536000,
      includeSubDomains: true,
      preload: true,
    },
    frameguard: {
      action: 'sameorigin',
    },
    referrerPolicy: {
      policy: 'strict-origin-when-cross-origin',
    },
  });

  const defaultOrigins = [
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'https://clixprocrm.vercel.app',
  ];

  const envOrigins = process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(',')
        .map((origin) => origin.trim())
        .filter(Boolean)
    : [];

  const allowedOrigins = Array.from(
    new Set([...defaultOrigins, ...envOrigins]),
  );

  app.enableCors({
    origin: (origin, callback) => {
      // Allow requests with no origin (like mobile apps, curl, server-to-server)
      if (!origin) {
        return callback(null, true);
      }

      const isAllowed =
        allowedOrigins.includes(origin) ||
        origin.endsWith('.vercel.app') ||
        /^http:\/\/localhost(:\d+)?$/.test(origin) ||
        /^http:\/\/127\.0\.0\.1(:\d+)?$/.test(origin);

      if (isAllowed) {
        return callback(null, true);
      }
      return callback(
        new Error(`CORS error: Origin ${origin} not allowed`),
        false,
      );
    },
    credentials: true,
    methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Currency',
      'X-Tenant-Id',
      'X-Remember-Me',
      'x-remember-me',
      'X-Client-Info',
      'X-Requested-With',
      'Accept',
      'Origin',
    ],
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
    }),
  );

  app.useGlobalFilters(new GlobalExceptionFilter());

  app.setGlobalPrefix('api');

  // Enable graceful shutdown lifecycle hooks for Prisma, BullMQ, and Fastify
  app.enableShutdownHooks();

  const port = parseInt(process.env.PORT || '4000', 10);
  await app.listen(port, '0.0.0.0');
  const environment = process.env.NODE_ENV || 'development';
  const queueStatus =
    process.env.REDIS_RUNTIME_AVAILABLE === 'true'
      ? 'available'
      : 'unavailable';
  logger.log(
    `[STARTUP] API port=${port} | Database=connected | Redis=${redisStatus} | Queues=${queueStatus} | Environment=${environment}`,
  );
}
void bootstrap().catch((error: unknown) => {
  const logger = new Logger('Bootstrap');
  logger.error(
    error instanceof Error ? error.message : 'Unexpected startup failure',
  );
  const port = parseInt(process.env.PORT || '4000', 10);
  const environment = process.env.NODE_ENV || 'development';
  const redisStatus =
    process.env.REDIS_RUNTIME_STATUS ||
    (process.env.REDIS_URL ? 'unavailable' : 'not configured');
  const queueStatus =
    process.env.REDIS_RUNTIME_AVAILABLE === 'true'
      ? 'available'
      : 'unavailable';
  logger.error(
    `[STARTUP FAILED] API port=${port} | Database=unavailable | Redis=${redisStatus} | Queues=${queueStatus} | Environment=${environment}`,
  );
  process.exitCode = 1;
});
