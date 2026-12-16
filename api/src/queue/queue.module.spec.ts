import { ConfigModule } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { TenantContextModule } from '../common/context/tenant-context.module';
import { EncryptionModule } from '../common/encryption/encryption.module';
import { SubscriptionEntitlementModule } from '../common/plans/subscription-entitlement.module';
import { BaseJobPayload } from './interfaces/job-payloads';
import { MediaQueueProcessor } from './processors/media-queue.processor';
import { WebhookQueueProcessor } from './processors/webhook-queue.processor';
import { EmailQueueProducer } from './producers/email-queue.producer';
import { MediaQueueProducer } from './producers/media-queue.producer';
import { WebhookQueueProducer } from './producers/webhook-queue.producer';
import { QUEUE_NAMES } from './queue.constants';
import { QueueModule } from './queue.module';
import { QueueMetricsService } from './services/queue-metrics.service';

jest.mock('bullmq', () => {
  const actual = jest.requireActual<Record<string, unknown>>('bullmq');
  return {
    ...actual,
    Queue: jest.fn().mockImplementation((name: string, opts: unknown) => ({
      name,
      opts,
      add: jest.fn(),
      close: jest.fn().mockResolvedValue(undefined),
      disconnect: jest.fn().mockResolvedValue(undefined),
      on: jest.fn(),
    })),
    Worker: jest
      .fn()
      .mockImplementation(
        (name: string, _processor: unknown, opts: unknown) => ({
          name,
          opts,
          close: jest.fn().mockResolvedValue(undefined),
          on: jest.fn(),
        }),
      ),
  };
});

describe('QueueModule Infrastructure', () => {
  const originalRedisUrl = process.env.REDIS_URL;
  const originalRedisRuntimeAvailable = process.env.REDIS_RUNTIME_AVAILABLE;

  beforeEach(() => {
    process.env.REDIS_URL = 'redis://127.0.0.1:6379';
    process.env.REDIS_RUNTIME_AVAILABLE = 'true';
  });

  afterAll(() => {
    if (originalRedisUrl === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = originalRedisUrl;
    if (originalRedisRuntimeAvailable === undefined) {
      delete process.env.REDIS_RUNTIME_AVAILABLE;
    } else {
      process.env.REDIS_RUNTIME_AVAILABLE = originalRedisRuntimeAvailable;
    }
  });

  it('should export all defined QUEUE_NAMES constants', () => {
    expect(QUEUE_NAMES.EMAIL).toBe('crm-email-queue');
    expect(QUEUE_NAMES.IMPORT).toBe('crm-import-queue');
    expect(QUEUE_NAMES.WEBHOOK).toBe('crm-webhook-queue');
    expect(QUEUE_NAMES.MEDIA).toBe('crm-media-queue');
  });

  it('should conform to BaseJobPayload contract with mandatory tenantId and correlationId', () => {
    const payload: BaseJobPayload = {
      tenantId: 'tenant-uuid-1234',
      userId: 'user-uuid-5678',
      correlationId: 'corr-uuid-9999',
      timestamp: new Date().toISOString(),
      jobId: 'job-1',
    };

    expect(payload.tenantId).toBe('tenant-uuid-1234');
    expect(payload.correlationId).toBe('corr-uuid-9999');
    expect(payload.userId).toBe('user-uuid-5678');
    expect(payload.timestamp).toBeDefined();
    expect(payload.jobId).toBe('job-1');
  });

  it('should compile QueueModule successfully and export producers and processors', async () => {
    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [
        TenantContextModule,
        EncryptionModule,
        SubscriptionEntitlementModule,
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [
            () => ({
              NODE_ENV: 'test',
              REDIS_URL: 'redis://127.0.0.1:6379',
            }),
          ],
        }),
        QueueModule.register(),
      ],
    }).compile();

    expect(moduleRef).toBeDefined();
    expect(moduleRef.get(QueueModule)).toBeDefined();
    expect(moduleRef.get(WebhookQueueProducer)).toBeDefined();
    expect(moduleRef.get(WebhookQueueProcessor)).toBeDefined();
    expect(moduleRef.get(MediaQueueProducer)).toBeDefined();
    expect(moduleRef.get(MediaQueueProcessor)).toBeDefined();
    expect(moduleRef.get(QueueMetricsService)).toBeDefined();
    await moduleRef.close();
  });

  it('should support rediss:// TLS connection strings without error', async () => {
    process.env.REDIS_URL = 'rediss://default:secret@redis.example.com:6380/1';
    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [
        TenantContextModule,
        EncryptionModule,
        SubscriptionEntitlementModule,
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [
            () => ({
              NODE_ENV: 'test',
              REDIS_URL: 'rediss://default:secret@redis.example.com:6380/1',
            }),
          ],
        }),
        QueueModule.register(),
      ],
    }).compile();

    expect(moduleRef).toBeDefined();
    await moduleRef.close();
  });

  it('should provide explicit unavailable producers without creating workers when Redis is disabled', async () => {
    delete process.env.REDIS_URL;
    process.env.REDIS_RUNTIME_AVAILABLE = 'false';

    const moduleRef = await Test.createTestingModule({
      imports: [QueueModule.register()],
    }).compile();

    expect(moduleRef.get(EmailQueueProducer).isQueueAvailable()).toBe(false);
    expect(moduleRef.get(MediaQueueProducer).isQueueAvailable()).toBe(false);
    expect(moduleRef.get(QueueMetricsService).isAvailable()).toBe(false);
    expect(() => moduleRef.get(WebhookQueueProcessor)).toThrow();
    expect(() => moduleRef.get(MediaQueueProcessor)).toThrow();
    await moduleRef.close();
  });
});
