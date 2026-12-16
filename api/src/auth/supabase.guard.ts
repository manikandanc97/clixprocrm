import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Logger,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { EmailService } from '../common/services/email.service';
import { getSessionTimeoutConfig } from '../common/utils/session-config.util';
import { NotificationsService } from '../notifications/services/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  authCacheKeys,
  ensureUserAndTenantVersions,
  getAuthRedisClient,
  getUserAndTenantVersions,
  hashAuthToken,
  isLocalAuthCacheFallbackAllowed,
  isSessionRevokedDistributed,
  markSessionRevokedDistributed,
  parseVersionValue,
  safeParseCachedJson,
  setVersionedRedisEntry,
  warnMissingRedisInProduction,
  withRedisTimeout,
} from './distributed-auth-cache.util';
import {
  AuthenticatedUser,
  CachedTokenUser,
  DbAuthUserSnapshot,
  PlatformStateSnapshot,
  deriveSessionId,
  extractJwtLookupHints,
  getSupabaseClient,
  invalidatePlatformConfigCache,
  invalidatePlatformConfigCacheAsync,
  invalidateSessionCache,
  invalidateSessionCacheAsync,
  invalidateTokenUserCache,
  invalidateTokenUserCacheAsync,
  markLocalSessionRevoked,
  revokedSessionsCache,
  setLocalPlatformStateCache,
  setSupabaseClient,
  tokenUserCache,
} from './supabase-guard-cache.util';
import {
  SessionRecordSnapshot,
  evaluatePlatformRestrictions,
  isPasswordResetAllowedPath,
  mergeDbUserSnapshot,
  validateOrRegisterDbSession,
} from './supabase-guard-session.helper';
import {
  GuardHttpRequest,
  enforceGoogleOnlyPolicy,
  extractBearerOrCookieToken,
  verifyTokenWithSupabaseOrOffline,
} from './supabase-guard-token.helper';

export {
  deriveSessionId,
  invalidatePlatformConfigCache,
  invalidatePlatformConfigCacheAsync,
  invalidateSessionCache,
  invalidateSessionCacheAsync,
  invalidateTokenUserCache,
  invalidateTokenUserCacheAsync,
  setSupabaseClient,
};

@Injectable()
export class SupabaseAuthGuard implements CanActivate {
  private readonly logger = new Logger(SupabaseAuthGuard.name);
  /**
   * Nest can invoke the same guard more than once when controller- and
   * handler-level metadata overlap. Reusing the completed verification for
   * the exact Fastify request avoids repeating the authoritative User,
   * UserSession, PlatformConfig, and PlatformSecurityState reads. A WeakSet
   * cannot be populated by request input and is released with the request.
   */
  private readonly verifiedRequests = new WeakSet<object>();
  public emailServiceInstance: EmailService;

