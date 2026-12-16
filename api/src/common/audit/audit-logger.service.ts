import { Injectable, Logger } from '@nestjs/common';
import { AuditLog, Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { getErrorMessage } from '../types/error.types';
import { sanitizeAuditDetails } from '../utils/audit-sanitizer.util';
import {
  AuditLogSealInput,
  computeAuditRecordHash,
  verifyRecordHash,
} from './audit-crypto.util';

export interface CreateAuditLogDto {
  tenantId?: string | null;
  userId?: string | null;
  targetUserId?: string | null;
  action: string;
  module?: string | null;
  details?: Record<string, unknown> | null;
  ipAddress?: string | null;
  userAgent?: string | null;
}

export interface AuditVerificationResult {
  valid: boolean;
  checkedRecords: number;
  firstInvalidRecordId: string | null;
  reason: string | null;
}

@Injectable()
export class AuditLoggerService {
  private readonly logger = new Logger(AuditLoggerService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Concurrency-safe, cryptographically sealed AuditLog creation.
   * Uses PostgreSQL advisory locks per chain (tenant or platform) to ensure atomic hash linking.
   */
  async log(
    dto: CreateAuditLogDto,
    customTx?: Prisma.TransactionClient,
  ): Promise<AuditLog> {
    const tenantId = dto.tenantId || null;
    const sanitizedDetails = dto.details
      ? sanitizeAuditDetails(dto.details)
      : null;
    const chainKey = `audit_chain_${tenantId || 'platform'}`;

    const executeWithChainLock = async (
      tx: Prisma.TransactionClient,
    ): Promise<AuditLog> => {
      // 1. Acquire PostgreSQL transaction-level advisory lock on this chain
      try {
        await tx.$executeRawUnsafe(
          `SELECT pg_advisory_xact_lock(hashtext($1));`,
          chainKey,
        );
      } catch (lockErr: unknown) {
        // Fallback for in-memory / mock testing environments where pg_advisory_xact_lock is unavailable
        this.logger.debug(
          `Advisory lock notice for ${chainKey}: ${getErrorMessage(lockErr)}`,
        );
      }

      // 2. Fetch the most recent record in this specific chain to link previousHash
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

      // 3. Atomically create durable outbox record for external WORM backup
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

    return this.prisma.$transaction(async (tx) => {
      return executeWithChainLock(tx);
    });
  }

  /**
   * Verifies the cryptographic integrity of an AuditLog chain (tenant-scoped or platform-scoped).
   * Detects modified content, forged timestamps, broken links, or altered hashes.
   */
  async verifyAuditChain(
    tenantId?: string | null,
  ): Promise<AuditVerificationResult> {
    const where = tenantId ? { tenantId } : { tenantId: null };

    const records = await this.prisma.auditLog.findMany({
      where,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });

    let expectedPreviousHash: string | null = null;
    let checkedRecords = 0;

    for (const record of records) {
      checkedRecords++;

      // 1. Check previousHash chain link
      if (record.previousHash !== expectedPreviousHash) {
        return {
          valid: false,
          checkedRecords,
          firstInvalidRecordId: record.id,
          reason: `Broken chain link at record ${record.id}: expected previousHash "${expectedPreviousHash || 'null'}", found "${record.previousHash || 'null'}"`,
        };
      }

      // 2. Validate cryptographic recordHash
      if (!record.recordHash) {
        return {
          valid: false,
          checkedRecords,
          firstInvalidRecordId: record.id,
          reason: `Missing cryptographic recordHash at record ${record.id}`,
        };
      }

      const sealInput: AuditLogSealInput = {
        id: record.id,
        tenantId: record.tenantId,
        userId: record.userId,
        targetUserId: record.targetUserId,
        action: record.action,
        module: record.module,
        details: record.details,
        ipAddress: record.ipAddress,
        userAgent: record.userAgent,
        createdAt: record.createdAt,
        previousHash: record.previousHash,
      };

      const isSignatureValid = verifyRecordHash(sealInput, record.recordHash);
      if (!isSignatureValid) {
        return {
          valid: false,
          checkedRecords,
          firstInvalidRecordId: record.id,
          reason: `Invalid cryptographic signature at record ${record.id}: record contents or hash have been tampered with`,
        };
      }

      // Set current record's hash as expected previousHash for the next entry
      expectedPreviousHash = record.recordHash;
    }

    return {
      valid: true,
      checkedRecords,
      firstInvalidRecordId: null,
      reason: null,
    };
  }
}
