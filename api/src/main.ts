import * as dns from 'dns';
try {
  dns.setDefaultResultOrder('ipv4first');
} catch {
  // Ignore on runtimes that do not support setDefaultResultOrder
}

import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';

import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { AppModule } from './app.module';
import { GlobalExceptionFilter } from './common/filters/global-exception.filter';
import { SecurityConfigValidator } from './common/utils/security-config.validator';

async function bootstrap() {
  const logger = new Logger('Bootstrap');

  // Comprehensive fail-fast startup security validation
  const validation = SecurityConfigValidator.validateEnvironment();
  if (!validation.valid && process.env.NODE_ENV === 'production') {
    logger.error(
      '[FATAL] Production security configuration check failed. Refusing to boot.',
    );
    process.exit(1);
  }

  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({
      bodyLimit: 30 * 1024 * 1024, // 30MB
    }),
    { rawBody: true },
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
  logger.log(
    `ClixPro CRM API server running on port ${port} (0.0.0.0:${port})`,
  );
}
void bootstrap();
