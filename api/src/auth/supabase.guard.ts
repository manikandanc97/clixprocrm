import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Logger,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { createClient, SupabaseClient, User } from '@supabase/supabase-js';
import * as crypto from 'crypto';
import { EmailService } from '../common/services/email.service';
import { invalidateCacheKey } from '../common/utils/cache.util';
import { parseUserAgent } from '../common/utils/device-parser.util';
import { getClientIp } from '../common/utils/rate-limit.util';
import { getSessionTimeoutConfig } from '../common/utils/session-config.util';
import { NotificationsService } from '../notifications/services/notifications.service';
import { PrismaService } from '../prisma/prisma.service';

import {
  AUTH_CACHE_LOCAL_MAX_ENTRIES,
  AUTH_SESSION_REVOKED_TTL_SECONDS,
  BoundedLruCache,
  authCacheKeys,
  bumpUserAuthVersion,
  coalesceInFlight,
  ensureUserAndTenantVersions,
  getAuthRedisClient,
  getUserAndTenantVersions,
  hashAuthToken,
  invalidatePlatformStateDistributed,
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
  JwtVerificationError,
  validateVerifiedJwtClaims,
  verifySupabaseJwtOffline,
} from './jwt-verifier.util';

// Bounded local fallback cache (used only when Redis is not configured)
interface CachedTokenUser {
  user: User & { sessionId?: string; status?: string; securityStatus?: string; isSuperAdmin?: boolean; mustResetPassword?: boolean; name?: string; avatar?: string; dbUser?: any };
  sessionId: string;
  rememberMe?: boolean;
  createdAt: number;
  lastActiveAt: number;
  expiresAt: number;
  tokenExpMs?: number;
  userVer?: number;
}

const tokenUserCache = new BoundedLruCache<CachedTokenUser>(
  AUTH_CACHE_LOCAL_MAX_ENTRIES,
);
let cachedPlatformSecurityState: { state: any; expiresAt: number } | null =
  null;
let cachedPlatformConfig: { config: any; expiresAt: number } | null = null;

export function invalidatePlatformConfigCache() {
  cachedPlatformSecurityState = null;
  cachedPlatformConfig = null;
  void invalidatePlatformStateDistributed();
}

export async function invalidatePlatformConfigCacheAsync(): Promise<void> {
  cachedPlatformSecurityState = null;
  cachedPlatformConfig = null;
  await invalidatePlatformStateDistributed();
}

import * as dns from 'dns';
try {
  dns.setDefaultResultOrder('ipv4first');
} catch {}

const revokedSessionsCache = new BoundedLruCache<true>(
  AUTH_CACHE_LOCAL_MAX_ENTRIES,
);
let cachedSupabaseClient: SupabaseClient | null = null;

export function setSupabaseClient(client: any) {
  cachedSupabaseClient = client;
}

function getSupabaseClient(): SupabaseClient {
  if (cachedSupabaseClient) return cachedSupabaseClient;

  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_ANON_KEY;

  if (!supabaseUrl || !supabaseKey) {
    throw new Error('Supabase environment variables are missing');
  }

  cachedSupabaseClient = createClient(supabaseUrl, supabaseKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: (url, options) =>
        fetch(url, { ...options, keepalive: true } as any),
    },
  });
  return cachedSupabaseClient;
}

// Periodically clean expired tokens and revoked markers in local fallback
setInterval(() => {
  tokenUserCache.sweepExpired();
  revokedSessionsCache.sweepExpired();
}, 60000).unref?.();

/**
 * Invalidate cached token user records when user status or privileges change
 */
export function invalidateTokenUserCache(userId?: string) {
  if (userId) {
    tokenUserCache.deleteWhere(
      (cached) =>
        cached.user?.id === userId || (cached.user as any)?.sub === userId,
    );
    void bumpUserAuthVersion(userId);
  } else {
    tokenUserCache.clear();
  }
}

export async function invalidateTokenUserCacheAsync(
  userId?: string,
): Promise<void> {
  if (userId) {
    tokenUserCache.deleteWhere(
      (cached) =>
        cached.user?.id === userId || (cached.user as any)?.sub === userId,
    );
    await bumpUserAuthVersion(userId);
  } else {
    tokenUserCache.clear();
  }
}

/**
 * Invalidate and block a specific revoked session identifier
 */