  constructor(
    @Optional() private readonly prisma?: PrismaService,
    @Optional() private readonly emailService?: EmailService,
    @Optional() private readonly notificationsService?: NotificationsService,
  ) {
    this.emailServiceInstance = emailService || new EmailService();
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (process.env.NODE_ENV === 'production' && !this.prisma) {
      throw new UnauthorizedException(
        'Authentication verification service misconfigured',
      );
    }

    const request = context.switchToHttp().getRequest<GuardHttpRequest>();
    if (
      this.verifiedRequests.has(request) &&
      request.user?.id &&
      request.sessionId &&
      !revokedSessionsCache.get(request.sessionId)
    ) {
      return true;
    }
    const token = extractBearerOrCookieToken(request);
    if (!token) {
      throw new UnauthorizedException('Authentication token is missing');
    }

    const now = Date.now();
    const tokenHash = hashAuthToken(token);
    const redis = getAuthRedisClient();
    const requestUrl = request.originalUrl || request.url || '';

    const cacheResult = await this.tryResolveFromCache({
      request,
      token,
      tokenHash,
      redis,
      requestUrl,
      now,
    });
    if (cacheResult.authenticated) {
      this.verifiedRequests.add(request);
      return true;
    }

    const { user, sessionId } = await verifyTokenWithSupabaseOrOffline(
      getSupabaseClient(),
      token,
      tokenHash,
    );
    enforceGoogleOnlyPolicy(user, tokenHash);

    if (revokedSessionsCache.get(sessionId)) {
      tokenUserCache.delete(tokenHash);
      throw new UnauthorizedException(
        'Session has been revoked. Please sign in again.',
      );
    }

    let redisUnavailable = cacheResult.redisUnavailable;
    let preFetchUserVer: number | null = null;
    if (redis && !redisUnavailable) {
      const [revCheck, verCheck] = await Promise.all([
        isSessionRevokedDistributed(sessionId),
        ensureUserAndTenantVersions(user.id),
      ]);
      if (revCheck.redisUnavailable || verCheck.redisUnavailable) {
        redisUnavailable = true;
      } else {
        if (revCheck.revoked) {
          throw new UnauthorizedException(
            'Session has been revoked. Please sign in again.',
          );
        }
        preFetchUserVer = verCheck.userVer;
      }
    }

    let sessionCreatedAt = now;
    let sessionLastActiveAt = now;
    let isSessionRemembered = false;

    if (this.prisma) {
      const dbResult = await this.verifyAuthoritativeDbState({
        request,
        user,
        sessionId,
        tokenHash,
        redis,
        redisUnavailable,
        requestUrl,
        now,
      });
      sessionCreatedAt = dbResult.sessionCreatedAt;
      sessionLastActiveAt = dbResult.sessionLastActiveAt;
      isSessionRemembered = dbResult.isSessionRemembered;
    }

    await this.populateAuthCache({
      user,
      sessionId,
      tokenHash,
      redis,
      redisUnavailable,
      preFetchUserVer,
      isSessionRemembered,
      sessionCreatedAt,
      sessionLastActiveAt,
      now,
    });

    request.user = user;
    request.sessionId = sessionId;
    this.verifiedRequests.add(request);
    return true;
  }

