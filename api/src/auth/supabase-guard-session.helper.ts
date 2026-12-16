import {
  ForbiddenException,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { EmailService } from '../common/services/email.service';
import { invalidateCacheKey } from '../common/utils/cache.util';
import { parseUserAgent } from '../common/utils/device-parser.util';
import { getClientIp } from '../common/utils/rate-limit.util';
import { getSessionTimeoutConfig } from '../common/utils/session-config.util';
import { NotificationsService } from '../notifications/services/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  coalesceInFlight,
  markSessionRevokedDistributed,
} from './distributed-auth-cache.util';
import {
  AuthenticatedUser,
  DbAuthUserSnapshot,
  PlatformStateSnapshot,
  markLocalSessionRevoked,
} from './supabase-guard-cache.util';
import { GuardHttpRequest } from './supabase-guard-token.helper';

export interface SessionRecordSnapshot {
  id: string;
  userId: string;
  createdAt: Date;
  lastActiveAt: Date;
  expiresAt: Date | null;
  revokedAt: Date | null;
  rememberMe: boolean;
}

export function evaluatePlatformRestrictions(
  platformState: PlatformStateSnapshot | null | undefined,
  platformConfig: PlatformStateSnapshot | null | undefined,
  candidateUser: { isSuperAdmin?: boolean; aal?: string } | null | undefined,
  requestUrl: string,
): void {
  if (platformState?.emergencyMode) {
    const isSuperAdmin = candidateUser?.isSuperAdmin === true;
    const isAal2 = candidateUser?.aal === 'aal2';
    if (!isSuperAdmin || !isAal2) {
      throw new ForbiddenException(
        'Platform is in emergency lockdown mode. Access restricted to verified Super Admins with AAL2 authentication.',
      );
    }
  }

  if (platformConfig?.maintenanceMode) {
    const isSuperAdmin = candidateUser?.isSuperAdmin === true;
    const url = requestUrl.toLowerCase();
    const isSuperAdminOrExemptPath =
      url.includes('/super-admin') ||
      url.includes('/super_admin') ||
      url.includes('/auth/me') ||
      url.includes('/auth/logout');

    if (!isSuperAdmin && !isSuperAdminOrExemptPath) {
      throw new ForbiddenException(
        'The platform is currently undergoing scheduled maintenance. Please check back shortly.',
      );
    }
  }
}

export function isPasswordResetAllowedPath(requestUrl: string): boolean {
  const url = requestUrl.toLowerCase();
  return (
    url.includes('/auth/password') ||
    url.includes('/auth/me') ||
    url.includes('/auth/logout') ||
    url.includes('/sessions')
  );
}