export function invalidateSessionCache(sessionId?: string, userId?: string) {
  if (sessionId) {
    revokedSessionsCache.set(
      sessionId,
      true,
      AUTH_SESSION_REVOKED_TTL_SECONDS * 1000,
    );
    tokenUserCache.deleteWhere((cached) => cached.sessionId === sessionId);
    void markSessionRevokedDistributed(sessionId);
  } else {
    revokedSessionsCache.clear();
  }
  if (userId) {
    invalidateTokenUserCache(userId);
  }
}

export async function invalidateSessionCacheAsync(
  sessionId?: string,
  userId?: string,
): Promise<void> {
  if (sessionId) {
    revokedSessionsCache.set(
      sessionId,
      true,
      AUTH_SESSION_REVOKED_TTL_SECONDS * 1000,
    );
    tokenUserCache.deleteWhere((cached) => cached.sessionId === sessionId);
    await markSessionRevokedDistributed(sessionId);
  } else {
    revokedSessionsCache.clear();
  }
  if (userId) {
    await invalidateTokenUserCacheAsync(userId);
  }
}

/**
 * Safely derive a deterministic session identifier from JWT claims or token payload
 */
export function deriveSessionId(token: string, claimsOrUser?: any): string {
  if (claimsOrUser?.session_id) {
    return claimsOrUser.session_id;
  }
  try {
    const parts = token.split('.');
    if (parts.length >= 2) {
      const payload = JSON.parse(
        Buffer.from(parts[1], 'base64').toString('utf-8'),
      );
      if (payload.session_id) {
        return payload.session_id;
      }
    }
  } catch {
    // Fall back to token hash
  }

  const userId = claimsOrUser?.id || claimsOrUser?.sub || 'anonymous';
  const tokenSig = token.split('.')[2] || token;
  return crypto
    .createHash('sha256')
    .update(`${userId}:${tokenSig}`)
    .digest('hex');
}

@Injectable()
export class SupabaseAuthGuard implements CanActivate {
  private readonly logger = new Logger(SupabaseAuthGuard.name);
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

