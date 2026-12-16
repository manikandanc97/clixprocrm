import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'crypto';
import {
  AuditLogSealInput,
  computeAuditRecordHash,
} from '../common/audit/audit-crypto.util';
import { TenantContextService } from '../common/context/tenant-context.service';
import { getErrorMessage } from '../common/types/error.types';
import { sanitizeAuditDetails } from '../common/utils/audit-sanitizer.util';

export interface TenantContextOptions {
  tenantId?: string;
  isSuperAdmin?: boolean;
  userId?: string;
  timeout?: number;
}

export type PrismaQueryKind = 'transaction' | 'application';

/** Classifies Prisma protocol commands without hiding their latency. */
export function classifyPrismaQuery(query: string): PrismaQueryKind {
  const command = query.trim().split(/\s+/, 1)[0]?.toUpperCase();
  return ['BEGIN', 'COMMIT', 'ROLLBACK', 'SAVEPOINT', 'RELEASE'].includes(
    command,
  )
    ? 'transaction'
    : 'application';
}

@Injectable()
export class PrismaService
  extends PrismaClient<
    Prisma.PrismaClientOptions,
    'query' | 'error' | 'warn' | 'info'
  >
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(PrismaService.name);

  private isReady = false;
  private readyPromise: Promise<void> | null = null;

  constructor(
    @Optional() private readonly tenantContext?: TenantContextService,
  ) {
    const enableQueryEvents =
      process.env.PRISMA_LOG_QUERIES === 'true' ||
      process.env.NODE_ENV !== 'production';
    const logConfig: Prisma.LogDefinition[] = [
      { emit: 'stdout', level: 'error' },
      { emit: 'stdout', level: 'warn' },
    ];
    if (process.env.NODE_ENV !== 'production') {
      logConfig.push({ emit: 'stdout', level: 'info' });
    }
    if (enableQueryEvents) {
      logConfig.unshift({ emit: 'event', level: 'query' });
    }
    super({
      log: logConfig,
    });
  }

  async onModuleInit() {
    if (
      process.env.PRISMA_LOG_QUERIES === 'true' ||
      process.env.NODE_ENV !== 'production'
    ) {
      this.$on('query', (e: Prisma.QueryEvent) => {
        if (e.duration > 100) {
          // Keep the same threshold and visibility, but do not attribute slow
          // BEGIN/COMMIT round trips to application SQL.
          if (classifyPrismaQuery(e.query) === 'transaction') {
            const command = e.query.trim().split(/\s+/, 1)[0]?.toUpperCase();
            this.logger.warn(
              `Slow Transaction Command [${e.duration}ms]: ${command}`,
            );
          } else {
            // Never log query parameters.
            this.logger.warn(
              `Slow Application Query [${e.duration}ms]: ${e.query}`,
            );
          }
        }
      });
    }

    this.readyPromise = this.connectWithRetry();
    await this.readyPromise;
  }

  /**
   * Helper to allow other services or background startup tasks to await DB readiness safely.
   */
  async waitUntilReady(): Promise<void> {
    if (this.isReady) return;
    if (this.readyPromise) {
      await this.readyPromise;
      return;
    }
    this.readyPromise = this.connectWithRetry();
    await this.readyPromise;
  }

  private async connectWithRetry(): Promise<void> {
    const maxRetries = 10;
    const initialBackoffMs = 1000;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        await this.$connect();
        this.isReady = true;
        if (attempt === 1) {
          this.logger.log('Database connected successfully');
        } else {
          this.logger.log(
            `Database connected successfully after recovery (attempt ${attempt}/${maxRetries})`,
          );
        }
        return;
      } catch (err: unknown) {
        this.isReady = false;
        const errorMsg = err instanceof Error ? err.message : String(err);
        const delay = Math.min(
          Math.round(initialBackoffMs * Math.pow(1.5, attempt - 1)),
          5000,
        );
        this.logger.warn(
          `Database connection attempt ${attempt}/${maxRetries} failed: ${errorMsg}. Retrying in ${delay}ms...`,
        );
        if (attempt === maxRetries) {
          this.logger.error(
            `[FATAL] Database connection failed after ${maxRetries} attempts. Refusing to boot.`,
          );
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  async onModuleDestroy() {
    try {
      this.isReady = false;
      await this.$disconnect();
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Notice during database disconnect: ${errorMsg}`);
    }
  }

  /**
   * Executes a database callback within a strictly transaction-local tenant context.
   * Uses `set_config(..., true)` (is_local = true) so the session variable automatically
   * resets on COMMIT or ROLLBACK, completely preventing connection pool context poisoning.
   *
   * @param options TenantContextOptions with tenantId, optional isSuperAdmin flag, and optional userId
   * @param fn Callback receiving the tenant-isolated transaction client
   */
  async withTenantContext<T>(
    options: TenantContextOptions,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    const { tenantId, isSuperAdmin = false, userId, timeout = 20000 } = options;

    return this.$transaction(
      async (tx) => {
        const tenantParam = tenantId || '';
        const superAdminParam = isSuperAdmin ? 'true' : 'false';
        const userParam = userId || '';

        if (userId !== undefined) {
          await tx.$executeRaw`
            SELECT
              set_config('app.current_tenant_id', ${tenantParam}, true),
              set_config('app.is_super_admin', ${superAdminParam}, true),
              set_config('app.current_user_id', ${userParam}, true);
          `;
        } else {
          await tx.$executeRaw`
            SELECT
              set_config('app.current_tenant_id', ${tenantParam}, true),
              set_config('app.is_super_admin', ${superAdminParam}, true);
          `;
        }

        return fn(tx);
      },
      { timeout, maxWait: 10000 },
    );
  }

  /**
   * Automatically executes a database callback within the active request's verified tenant context
   * resolved from AsyncLocalStorage.
   *
   * @param fn Callback receiving the tenant-isolated transaction client
   * @param timeout Optional transaction timeout in ms (defaults to 20000)
   */
  async withCurrentTenantContext<T>(
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
    timeout = 20000,
  ): Promise<T> {
    const ctx = this.tenantContext?.getContext();
    if (!ctx || (!ctx.tenantId && !ctx.isSuperAdmin)) {
      throw new Error(
        'Tenant context missing: cannot execute tenant-isolated database query without an active verified tenantId or isSuperAdmin authorization',
      );
    }

    return this.withTenantContext(
      {
        tenantId: ctx.tenantId,
        isSuperAdmin: ctx.isSuperAdmin,
        userId: ctx.userId,
        timeout,
      },
      fn,
    );
  }

  /**
   * Creates a cryptographically sealed, hash-chained AuditLog record.
   * Concurrency-safe via PostgreSQL transaction-level advisory locking.
   */
  async createSealedAuditLog(
    dto: {
      tenantId?: string | null;
      userId?: string | null;
      targetUserId?: string | null;
      action: string;
      module?: string | null;
      details?: Record<string, unknown> | null;
      ipAddress?: string | null;
      userAgent?: string | null;
    },
    customTx?: Prisma.TransactionClient,
  ) {
    const tenantId = dto.tenantId || null;
    const sanitizedDetails = dto.details
      ? sanitizeAuditDetails(dto.details)
      : null;
    const chainKey = `audit_chain_${tenantId || 'platform'}`;

    const executeWithChainLock = async (tx: Prisma.TransactionClient) => {
      try {
        await tx.$executeRawUnsafe(
          `SELECT pg_advisory_xact_lock(hashtext($1));`,
          chainKey,
        );
      } catch (lockErr: unknown) {
        this.logger.debug(
          `Advisory lock notice for ${chainKey}: ${getErrorMessage(lockErr)}`,
        );
      }

      const lastRecord = await tx.auditLog.findFirst({
        where: tenantId ? { tenantId } : { tenantId: null },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { id: true, recordHash: true },
      });

      const previousHash = lastRecord?.recordHash || null;
      const id = randomUUID();
      const createdAt = new Date();

      const sealInput: AuditLogSealInput = {
        id,
        tenantId,
        userId: dto.userId || null,
        targetUserId: dto.targetUserId || null,
        action: dto.action,
        module: dto.module || null,
        details: sanitizedDetails,
        ipAddress: dto.ipAddress || null,
        userAgent: dto.userAgent || null,
        createdAt,
        previousHash,
      };

      const recordHash = computeAuditRecordHash(sealInput);

      const created = await tx.auditLog.create({
        data: {
          id,
          tenantId,
          userId: dto.userId || null,
          targetUserId: dto.targetUserId || null,
          action: dto.action,
          module: dto.module || null,
          details: sanitizedDetails ?? undefined,
          ipAddress: dto.ipAddress || null,
          userAgent: dto.userAgent || null,
          previousHash,
          recordHash,
          createdAt,
        },
      });

      if (tx.auditArchiveOutbox) {
        try {
          await tx.auditArchiveOutbox.create({
            data: {
              auditLogId: id,
              status: 'PENDING',
              nextAttemptAt: new Date(),
            },
          });
        } catch (outboxErr: unknown) {
          this.logger.warn(
            `Outbox creation notice: ${getErrorMessage(outboxErr)}`,
          );
        }
      }

      return created;
    };

    if (customTx) {
      return executeWithChainLock(customTx);
    }

    return this.$transaction(async (tx) => {
      return executeWithChainLock(tx);
    });
  }
}