  private async tryResolveFromCache(params: {
    request: GuardHttpRequest;
    token: string;
    tokenHash: string;
    redis: ReturnType<typeof getAuthRedisClient>;
    requestUrl: string;
    now: number;
  }): Promise<{ authenticated: boolean; redisUnavailable: boolean }> {
    const { request, token, tokenHash, redis, requestUrl, now } = params;
    const { idleTimeoutMs, absoluteTimeoutMs, persistentTimeoutMs } =
      getSessionTimeoutConfig();

    if (redis) {
      try {
        const { hintUserId, hintSessionId } = extractJwtLookupHints(token);
        const mgetKeys = [
          authCacheKeys.token(tokenHash),
          authCacheKeys.platformState(),
        ];
        if (hintSessionId) {
          mgetKeys.push(authCacheKeys.sessionRevoked(hintSessionId));
        }
        if (hintUserId) {
          mgetKeys.push(authCacheKeys.userVersion(hintUserId));
        }

        const results = await withRedisTimeout(
          redis.mget<unknown[]>(...mgetKeys),
        );
        let idx = 0;
        const rawTokenEntry = results?.[idx++];
        const rawPlatformState = results?.[idx++];
        const rawRevoked = hintSessionId ? results?.[idx++] : null;
        const rawUserVer = hintUserId ? results?.[idx++] : null;

        if (rawRevoked === '1' || rawRevoked === 1 || rawRevoked === true) {
          await withRedisTimeout(
            redis.del(authCacheKeys.token(tokenHash)),
          ).catch(() => {});
          throw new UnauthorizedException(
            'Session has been revoked. Please sign in again.',
          );
        }

        const parsedTokenEntry =
          safeParseCachedJson<CachedTokenUser>(rawTokenEntry);
        if (
          rawTokenEntry !== null &&
          rawTokenEntry !== undefined &&
          !parsedTokenEntry
        ) {
          await withRedisTimeout(
            redis.del(authCacheKeys.token(tokenHash)),
          ).catch(() => {});
        }

        const parsedPlatform =
          safeParseCachedJson<PlatformStateSnapshot>(rawPlatformState);

        if (
          parsedTokenEntry &&
          typeof parsedTokenEntry.expiresAt === 'number' &&
          parsedTokenEntry.expiresAt > now &&
          typeof parsedTokenEntry.tokenExpMs === 'number' &&
          parsedTokenEntry.tokenExpMs > now &&
          parsedTokenEntry.user?.id &&
          typeof parsedTokenEntry.sessionId === 'string' &&
          typeof parsedTokenEntry.createdAt === 'number' &&
          typeof parsedTokenEntry.lastActiveAt === 'number' &&
          typeof parsedTokenEntry.userVer === 'number'
        ) {
          const currentUserVer = hintUserId
            ? parseVersionValue(rawUserVer)
            : (await getUserAndTenantVersions(parsedTokenEntry.user.id))
                .userVer;

          if (
            currentUserVer !== null &&
            parsedTokenEntry.userVer === currentUserVer
          ) {
            if (!hintSessionId) {
              const revCheck = await isSessionRevokedDistributed(
                parsedTokenEntry.sessionId,
              );
              if (revCheck.redisUnavailable) {
                return { authenticated: false, redisUnavailable: true };
              }
              if (revCheck.revoked) {
                await withRedisTimeout(
                  redis.del(authCacheKeys.token(tokenHash)),
                ).catch(() => {});
                throw new UnauthorizedException(
                  'Session has been revoked. Please sign in again.',
                );
              }
            }

            const hitAuthenticated =
              await this.verifyCachedEntryAgainstAuthoritativeState({
                request,
                redis,
                tokenHash,
                parsedTokenEntry,
                parsedPlatform,
                requestUrl,
                now,
              });
            if (hitAuthenticated) {
              return { authenticated: true, redisUnavailable: false };
            }
          }
        }
        return { authenticated: false, redisUnavailable: false };
      } catch (redisErr: unknown) {
        if (
          redisErr instanceof UnauthorizedException ||
          redisErr instanceof ForbiddenException
        ) {
          throw redisErr;
        }
        const msg =
          redisErr instanceof Error ? redisErr.message : String(redisErr);
        this.logger.warn(
          `Redis auth cache unavailable, falling back to authoritative verification: ${msg}`,
        );
        return { authenticated: false, redisUnavailable: true };
      }
    }

    if (!isLocalAuthCacheFallbackAllowed()) {
      warnMissingRedisInProduction();
      return { authenticated: false, redisUnavailable: false };
    }

    const cached = tokenUserCache.get(tokenHash);
    if (
      cached &&
      cached.expiresAt > now &&
      typeof cached.tokenExpMs === 'number' &&
      cached.tokenExpMs > now
    ) {
      if (revokedSessionsCache.get(cached.sessionId)) {
        tokenUserCache.delete(tokenHash);
        throw new UnauthorizedException(
          'Session has been revoked. Please sign in again.',
        );
      }

      const isPersistent = Boolean(cached.rememberMe);
      const isExpired = isPersistent
        ? now > cached.createdAt + persistentTimeoutMs
        : now > cached.createdAt + absoluteTimeoutMs ||
          now > cached.lastActiveAt + idleTimeoutMs;

      if (isExpired) {
        markLocalSessionRevoked(cached.sessionId, tokenHash);
      } else if (!this.prisma) {
        cached.lastActiveAt = now;
        request.user = cached.user;
        request.sessionId = cached.sessionId;
        return { authenticated: true, redisUnavailable: false };
      }
    }

    return { authenticated: false, redisUnavailable: false };
  }

