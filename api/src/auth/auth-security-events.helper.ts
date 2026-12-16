import { Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { invalidateGetMeCacheAsync } from './auth-profile-cache.util';
import {
  invalidateSessionCacheAsync,
  invalidateTokenUserCacheAsync,
} from './supabase.guard';
import { invalidateUserTenantCacheAsync } from './tenant.guard';

async function revokeSessionsAndInvalidateCaches(params: {
  prisma: PrismaService;
  userId: string;
  currentSessionId?: string;
}): Promise<number> {
  const { prisma, userId, currentSessionId } = params;
  const now = new Date();
  const where = {
    userId,
    ...(currentSessionId ? { sessionId: { not: currentSessionId } } : {}),
    revokedAt: null,
  };

  const sessionsToRevoke = await prisma.userSession.findMany({ where });
  let revokedCount = 0;

  if (sessionsToRevoke.length > 0) {
    await prisma.userSession.updateMany({
      where,
      data: { revokedAt: now },
    });

    for (const s of sessionsToRevoke) {
      await invalidateSessionCacheAsync(s.sessionId).catch(() => {});
    }
    revokedCount = sessionsToRevoke.length;
  }

  await prisma.user
    .update({
      where: { id: userId },
      data: { mustResetPassword: false },
    })
    .catch(() => {});

  await invalidateGetMeCacheAsync(userId);
  await invalidateTokenUserCacheAsync(userId).catch(() => {});
  await invalidateUserTenantCacheAsync(userId).catch(() => {});

  return revokedCount;
}

export async function handlePasswordChangedHelper(params: {
  prisma: PrismaService;
  logger: Logger;
  userId: string;
  currentSessionId?: string;
  reqIp?: string;
  userAgent?: string;
}) {
  const { prisma, logger, userId, currentSessionId, reqIp, userAgent } = params;
  const revokedCount = await revokeSessionsAndInvalidateCaches({
    prisma,
    userId,
    currentSessionId,
  });

  try {
    await prisma.auditLog.create({
      data: {
        userId,
        action: 'PASSWORD_CHANGED',
        module: 'Security',
        details: {
          remoteSessionsRevoked: revokedCount,
          currentSessionPreserved: Boolean(currentSessionId),
        },
        ipAddress: reqIp || null,
        userAgent: userAgent || null,
      },
    });
  } catch (auditErr: unknown) {
    const msg =
      auditErr instanceof Error ? auditErr.message : String(auditErr);
    logger.warn(`Failed to write PASSWORD_CHANGED audit log: ${msg}`);
  }

  return {
    success: true,
    message:
      'Password changed successfully. All other active sessions have been signed out.',
    revokedCount,
  };
}

export async function handlePasswordResetHelper(params: {
  prisma: PrismaService;
  logger: Logger;
  userId: string;
  currentSessionId?: string;
  reqIp?: string;
  userAgent?: string;
}) {
  const { prisma, logger, userId, currentSessionId, reqIp, userAgent } = params;
  const revokedCount = await revokeSessionsAndInvalidateCaches({
    prisma,
    userId,
    currentSessionId,
  });

  try {
    await prisma.auditLog.create({
      data: {
        userId,
        action: 'PASSWORD_RESET_COMPLETED',
        module: 'Security',
        details: {
          priorSessionsRevoked: revokedCount,
        },
        ipAddress: reqIp || null,
        userAgent: userAgent || null,
      },
    });
  } catch (auditErr: unknown) {
    const msg =
      auditErr instanceof Error ? auditErr.message : String(auditErr);
    logger.warn(
      `Failed to write PASSWORD_RESET_COMPLETED audit log: ${msg}`,
    );
  }

  return {
    success: true,
    message:
      'Password reset successfully. Previous active sessions have been invalidated.',
    revokedCount,
  };
}