export async function dispatchNewDeviceAlerts(params: {
  prisma: PrismaService;
  emailService: EmailService;
  notificationsService?: NotificationsService;
  logger: Logger;
  user: AuthenticatedUser;
  deviceInfo: { deviceType: string; browser: string; operatingSystem: string };
  ip: unknown;
}): Promise<void> {
  const {
    prisma,
    emailService,
    notificationsService,
    logger,
    user,
    deviceInfo,
    ip,
  } = params;

  try {
    const shouldAlert = await emailService.shouldSendNewDeviceAlert(
      user.id,
      deviceInfo.browser,
      deviceInfo.operatingSystem,
      deviceInfo.deviceType,
    );

    if (!shouldAlert) return;

    // 1. In-App Notification (Tenant Scoped & FORCE RLS Safe)
    try {
      const membership = await prisma.tenantUser
        .findFirst({
          where: { userId: user.id, status: 'ACTIVE' },
          select: { tenantId: true },
        })
        .catch(() => null);

      if (membership?.tenantId) {
        const notifTitle = 'New Sign-In Detected';
        const notifMessage = `Your account was signed in from a new ${deviceInfo.browser} browser on ${deviceInfo.operatingSystem}.`;

        if (notificationsService) {
          await notificationsService
            .createNotification(
              membership.tenantId,
              user.id,
              notifTitle,
              notifMessage,
              'SECURITY',
            )
            .catch((err: unknown) => {
              const msg = err instanceof Error ? err.message : String(err);
              logger.warn(
                `Failed to create in-app notification for new device sign-in: ${msg}`,
              );
            });
        } else {
          await prisma
            .withTenantContext(
              { tenantId: membership.tenantId },
              async (tx) => {
                return tx.notification.create({
                  data: {
                    tenantId: membership.tenantId,
                    userId: user.id,
                    title: notifTitle,
                    message: notifMessage,
                    type: 'SECURITY',
                  },
                });
              },
            )
            .then(async () => {
              await invalidateCacheKey(
                `notifications:unread:${membership.tenantId}:${user.id}`,
              );
            })
            .catch((err: unknown) => {
              const msg = err instanceof Error ? err.message : String(err);
              logger.warn(
                `Failed to create in-app notification via tenant context: ${msg}`,
              );
            });
        }
      }
    } catch (notifErr: unknown) {
      const msg =
        notifErr instanceof Error ? notifErr.message : String(notifErr);
      logger.warn(
        `Non-fatal error in new device in-app notification dispatch: ${msg}`,
      );
    }

    // 2. Transactional Security Email (Non-blocking / Graceful Failure)
    try {
      const verifiedEmail = user.email;
      if (
        verifiedEmail &&
        typeof verifiedEmail === 'string' &&
        verifiedEmail.includes('@')
      ) {
        emailService
          .sendNewDeviceAlert({
            to: verifiedEmail,
            deviceType: deviceInfo.deviceType,
            browser: deviceInfo.browser,
            operatingSystem: deviceInfo.operatingSystem,
            ipAddress: typeof ip === 'string' ? ip : null,
            time: new Date(),
          })
          .catch((emailErr: unknown) => {
            const msg =
              emailErr instanceof Error ? emailErr.message : String(emailErr);
            logger.warn(
              `Non-fatal error sending new device security email: ${msg}`,
            );
          });
      }
    } catch (emailDispatchErr: unknown) {
      const msg =
        emailDispatchErr instanceof Error
          ? emailDispatchErr.message
          : String(emailDispatchErr);
      logger.warn(`Non-fatal error in security email dispatch trigger: ${msg}`);
    }
  } catch (alertGateErr: unknown) {
    const msg =
      alertGateErr instanceof Error
        ? alertGateErr.message
        : String(alertGateErr);
    logger.warn(`Non-fatal error during new-device alert gating: ${msg}`);
  }
}