  private async verifyCachedEntryAgainstAuthoritativeState(params: {
    request: GuardHttpRequest;
    redis: NonNullable<ReturnType<typeof getAuthRedisClient>>;
    tokenHash: string;
    parsedTokenEntry: CachedTokenUser;
    parsedPlatform: PlatformStateSnapshot | null;
    requestUrl: string;
    now: number;
  }): Promise<boolean> {
    const {
      request,
      redis,
      tokenHash,
      parsedTokenEntry,
      parsedPlatform,
      requestUrl,
      now,
    } = params;
    const { idleTimeoutMs, absoluteTimeoutMs, persistentTimeoutMs } =
      getSessionTimeoutConfig();

    const deleteRedisToken = () =>
      withRedisTimeout(redis.del(authCacheKeys.token(tokenHash))).catch(
        () => {},
      );

    if (!this.prisma) {
      if (parsedTokenEntry.user.securityStatus === 'LOCKED') {
        throw new ForbiddenException(
          'Your account has been locked due to security policy. Please contact your system administrator.',
        );
      }
      if (
        parsedTokenEntry.user.status &&
        parsedTokenEntry.user.status !== 'ACTIVE'
      ) {
        throw new UnauthorizedException(
          'User account is deactivated or suspended',
        );
      }

      evaluatePlatformRestrictions(
        parsedPlatform,
        parsedPlatform,
        parsedTokenEntry.user,
        requestUrl,
      );

      const isPersistent = Boolean(parsedTokenEntry.rememberMe);
      const isExpired = isPersistent
        ? now > parsedTokenEntry.createdAt + persistentTimeoutMs
        : now > parsedTokenEntry.createdAt + absoluteTimeoutMs ||
          now > parsedTokenEntry.lastActiveAt + idleTimeoutMs;

      if (isExpired) {
        await markSessionRevokedDistributed(parsedTokenEntry.sessionId);
        await deleteRedisToken();
        return false;
      }

      request.user = parsedTokenEntry.user;
      request.sessionId = parsedTokenEntry.sessionId;
      return true;
    }

    const {
      authDbError,
      dbPlatformState,
      dbPlatformConfig,
      dbUser,
      dbTenant,
      sessionRecord,
    } = await this.fetchAuthoritativeAuthRecords(
      parsedTokenEntry.user.id,
      parsedTokenEntry.sessionId,
      request.tenantId,
      Boolean(parsedTokenEntry.user.isSuperAdmin),
    );

    if (authDbError) {
      throw new UnauthorizedException(
        'Authentication verification temporarily unavailable',
      );
    }

    const effectiveUser = mergeDbUserSnapshot(parsedTokenEntry.user, dbUser);

    if (effectiveUser.securityStatus === 'LOCKED') {
      await deleteRedisToken();
      throw new ForbiddenException(
        'Your account has been locked due to security policy. Please contact your system administrator.',
      );
    }
    if (effectiveUser.status && effectiveUser.status !== 'ACTIVE') {
      await deleteRedisToken();
      throw new UnauthorizedException(
        'User account is deactivated or suspended',
      );
    }
    if (
      effectiveUser.mustResetPassword &&
      !isPasswordResetAllowedPath(requestUrl)
    ) {
      throw new ForbiddenException(
        'PASSWORD_RESET_REQUIRED: An administrator has required that you reset your password before continuing.',
      );
    }
    if (dbTenant && dbTenant.securityStatus === 'LOCKED') {
      await deleteRedisToken();
      throw new ForbiddenException(
        'Your organization has been temporarily locked for security verification. Please contact support.',
      );
    }

    evaluatePlatformRestrictions(
      dbPlatformState ?? parsedPlatform,
      dbPlatformConfig ?? parsedPlatform,
      effectiveUser,
      requestUrl,
    );

    if (sessionRecord?.revokedAt) {
      await deleteRedisToken();
      throw new UnauthorizedException(
        'Session has been revoked. Please sign in again.',
      );
    }

    const isPersistent = Boolean(
      sessionRecord?.rememberMe ?? parsedTokenEntry.rememberMe,
    );
    const createdAtMs = sessionRecord?.createdAt
      ? sessionRecord.createdAt.getTime()
      : parsedTokenEntry.createdAt;
    const lastActiveMs = sessionRecord?.lastActiveAt
      ? sessionRecord.lastActiveAt.getTime()
      : parsedTokenEntry.lastActiveAt;
    const maxLifetime = isPersistent ? persistentTimeoutMs : absoluteTimeoutMs;
    const effectiveExpiresAt = sessionRecord?.expiresAt
      ? sessionRecord.expiresAt.getTime()
      : createdAtMs + maxLifetime;

    const isExpired = isPersistent
      ? now > createdAtMs + persistentTimeoutMs || now > effectiveExpiresAt
      : now > createdAtMs + absoluteTimeoutMs ||
        now > effectiveExpiresAt ||
        now > lastActiveMs + idleTimeoutMs;

    if (isExpired) {
      await markSessionRevokedDistributed(parsedTokenEntry.sessionId);
      await deleteRedisToken();
      return false;
    }

    if (dbUser) {
      request._verifiedDbUser = dbUser;
    }
    request.user = effectiveUser;
    request.sessionId = parsedTokenEntry.sessionId;
    return true;
  }

