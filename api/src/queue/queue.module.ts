import { BullModule } from '@nestjs/bullmq';
import {
  DynamicModule,
  Global,
  Logger,
  Module,
  Provider,
  forwardRef,
} from '@nestjs/common';
import { BillingModule } from '../common/billing/billing.module';
import { EmailModule } from '../email/email.module';
import { LeadsModule } from '../leads/leads.module';
import { PrismaModule } from '../prisma/prisma.module';
import { WorkspaceModule } from '../workspace/workspace.module';
import { EmailQueueProcessor } from './processors/email-queue.processor';
import { ImportQueueProcessor } from './processors/import-queue.processor';
import { MediaQueueProcessor } from './processors/media-queue.processor';
import { WebhookQueueProcessor } from './processors/webhook-queue.processor';
import { EmailQueueProducer } from './producers/email-queue.producer';
import { ImportQueueProducer } from './producers/import-queue.producer';
import { MediaQueueProducer } from './producers/media-queue.producer';
import { WebhookQueueProducer } from './producers/webhook-queue.producer';
import { QUEUE_NAMES } from './queue.constants';
import { QueueMetricsService } from './services/queue-metrics.service';

const logger = new Logger('QueueModule');

/**
 * Helper to parse a standard redis:// or rediss:// connection URI into
 * BullMQ / ioredis connection options.
 */
function parseRedisUrl(redisUrl: string) {
  try {
    const url = new URL(redisUrl);
    const isTls = url.protocol === 'rediss:';
    const isStandard = url.protocol === 'redis:';

    if (!isTls && !isStandard) {
      throw new Error(
        `Unsupported Redis protocol: "${url.protocol}". Expected "redis:" or "rediss:".`,
      );
    }

    const host = url.hostname || '127.0.0.1';
    const port = url.port ? parseInt(url.port, 10) : 6379;
    const username = url.username
      ? decodeURIComponent(url.username)
      : undefined;
    const password = url.password
      ? decodeURIComponent(url.password)
      : undefined;
    const db =
      url.pathname && url.pathname.length > 1
        ? parseInt(url.pathname.slice(1), 10)
        : 0;

    return {
      host,
      port,
      username,
      password,
      db: isNaN(db) ? 0 : db,
      tls: isTls
        ? {
            rejectUnauthorized:
              process.env.REDIS_TLS_REJECT_UNAUTHORIZED !== 'false',
          }
        : undefined,
      maxRetriesPerRequest: null,
      enableReadyCheck: false,
      lazyConnect: true,
      enableOfflineQueue: false,
      retryStrategy: (times: number) => {
        if (times > 10) {
          logger.warn(
            `[QUEUE] Redis connection retry limit reached (${times} attempts). Halting reconnect attempts.`,
          );
          return null;
        }
        return Math.min(times * 1000, 10000);
      },
    };
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    logger.error(`Failed to parse REDIS_URL: ${errorMsg}`);
    throw err;
  }
}

const queueProducersAndMetrics: Provider[] = [
  EmailQueueProducer,
  ImportQueueProducer,
  WebhookQueueProducer,
  MediaQueueProducer,
  QueueMetricsService,
];

@Global()
@Module({})
export class QueueModule {
  static register(): DynamicModule {
    const isProduction = process.env.NODE_ENV === 'production';
    const redisUrl = process.env.REDIS_URL;
    const redisAvailable = process.env.REDIS_RUNTIME_AVAILABLE === 'true';

    if (isProduction && (!redisUrl || !redisAvailable)) {
      throw new Error(
        '[FATAL] Production requires a configured and reachable REDIS_URL for BullMQ.',
      );
    }

    if (!redisUrl || !redisAvailable) {
      logger.warn(
        '[QUEUE] BullMQ unavailable: Redis was not configured or did not pass the startup check. Producers report unavailable and no queue clients or workers were created.',
      );
      return {
        module: QueueModule,
        global: true,
        providers: queueProducersAndMetrics,
        exports: queueProducersAndMetrics,
      };
    }

    const processors: Provider[] = [
      EmailQueueProcessor,
      ImportQueueProcessor,
      WebhookQueueProcessor,
      MediaQueueProcessor,
    ];

    return {
      module: QueueModule,
      global: true,
      imports: [
        PrismaModule,
        forwardRef(() => LeadsModule),
        forwardRef(() => BillingModule),
        forwardRef(() => WorkspaceModule),
        forwardRef(() => EmailModule),
        BullModule.forRoot({ connection: parseRedisUrl(redisUrl) }),
        BullModule.registerQueue(
          { name: QUEUE_NAMES.EMAIL },
          { name: QUEUE_NAMES.IMPORT },
          { name: QUEUE_NAMES.WEBHOOK },
          { name: QUEUE_NAMES.MEDIA },
        ),
      ],
      providers: [...queueProducersAndMetrics, ...processors],
      exports: [BullModule, ...queueProducersAndMetrics, ...processors],
    };
  }
}