    const request = context.switchToHttp().getRequest();
    const authHeader = request.headers.authorization;
    let token = '';

    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.substring(7);
    } else if (request.headers.cookie) {
      // Extract from Supabase SSR cookie
      const cookies = request.headers.cookie;
      const match = cookies.match(/(?:^|;)\s*sb-[a-z0-9]+-auth-token=([^;]+)/);
      if (match) {
        try {
          const parsed = JSON.parse(decodeURIComponent(match[1]));
          token = parsed[0];
          if (typeof token !== 'string') {
            token = parsed.access_token || parsed[0] || '';
          }
        } catch (e) {
          token = decodeURIComponent(match[1]);
        }
      }
    }

    if (!token) {
      throw new UnauthorizedException('Authentication token is missing');
    }

    const now = Date.now();
    const {
      idleTimeoutMs,
      absoluteTimeoutMs,
      persistentTimeoutMs,
      lastActiveThrottleMs,
    } = getSessionTimeoutConfig();
    const tokenHash = hashAuthToken(token);
    const redis = getAuthRedisClient();
    let redisUnavailable = false;

    // Decode unverified JWT hint solely to construct deterministic Redis lookup keys.
    // Never trust unverified claims for authentication; cached entries were previously verified.
    let hintUserId: string | undefined;
    let hintSessionId: string | undefined;
    try {
      const parts = token.split('.');
      if (parts.length >= 2) {
        const payload = JSON.parse(
          Buffer.from(parts[1], 'base64').toString('utf-8'),
        );
        if (typeof payload?.sub === 'string' && payload.sub) {
          hintUserId = payload.sub;
        }
        if (typeof payload?.session_id === 'string' && payload.session_id) {
          hintSessionId = payload.session_id;
        }
      }
    } catch {
      // Non-JWT or opaque token; hint stays undefined
    }

    const evaluatePlatformRestrictions = (
      platformState: any,
      platformConfig: any,
      candidateUser: any,
    ) => {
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
        const url = (request.originalUrl || request.url || '').toLowerCase();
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
    };

    if (redis) {
      // Distributed Redis fast path (1 MGET round trip)
      try {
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

        const results = await withRedisTimeout(redis.mget<unknown[]>(...mgetKeys));
        let idx = 0;
        const rawTokenEntry = results?.[idx++];
        const rawPlatformState = results?.[idx++];
        const rawRevoked = hintSessionId ? results?.[idx++] : null;
        const rawUserVer = hintUserId ? results?.[idx++] : null;

        if (rawRevoked === '1' || rawRevoked === 1 || rawRevoked === true) {
          await withRedisTimeout(redis.del(authCacheKeys.token(tokenHash))).catch(
            () => {},
          );
          throw new UnauthorizedException(
            'Session has been revoked. Please sign in again.',
          );
        }

        const parsedTokenEntry =
          safeParseCachedJson<CachedTokenUser>(rawTokenEntry);
        if (rawTokenEntry !== null && rawTokenEntry !== undefined && !parsedTokenEntry) {
          // Corrupted cache payload — purge and fall back to authoritative verification
          await withRedisTimeout(redis.del(authCacheKeys.token(tokenHash))).catch(
            () => {},
          );
        }

        const parsedPlatform = safeParseCachedJson<{
          emergencyMode?: boolean;
          maintenanceMode?: boolean;
        }>(rawPlatformState);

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
            : (await getUserAndTenantVersions(parsedTokenEntry.user.id)).userVer;

          if (
            currentUserVer !== null &&
            parsedTokenEntry.userVer === currentUserVer
          ) {
            // If hintSessionId wasn't in JWT, still check revocation for cached sessionId
            if (!hintSessionId) {
              const revCheck = await isSessionRevokedDistributed(
                parsedTokenEntry.sessionId,
              );
              if (revCheck.redisUnavailable) {
                redisUnavailable = true;
              } else if (revCheck.revoked) {
                await withRedisTimeout(
                  redis.del(authCacheKeys.token(tokenHash)),
                ).catch(() => {});
                throw new UnauthorizedException(
                  'Session has been revoked. Please sign in again.',
                );
              }
            }

            if (!redisUnavailable) {
              // Authoritative DB verification of security-critical state prevents stale Redis
              // cache from bypassing suspensions, revocations, or demotions when Redis writes fail.
              if (this.prisma) {
                let authDbError = false;
                const [
                  dbPlatformState,
                  dbPlatformConfig,
                  dbUser,
                  dbTenant,
                  dbSession,
                ] = await Promise.all([
                  (this.prisma as any).platformSecurityState
                    ?.findUnique({ where: { id: 'global' } })
                    ?.catch(() => null),
                  (this.prisma as any).platformConfig
                    ?.findUnique({ where: { id: 'global' } })
                    ?.catch(() => null),
                  (this.prisma as any).user
                    ?.findUnique({
                      where: { id: parsedTokenEntry.user.id },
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
                  request.tenantId && !parsedTokenEntry.user.isSuperAdmin
                    ? (this.prisma as any).tenant
                        ?.findUnique({
                          where: { id: request.tenantId },
                          select: { securityStatus: true },
                        })
                        ?.catch(() => null)
                    : Promise.resolve(null),
                  this.prisma.userSession
                    ?.findUnique({
                      where: { sessionId: parsedTokenEntry.sessionId },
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
                    ?.catch(() => {
                      authDbError = true;
                      return null;
                    }),
                ]);

                if (authDbError) {
                  throw new UnauthorizedException(
                    'Authentication verification temporarily unavailable',
                  );
                }

                const effectiveUser = {
                  ...parsedTokenEntry.user,
                  ...(dbUser
                    ? {
                        isSuperAdmin: Boolean(dbUser.isSuperAdmin),
                        status: dbUser.status || 'ACTIVE',
                        securityStatus: dbUser.securityStatus,
                        mustResetPassword: Boolean(dbUser.mustResetPassword),
                        name: dbUser.name || parsedTokenEntry.user.name,
                        phone: dbUser.phone || parsedTokenEntry.user.phone,
                        avatar: dbUser.avatar || parsedTokenEntry.user.avatar,
                        dbUser,
                      }
                    : {}),
                };

                if (effectiveUser.securityStatus === 'LOCKED') {
                  await withRedisTimeout(
                    redis.del(authCacheKeys.token(tokenHash)),
                  ).catch(() => {});
                  throw new ForbiddenException(
                    'Your account has been locked due to security policy. Please contact your system administrator.',
                  );
                }
                if (effectiveUser.status && effectiveUser.status !== 'ACTIVE') {
                  await withRedisTimeout(
                    redis.del(authCacheKeys.token(tokenHash)),
                  ).catch(() => {});
                  throw new UnauthorizedException(
                    'User account is deactivated or suspended',
                  );
                }
                if (effectiveUser.mustResetPassword) {
                  const url = (
                    request.originalUrl ||
                    request.url ||
                    ''
                  ).toLowerCase();
                  const isAllowedPath =
                    url.includes('/auth/password') ||
                    url.includes('/auth/me') ||
                    url.includes('/auth/logout') ||
                    url.includes('/sessions');
                  if (!isAllowedPath) {
                    throw new ForbiddenException(
                      'PASSWORD_RESET_REQUIRED: An administrator has required that you reset your password before continuing.',
                    );
                  }
                }
                if (dbTenant && dbTenant.securityStatus === 'LOCKED') {
                  await withRedisTimeout(
                    redis.del(authCacheKeys.token(tokenHash)),
                  ).catch(() => {});
                  throw new ForbiddenException(
                    'Your organization has been temporarily locked for security verification. Please contact support.',
                  );
                }

                evaluatePlatformRestrictions(
                  dbPlatformState ?? parsedPlatform,
                  dbPlatformConfig ?? parsedPlatform,
                  effectiveUser,
                );

                if (dbSession?.revokedAt) {
                  await withRedisTimeout(
                    redis.del(authCacheKeys.token(tokenHash)),
                  ).catch(() => {});
                  throw new UnauthorizedException(
                    'Session has been revoked. Please sign in again.',
                  );
                }

                const isPersistent = Boolean(
                  dbSession?.rememberMe ?? parsedTokenEntry.rememberMe,
                );
                const createdAtMs = dbSession?.createdAt
                  ? dbSession.createdAt.getTime()
                  : parsedTokenEntry.createdAt;
                const lastActiveMs = dbSession?.lastActiveAt
                  ? dbSession.lastActiveAt.getTime()
                  : parsedTokenEntry.lastActiveAt;
                const maxLifetime = isPersistent
                  ? persistentTimeoutMs
                  : absoluteTimeoutMs;
                const effectiveExpiresAt = dbSession?.expiresAt
                  ? dbSession.expiresAt.getTime()
                  : createdAtMs + maxLifetime;

                const isExpired = isPersistent
                  ? now > createdAtMs + persistentTimeoutMs ||
                    now > effectiveExpiresAt
                  : now > createdAtMs + absoluteTimeoutMs ||
                    now > effectiveExpiresAt ||
                    now > lastActiveMs + idleTimeoutMs;

                if (isExpired) {
                  await markSessionRevokedDistributed(
                    parsedTokenEntry.sessionId,
                  );
                  await withRedisTimeout(
                    redis.del(authCacheKeys.token(tokenHash)),
                  ).catch(() => {});
                } else {
                  if (dbUser) {
                    request._verifiedDbUser = dbUser;
                  }
                  request.user = effectiveUser;
                  request.sessionId = parsedTokenEntry.sessionId;
                  return true;
                }
              } else {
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
                );

                const isPersistent = Boolean(parsedTokenEntry.rememberMe);
                const isExpired = isPersistent
                  ? now > parsedTokenEntry.createdAt + persistentTimeoutMs
                  : now > parsedTokenEntry.createdAt + absoluteTimeoutMs ||
                    now > parsedTokenEntry.lastActiveAt + idleTimeoutMs;

                if (isExpired) {
                  await markSessionRevokedDistributed(
                    parsedTokenEntry.sessionId,
                  );
                  await withRedisTimeout(
                    redis.del(authCacheKeys.token(tokenHash)),
                  ).catch(() => {});
                } else {
                  request.user = parsedTokenEntry.user;
                  request.sessionId = parsedTokenEntry.sessionId;
                  return true;
                }
              }
            }
          }
        }
      } catch (redisErr: any) {
        if (
          redisErr instanceof UnauthorizedException ||
          redisErr instanceof ForbiddenException
        ) {
          throw redisErr;
        }
        redisUnavailable = true;
        this.logger.warn(
          `Redis auth cache unavailable, falling back to authoritative verification: ${redisErr?.message || redisErr}`,
        );
      }
    } else if (!isLocalAuthCacheFallbackAllowed()) {
      warnMissingRedisInProduction();
    } else {
      // Redis-less local fallback (bounded LRU cache, non-production only)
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
          tokenUserCache.delete(tokenHash);
          revokedSessionsCache.set(
            cached.sessionId,
            true,
            AUTH_SESSION_REVOKED_TTL_SECONDS * 1000,
          );
        } else if (!this.prisma) {
          cached.lastActiveAt = now;
          request.user = cached.user;
          request.sessionId = cached.sessionId;
          return true;
        }
      }
    }

    const supabase = getSupabaseClient();
    let user: any = null;
    let sessionId = '';

    const isSupabaseOutageError = (err: unknown): boolean => {
      if (!err || typeof err !== 'object') return true;
      const errObj = err as { status?: number; code?: string; name?: string; message?: string };
      if (typeof errObj.status === 'number') {
        return errObj.status === 0 || errObj.status >= 500;
      }
      const msg = (errObj.message || '').toLowerCase();
      if (
        msg.includes('invalid') ||
        msg.includes('expired') ||
        msg.includes('malformed') ||
        msg.includes('signature') ||
        msg.includes('jwt')
      ) {
        return false;
      }
      return true;
    };

    try {
      const { data, error } = await (supabase.auth as any).getClaims(token);
      if (!error && data?.claims) {
        const verifiedClaims = validateVerifiedJwtClaims(
          data.claims as Record<string, unknown>,
          { requireExp: process.env.NODE_ENV === 'production' },
        );
        sessionId = deriveSessionId(token, verifiedClaims);
        user = {
          ...verifiedClaims,
          id: verifiedClaims.sub,
          sub: verifiedClaims.sub,
          email: verifiedClaims.email,
          user_metadata: verifiedClaims.user_metadata || {},
          app_metadata: verifiedClaims.app_metadata || {},
          role: verifiedClaims.role,
          aud: verifiedClaims.aud,
          aal: verifiedClaims.aal || 'aal1',
          amr: Array.isArray(verifiedClaims.amr) ? verifiedClaims.amr : [],
          sessionId,
        };
      }
    } catch (claimsErr: unknown) {
      if (claimsErr instanceof JwtVerificationError) {
        tokenUserCache.delete(tokenHash);
        throw new UnauthorizedException(claimsErr.message);
      }
      // Fall through to getUser on Supabase client/network errors
    }

    if (!user) {
      try {
        const { data, error } = await supabase.auth.getUser(token);
        if (!error && data?.user) {
          user = { ...data.user };
          sessionId = deriveSessionId(token, data.user);
          // Only enrich aal/amr/sessionId if token can be cryptographically verified
          try {
            const offlineClaims = await verifySupabaseJwtOffline(token);
            if (offlineClaims.aal) user.aal = offlineClaims.aal;
            if (Array.isArray(offlineClaims.amr)) user.amr = offlineClaims.amr;
            if (offlineClaims.session_id) sessionId = offlineClaims.session_id;
            if (typeof offlineClaims.exp === 'number') user.exp = offlineClaims.exp;
          } catch {
            // Never decode unverified JWT payloads; keep defaults from Supabase getUser
          }
        } else if (error) {
          throw error;
        }
      } catch (netErr: unknown) {
        if (!isSupabaseOutageError(netErr)) {
          tokenUserCache.delete(tokenHash);
          throw new UnauthorizedException('Invalid or expired authentication token');
        }

        // During a Supabase Auth network/5xx outage, ONLY accept tokens that pass
        // full cryptographic signature + claims verification against trusted keys.
        try {
          const verifiedClaims = await verifySupabaseJwtOffline(token);
          sessionId = deriveSessionId(token, verifiedClaims);
          user = {
            ...verifiedClaims,
            id: verifiedClaims.sub,
            sub: verifiedClaims.sub,
            email: verifiedClaims.email,
            user_metadata: verifiedClaims.user_metadata || {},
            app_metadata: verifiedClaims.app_metadata || {},
            role: verifiedClaims.role || 'authenticated',
            aud: verifiedClaims.aud || 'authenticated',
            aal: verifiedClaims.aal || 'aal1',
            amr: Array.isArray(verifiedClaims.amr) ? verifiedClaims.amr : [],
            sessionId,
          };
        } catch {
          tokenUserCache.delete(tokenHash);
          throw new UnauthorizedException(
            'Invalid, expired, or unverifiable authentication token',
          );
        }
      }

      if (!user.id) user.id = user.sub;
      if (!user.sub) user.sub = user.id;
      user.aal = user.aal || 'aal1';
      user.amr = Array.isArray(user.amr) ? user.amr : [];
      user.sessionId = sessionId;
    }

    if (!user.aal) {
      user.aal = 'aal1';
    }
    user.sessionId = sessionId;

    // Enforce Google-only OAuth authentication on the backend
    if (
      process.env.ENFORCE_GOOGLE_ONLY_AUTH !== 'false' &&
      process.env.NODE_ENV !== 'test'
    ) {
      const amrMethods = Array.isArray(user.amr)
        ? user.amr.map((entry: any) =>
            typeof entry === 'string' ? entry : entry?.method,
          )
        : [];
      const hasPasswordAmr = amrMethods.includes('password');
      const hasOAuthAmr = amrMethods.includes('oauth');
      const primaryProvider = String(
        user.app_metadata?.provider || '',
      ).toLowerCase();
      const providers = Array.isArray(user.app_metadata?.providers)
        ? user.app_metadata.providers.map((p: any) => String(p).toLowerCase())
        : [];
      const isGoogleProvider =
        primaryProvider === 'google' ||
        (providers.includes('google') && !hasPasswordAmr);

      if ((hasPasswordAmr && !hasOAuthAmr) || (primaryProvider && !isGoogleProvider)) {
        tokenUserCache.delete(tokenHash);
        throw new UnauthorizedException(
          'Google authentication is required. Password sign-in is disabled.',
        );
      }

      if (user.user_metadata?.email_verified === false) {
        tokenUserCache.delete(tokenHash);
        throw new UnauthorizedException(
          'A verified Google email address is required to access ClixPro.',
        );
      }
    }

    // Check fast revoked set (local fallback + distributed Redis)
    if (revokedSessionsCache.get(sessionId)) {
      tokenUserCache.delete(tokenHash);
      throw new UnauthorizedException(
        'Session has been revoked. Please sign in again.',
      );
    }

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
    const isSessionRemembered =
      request.headers['x-remember-me'] === 'true' ||
      request.headers['x-remember-me'] === '1';

    // Check DB for session revocation, absolute timeout, idle timeout, and P4 security status
    if (this.prisma) {
      try {
        // P4 Server-Side Check 1 & 2: Concurrently evaluate Platform Security State, Config, User Profile & Session Record
        let authDbError = false;
        const [
          fetchedPlatformState,
          fetchedPlatformConfig,
          dbUser,
          dbTenant,
          sessionRecord,
        ] = await Promise.all([
          (this.prisma as any).platformSecurityState
            ?.findUnique({ where: { id: 'global' } })
            ?.catch(() => null),
          (this.prisma as any).platformConfig
            ?.findUnique({ where: { id: 'global' } })
            ?.catch(() => null),
          (this.prisma as any).user
            ?.findUnique({
              where: { id: user.id },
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
          request.tenantId && !user.isSuperAdmin
            ? (this.prisma as any).tenant
                ?.findUnique({
                  where: { id: request.tenantId },
                  select: { securityStatus: true },
                })
                ?.catch(() => null)
            : Promise.resolve(null),
          this.prisma.userSession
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
            ?.catch((err: any) => {
              authDbError = true;
              this.logger.warn(
                `Session lookup failed: ${err?.message || err}`,
              );
              return null;
            }),
        ]);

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

        cachedPlatformSecurityState = {
          state: fetchedPlatformState,
          expiresAt: now + 30000,
        };
        cachedPlatformConfig = {
          config: fetchedPlatformConfig,
          expiresAt: now + 30000,
        };
        if (redis && !redisUnavailable) {
          void withRedisTimeout(
            redis.set(
              authCacheKeys.platformState(),
              {
                emergencyMode: Boolean(fetchedPlatformState?.emergencyMode),
                maintenanceMode: Boolean(fetchedPlatformConfig?.maintenanceMode),
              },
              { ex: 30 },
            ),
          ).catch(() => {});
        }

        const platformState = fetchedPlatformState;
        const platformConfig = fetchedPlatformConfig;

        if (dbUser) {
          user.isSuperAdmin = Boolean(dbUser.isSuperAdmin);
          user.status = dbUser.status || user.status || 'ACTIVE';
          user.name = dbUser.name || user.name;
          user.phone = dbUser.phone || user.phone;
          user.avatar = dbUser.avatar || user.avatar;
          user.dbUser = dbUser;
        }

        if (platformState?.emergencyMode) {
          const isSuperAdmin = user.isSuperAdmin === true;
          const isAal2 = user.aal === 'aal2';
          if (!isSuperAdmin || !isAal2) {
            tokenUserCache.delete(tokenHash);
            throw new ForbiddenException(
              'Platform is in emergency lockdown mode. Access restricted to verified Super Admins with AAL2 authentication.',
            );
          }
        }

        if (platformConfig?.maintenanceMode) {
          const isSuperAdmin = user.isSuperAdmin === true;
          const url = (request.originalUrl || request.url || '').toLowerCase();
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

        if (dbUser && dbUser.securityStatus === 'LOCKED') {
          revokedSessionsCache.set(
            sessionId,
            true,
            AUTH_SESSION_REVOKED_TTL_SECONDS * 1000,
          );
          tokenUserCache.delete(tokenHash);
          await markSessionRevokedDistributed(sessionId);
          throw new ForbiddenException(
            'Your account has been locked due to security policy. Please contact your system administrator.',
          );
        }

        if (dbUser && dbUser.mustResetPassword) {
          user.mustResetPassword = true;
          const url = (request.originalUrl || request.url || '').toLowerCase();
          const isAllowedPath =
            url.includes('/auth/password') ||
            url.includes('/auth/me') ||
            url.includes('/auth/logout') ||
            url.includes('/sessions');
          if (!isAllowedPath) {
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

        const ip = getClientIp(request);
        const ua = request.headers['user-agent'] || '';
        const deviceInfo = parseUserAgent(ua);
        const isRememberMeHeader =
          request.headers['x-remember-me'] === 'true' ||
          request.headers['x-remember-me'] === '1';

        let isSessionRemembered = false;

        if (sessionRecord) {
          sessionCreatedAt = sessionRecord.createdAt.getTime();
          sessionLastActiveAt = sessionRecord.lastActiveAt.getTime();
          isSessionRemembered = Boolean(sessionRecord.rememberMe);

          // If client passes explicit X-Remember-Me and session is not marked, upgrade session persistence
          if (isRememberMeHeader && !sessionRecord.rememberMe) {
            isSessionRemembered = true;
            await this.prisma.userSession
              .update({
                where: { sessionId },
                data: {
                  rememberMe: true,
                  expiresAt: new Date(sessionCreatedAt + persistentTimeoutMs),
                },
              })
              .catch(() => {});
          }

          // 1. Check explicit revocation
          if (sessionRecord.revokedAt) {
            revokedSessionsCache.set(
              sessionId,
              true,
              AUTH_SESSION_REVOKED_TTL_SECONDS * 1000,
            );
            tokenUserCache.delete(tokenHash);
            await markSessionRevokedDistributed(sessionId);
            throw new UnauthorizedException(
              'Session has been revoked. Please sign in again.',
            );
          }

          // 2. Check absolute / persistent timeout expiry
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
            revokedSessionsCache.set(
              sessionId,
              true,
              AUTH_SESSION_REVOKED_TTL_SECONDS * 1000,
            );
            tokenUserCache.delete(tokenHash);
            await markSessionRevokedDistributed(sessionId);
            await this.prisma.userSession
              .update({
                where: { sessionId },
                data: { revokedAt: new Date() },
              })
              .catch(() => {});

            await this.prisma.auditLog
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

          // 3. Check idle timeout expiry (for non-persistent sessions)
          if (!isSessionRemembered) {
            const idleExpiresAt = sessionLastActiveAt + idleTimeoutMs;
            if (now > idleExpiresAt) {
              revokedSessionsCache.set(
                sessionId,
                true,
                AUTH_SESSION_REVOKED_TTL_SECONDS * 1000,
              );
              tokenUserCache.delete(tokenHash);
              await markSessionRevokedDistributed(sessionId);
              await this.prisma.userSession
                .update({
                  where: { sessionId },
                  data: { revokedAt: new Date() },
                })
                .catch(() => {});

              await this.prisma.auditLog
                .create({
                  data: {
                    userId: user.id,
                    action: 'SESSION_EXPIRED_IDLE',
                    module: 'Security',
                    details: {
                      sessionId: sessionRecord.id,
                      idleMinutes: Math.round(
                        (now - sessionLastActiveAt) / 60000,
                      ),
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
          }

          // 4. Valid active session - throttle lastActiveAt updates
          if (now - sessionLastActiveAt > lastActiveThrottleMs) {
            sessionLastActiveAt = now;
            await this.prisma.userSession
              .update({
                where: { sessionId },
                data: {
                  lastActiveAt: new Date(),
                  ipAddress: typeof ip === 'string' ? ip : null,
                },
              })
              .catch(() => {});
          }
        } else {
          isSessionRemembered = isRememberMeHeader;

          // Check prior session history for device matching before registering new session (single query)
          const recentUserSessions = await this.prisma.userSession
            .findMany({
              where: { userId: user.id },
              select: {
                deviceType: true,
                browser: true,
                operatingSystem: true,
              },
              take: 20,
            })
            .catch(() => [] as any[]);

          const firstLogin = recentUserSessions.length === 0;
          const priorMatchingSession = recentUserSessions.find(
            (s) =>
              s.deviceType === deviceInfo.deviceType &&
              s.browser === deviceInfo.browser &&
              s.operatingSystem === deviceInfo.operatingSystem,
          );
          const isNewDevice = !firstLogin && !priorMatchingSession;
          const loginAction = isNewDevice
            ? 'NEW_DEVICE_LOGIN'
            : 'LOGIN_SUCCESS';

          const initialExpiresAt = isSessionRemembered
            ? new Date(now + persistentTimeoutMs)
            : new Date(now + absoluteTimeoutMs);

          // Register new session and emit audit log concurrently
          const [createdSession] = await Promise.all([
            this.prisma.userSession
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
            this.prisma.auditLog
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

            // Phase P1 & P2: Gated alert delivery with distributed Redis deduplication
            if (loginAction === 'NEW_DEVICE_LOGIN') {
              try {
                const shouldAlert =
                  await this.emailServiceInstance.shouldSendNewDeviceAlert(
                    user.id,
                    deviceInfo.browser,
                    deviceInfo.operatingSystem,
                    deviceInfo.deviceType,
                  );

                if (shouldAlert) {
                  // 1. In-App Notification (Tenant Scoped & FORCE RLS Safe)
                  try {
                    const membership = await this.prisma.tenantUser
                      .findFirst({
                        where: { userId: user.id, status: 'ACTIVE' },
                        select: { tenantId: true },
                      })
                      .catch(() => null);

                    if (membership?.tenantId) {
                      const notifTitle = 'New Sign-In Detected';
                      const notifMessage = `Your account was signed in from a new ${deviceInfo.browser} browser on ${deviceInfo.operatingSystem}.`;

                      if (this.notificationsService) {
                        await this.notificationsService
                          .createNotification(
                            membership.tenantId,
                            user.id,
                            notifTitle,
                            notifMessage,
                            'SECURITY',
                          )
                          .catch((err) => {
                            this.logger.warn(
                              `Failed to create in-app notification for new device sign-in: ${err?.message || err}`,
                            );
                          });
                      } else {
                        await this.prisma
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
                          .catch((err) => {
                            this.logger.warn(
                              `Failed to create in-app notification via tenant context: ${err?.message || err}`,
                            );
                          });
                      }
                    }
                  } catch (notifErr: any) {
                    this.logger.warn(
                      `Non-fatal error in new device in-app notification dispatch: ${notifErr?.message || notifErr}`,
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
                      // Fire-and-forget asynchronous alert: does not block or fail login
                      this.emailServiceInstance
                        .sendNewDeviceAlert({
                          to: verifiedEmail,
                          deviceType: deviceInfo.deviceType,
                          browser: deviceInfo.browser,
                          operatingSystem: deviceInfo.operatingSystem,
                          ipAddress: typeof ip === 'string' ? ip : null,
                          time: new Date(),
                        })
                        .catch((emailErr) => {
                          this.logger.warn(
                            `Non-fatal error sending new device security email: ${emailErr?.message || emailErr}`,
                          );
                        });
                    }
                  } catch (emailDispatchErr: any) {
                    this.logger.warn(
                      `Non-fatal error in security email dispatch trigger: ${emailDispatchErr?.message || emailDispatchErr}`,
                    );
                  }
                }
              } catch (alertGateErr: any) {
                this.logger.warn(
                  `Non-fatal error during new-device alert gating: ${alertGateErr?.message || alertGateErr}`,
                );
              }
            }
          } else {
            // Concurrent request fallback: retrieve the existing session record if another request inserted it
            const existingFallback = await this.prisma.userSession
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
        }
      } catch (dbErr: any) {
        if (
          dbErr instanceof UnauthorizedException ||
          dbErr instanceof ForbiddenException
        ) {
          throw dbErr;
        }
        // Suppress other non-fatal session registry DB errors
      }
    }

    // Cache valid user for up to 60 seconds, clamped to the token's own exp claim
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

    request.user = user;
    request.sessionId = sessionId;
    return true;
  }
}