  private async fetchAuthoritativeAuthRecords(
    userId: string,
    sessionId: string,
    tenantId: string | undefined,
    isSuperAdminHint: boolean,
  ): Promise<{
    authDbError: boolean;
    dbPlatformState: PlatformStateSnapshot | null;
    dbPlatformConfig: PlatformStateSnapshot | null;
    dbUser: DbAuthUserSnapshot | null;
    dbTenant: { securityStatus?: string | null } | null;
    sessionRecord: SessionRecordSnapshot | null;
  }> {
    const prisma = this.prisma!;
    let authDbError = false;

    const [dbPlatformState, dbPlatformConfig, dbUser, dbTenant, sessionRecord] =
      await Promise.all([
        prisma.platformSecurityState
          ?.findUnique({ where: { id: 'global' } })
          ?.catch(() => null),
        prisma.platformConfig
          ?.findUnique({ where: { id: 'global' } })
          ?.catch(() => null),
        prisma.user
          ?.findUnique({
            where: { id: userId },
            select: {
              id: true,
              name: true,
              email: true,
              phone: true,
              avatar: true,
              status: true,
              securityStatus: true,
              mustResetPassword: true,
              isSuperAdmin: true,
            },
          })
          ?.catch(() => {
            authDbError = true;
            return null;
          }),
        tenantId && !isSuperAdminHint
          ? prisma.tenant
              ?.findUnique({
                where: { id: tenantId },
                select: { securityStatus: true },
              })
              ?.catch(() => null)
          : Promise.resolve(null),
        prisma.userSession
          ?.findUnique({
            where: { sessionId },
            select: {
              id: true,
              userId: true,
              createdAt: true,
              lastActiveAt: true,
              expiresAt: true,
              revokedAt: true,
              rememberMe: true,
            },
          })
          ?.catch((err: unknown) => {
            authDbError = true;
            const msg = err instanceof Error ? err.message : String(err);
            this.logger.warn(`Session lookup failed: ${msg}`);
            return null;
          }),
      ]);

    return {
      authDbError,
      dbPlatformState: dbPlatformState ?? null,
      dbPlatformConfig: dbPlatformConfig ?? null,
      dbUser: dbUser ?? null,
      dbTenant: dbTenant ?? null,
      sessionRecord: sessionRecord ?? null,
    };
  }