export async function validateOrRegisterDbSession(params: {
  prisma: PrismaService;
  emailService: EmailService;
  notificationsService?: NotificationsService;
  logger: Logger;
  request: GuardHttpRequest;
  user: AuthenticatedUser;
  sessionId: string;
  tokenHash: string;
  sessionRecord: SessionRecordSnapshot | null;
  now: number;
}): Promise<{
  sessionCreatedAt: number;
  sessionLastActiveAt: number;
  isSessionRemembered: boolean;
}> {
  const {
    prisma,
    emailService,
    notificationsService,
    logger,
    request,
    user,
    sessionId,
    tokenHash,
    sessionRecord,
    now,
  } = params;

  const {
    idleTimeoutMs,
    absoluteTimeoutMs,
    persistentTimeoutMs,
    lastActiveThrottleMs,
  } = getSessionTimeoutConfig();

  const ip = getClientIp(request);
  const rawUa = request.headers['user-agent'];
  const ua = typeof rawUa === 'string' ? rawUa : '';
  const deviceInfo = parseUserAgent(ua);
  const isRememberMeHeader =
    request.headers['x-remember-me'] === 'true' ||
    request.headers['x-remember-me'] === '1';

  let sessionCreatedAt = now;
  let sessionLastActiveAt = now;
  let isSessionRemembered = false;

  if (sessionRecord) {
    sessionCreatedAt = sessionRecord.createdAt.getTime();
    sessionLastActiveAt = sessionRecord.lastActiveAt.getTime();
    isSessionRemembered = Boolean(sessionRecord.rememberMe);

    if (isRememberMeHeader && !sessionRecord.rememberMe) {
      isSessionRemembered = true;
      await prisma.userSession
        .update({
          where: { sessionId },
          data: {
            rememberMe: true,
            expiresAt: new Date(sessionCreatedAt + persistentTimeoutMs),
          },
        })
        .catch(() => {});
    }

    if (sessionRecord.revokedAt) {
      markLocalSessionRevoked(sessionId, tokenHash);
      await markSessionRevokedDistributed(sessionId);
      throw new UnauthorizedException(
        'Session has been revoked. Please sign in again.',
      );
    }

    const maxSessionLifetime = isSessionRemembered
      ? persistentTimeoutMs
      : absoluteTimeoutMs;
    const effectiveExpiresAt = sessionRecord.expiresAt
      ? sessionRecord.expiresAt.getTime()
      : sessionCreatedAt + maxSessionLifetime;

    if (
      now > sessionCreatedAt + maxSessionLifetime ||
      now > effectiveExpiresAt
    ) {
      markLocalSessionRevoked(sessionId, tokenHash);
      await markSessionRevokedDistributed(sessionId);
      await prisma.userSession
        .update({
          where: { sessionId },
          data: { revokedAt: new Date() },
        })
        .catch(() => {});

      await prisma.auditLog
        .create({
          data: {
            userId: user.id,
            action: 'SESSION_EXPIRED_ABSOLUTE',
            module: 'Security',
            details: {
              sessionId: sessionRecord.id,
              rememberMe: isSessionRemembered,
              sessionLifetimeHours: Math.round(
                (now - sessionCreatedAt) / 3600000,
              ),
            },
            ipAddress: typeof ip === 'string' ? ip : null,
            userAgent: ua || null,
          },
        })
        .catch(() => {});

      throw new UnauthorizedException(
        'Session has expired (maximum session duration reached). Please sign in again.',
      );
    }

    if (!isSessionRemembered && now > sessionLastActiveAt + idleTimeoutMs) {
      markLocalSessionRevoked(sessionId, tokenHash);
      await markSessionRevokedDistributed(sessionId);
      await prisma.userSession
        .update({
          where: { sessionId },
          data: { revokedAt: new Date() },
        })
        .catch(() => {});

      await prisma.auditLog
        .create({
          data: {
            userId: user.id,
            action: 'SESSION_EXPIRED_IDLE',
            module: 'Security',
            details: {
              sessionId: sessionRecord.id,
              idleMinutes: Math.round((now - sessionLastActiveAt) / 60000),
            },
            ipAddress: typeof ip === 'string' ? ip : null,
            userAgent: ua || null,
          },
        })
        .catch(() => {});

      throw new UnauthorizedException(
        'Session has expired due to inactivity. Please sign in again.',
      );
    }

    if (now - sessionLastActiveAt > lastActiveThrottleMs) {
      const activityCutoff = new Date(now - lastActiveThrottleMs);
      await coalesceInFlight(`session-activity:${sessionId}`, () =>
        prisma.userSession
          .updateMany({
            // The predicate makes the throttle safe across API instances. The
            // in-flight coalescer removes duplicate commands in this process;
            // only the first instance to satisfy this predicate may write.
            where: {
              sessionId,
              revokedAt: null,
              lastActiveAt: { lte: activityCutoff },
            },
            data: {
              lastActiveAt: new Date(now),
              ipAddress: typeof ip === 'string' ? ip : null,
            },
          })
          .catch(() => ({ count: 0 })),
      );
      // Keep the response/cache view fresh even when another concurrent
      // request won the conditional update.
      sessionLastActiveAt = now;
    }

    return { sessionCreatedAt, sessionLastActiveAt, isSessionRemembered };
  }

  // Register new session
  isSessionRemembered = isRememberMeHeader;
  const recentUserSessions = await prisma.userSession
    .findMany({
      where: { userId: user.id },
      select: {
        deviceType: true,
        browser: true,
        operatingSystem: true,
      },
      take: 20,
    })
    .catch(
      () =>
        [] as Array<{
          deviceType: string | null;
          browser: string | null;
          operatingSystem: string | null;
        }>,
    );

  const firstLogin = recentUserSessions.length === 0;
  const priorMatchingSession = recentUserSessions.find(
    (s) =>
      s.deviceType === deviceInfo.deviceType &&
      s.browser === deviceInfo.browser &&
      s.operatingSystem === deviceInfo.operatingSystem,
  );
  const isNewDevice = !firstLogin && !priorMatchingSession;
  const loginAction = isNewDevice ? 'NEW_DEVICE_LOGIN' : 'LOGIN_SUCCESS';

  const initialExpiresAt = isSessionRemembered
    ? new Date(now + persistentTimeoutMs)
    : new Date(now + absoluteTimeoutMs);

  const [createdSession] = await Promise.all([
    prisma.userSession
      .create({
        data: {
          userId: user.id,
          sessionId,
          ipAddress: typeof ip === 'string' ? ip : null,
          userAgent: ua || null,
          deviceType: deviceInfo.deviceType,
          browser: deviceInfo.browser,
          operatingSystem: deviceInfo.operatingSystem,
          lastActiveAt: new Date(),
          expiresAt: initialExpiresAt,
          rememberMe: isSessionRemembered,
        },
      })
      .catch(() => null),
    prisma.auditLog
      .create({
        data: {
          userId: user.id,
          action: loginAction,
          module: 'Security',
          details: {
            sessionId,
            rememberMe: isSessionRemembered,
            browser: deviceInfo.browser,
            operatingSystem: deviceInfo.operatingSystem,
            deviceType: deviceInfo.deviceType,
            isNewDevice,
            firstLogin,
          },
          ipAddress: typeof ip === 'string' ? ip : null,
          userAgent: ua || null,
        },
      })
      .catch(() => null),
  ]);

  if (createdSession) {
    sessionCreatedAt = createdSession.createdAt.getTime();
    sessionLastActiveAt = createdSession.lastActiveAt.getTime();

    if (loginAction === 'NEW_DEVICE_LOGIN') {
      await dispatchNewDeviceAlerts({
        prisma,
        emailService,
        notificationsService,
        logger,
        user,
        deviceInfo,
        ip,
      });
    }
  } else {
    const existingFallback = await prisma.userSession
      .findUnique({
        where: { sessionId },
        select: { createdAt: true, lastActiveAt: true },
      })
      .catch(() => null);

    if (existingFallback) {
      sessionCreatedAt = existingFallback.createdAt.getTime();
      sessionLastActiveAt = existingFallback.lastActiveAt.getTime();
    }
  }

  return { sessionCreatedAt, sessionLastActiveAt, isSessionRemembered };
}

export function mergeDbUserSnapshot(
  baseUser: AuthenticatedUser,
  dbUser: DbAuthUserSnapshot | null | undefined,
): AuthenticatedUser {
  if (!dbUser) return baseUser;
  return {
    ...baseUser,
    isSuperAdmin: Boolean(dbUser.isSuperAdmin),
    status: dbUser.status || baseUser.status || 'ACTIVE',
    securityStatus: dbUser.securityStatus ?? baseUser.securityStatus,
    mustResetPassword: Boolean(dbUser.mustResetPassword),
    name: dbUser.name || baseUser.name,
    phone: dbUser.phone || baseUser.phone,
    avatar: dbUser.avatar || baseUser.avatar,
    dbUser,
  };
}