  private async verifyAuthoritativeDbState(params: {
    request: GuardHttpRequest;
    user: AuthenticatedUser;
    sessionId: string;
    tokenHash: string;
    redis: ReturnType<typeof getAuthRedisClient>;
    redisUnavailable: boolean;
    requestUrl: string;
    now: number;
  }): Promise<{
    sessionCreatedAt: number;
    sessionLastActiveAt: number;
    isSessionRemembered: boolean;
  }> {
    const {
      request,
      user,
      sessionId,
      tokenHash,
      redis,
      redisUnavailable,
      requestUrl,
      now,
    } = params;

    let sessionCreatedAt = now;
    let sessionLastActiveAt = now;
    let isSessionRemembered =
      request.headers['x-remember-me'] === 'true' ||
      request.headers['x-remember-me'] === '1';

    try {
      const {
        authDbError,
        dbPlatformState,
        dbPlatformConfig,
        dbUser,
        dbTenant,
        sessionRecord,
      } = await this.fetchAuthoritativeAuthRecords(
        user.id,
        sessionId,
        request.tenantId,
        Boolean(user.isSuperAdmin),
      );

      if (authDbError) {
        throw new UnauthorizedException(
          'Authentication verification temporarily unavailable',
        );
      }

      if (dbUser && dbUser.status && dbUser.status !== 'ACTIVE') {
        tokenUserCache.delete(tokenHash);
        throw new UnauthorizedException(
          'User account is deactivated or suspended',
        );
      }

      setLocalPlatformStateCache(
        dbPlatformState,
        dbPlatformConfig,
        now + 30000,
      );
      if (redis && !redisUnavailable) {
        void withRedisTimeout(
          redis.set(
            authCacheKeys.platformState(),
            {
              emergencyMode: Boolean(dbPlatformState?.emergencyMode),
              maintenanceMode: Boolean(dbPlatformConfig?.maintenanceMode),
            },
            { ex: 30 },
          ),
        ).catch(() => {});
      }

      if (dbUser) {
        Object.assign(user, mergeDbUserSnapshot(user, dbUser));
      }

      try {
        evaluatePlatformRestrictions(
          dbPlatformState,
          dbPlatformConfig,
          user,
          requestUrl,
        );
      } catch (err) {
        if (dbPlatformState?.emergencyMode) {
          tokenUserCache.delete(tokenHash);
        }
        throw err;
      }

      if (dbUser && dbUser.securityStatus === 'LOCKED') {
        markLocalSessionRevoked(sessionId, tokenHash);
        await markSessionRevokedDistributed(sessionId);
        throw new ForbiddenException(
          'Your account has been locked due to security policy. Please contact your system administrator.',
        );
      }

      if (dbUser && dbUser.mustResetPassword) {
        user.mustResetPassword = true;
        if (!isPasswordResetAllowedPath(requestUrl)) {
          throw new ForbiddenException(
            'PASSWORD_RESET_REQUIRED: An administrator has required that you reset your password before continuing.',
          );
        }
      }

      if (dbTenant && dbTenant.securityStatus === 'LOCKED') {
        tokenUserCache.delete(tokenHash);
        throw new ForbiddenException(
          'Your organization has been temporarily locked for security verification. Please contact support.',
        );
      }

      const sessionState = await validateOrRegisterDbSession({
        prisma: this.prisma!,
        emailService: this.emailServiceInstance,
        notificationsService: this.notificationsService,
        logger: this.logger,
        request,
        user,
        sessionId,
        tokenHash,
        sessionRecord,
        now,
      });
      sessionCreatedAt = sessionState.sessionCreatedAt;
      sessionLastActiveAt = sessionState.sessionLastActiveAt;
      isSessionRemembered = sessionState.isSessionRemembered;
    } catch (dbErr: unknown) {
      if (
        dbErr instanceof UnauthorizedException ||
        dbErr instanceof ForbiddenException
      ) {
        throw dbErr;
      }
      // Suppress other non-fatal session registry DB errors
    }

    return { sessionCreatedAt, sessionLastActiveAt, isSessionRemembered };
  }

  private async populateAuthCache(params: {
    user: AuthenticatedUser;
    sessionId: string;
    tokenHash: string;
    redis: ReturnType<typeof getAuthRedisClient>;
    redisUnavailable: boolean;
    preFetchUserVer: number | null;
    isSessionRemembered: boolean;
    sessionCreatedAt: number;
    sessionLastActiveAt: number;
    now: number;
  }): Promise<void> {
    const {
      user,
      sessionId,
      tokenHash,
      redis,
      redisUnavailable,
      preFetchUserVer,
      isSessionRemembered,
      sessionCreatedAt,
      sessionLastActiveAt,
      now,
    } = params;

    const tokenExpMs =
      typeof user.exp === 'number' && Number.isFinite(user.exp)
        ? user.exp * 1000
        : now + 60000;
    const cacheTtlMs = Math.min(60000, Math.max(1, tokenExpMs - now));
    const entryToCache: CachedTokenUser = {
      user,
      sessionId,
      rememberMe: isSessionRemembered,
      createdAt: sessionCreatedAt,
      lastActiveAt: sessionLastActiveAt,
      expiresAt: now + cacheTtlMs,
      tokenExpMs,
      userVer: preFetchUserVer ?? undefined,
    };

    if (redis && !redisUnavailable && preFetchUserVer !== null) {
      await setVersionedRedisEntry(
        authCacheKeys.token(tokenHash),
        entryToCache as unknown as Record<string, unknown>,
        Math.max(1, Math.ceil(cacheTtlMs / 1000)),
        preFetchUserVer,
        user.id,
      );
    } else if (!redis && isLocalAuthCacheFallbackAllowed()) {
      tokenUserCache.set(tokenHash, entryToCache, cacheTtlMs);
    }
  }
}
