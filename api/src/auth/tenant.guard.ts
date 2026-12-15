import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Logger,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { TenantContextService } from '../common/context/tenant-context.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  AUTH_CACHE_LOCAL_MAX_ENTRIES,
  BoundedLruCache,
  authCacheKeys,
  bumpTenantAuthVersion,
  bumpUserAuthVersion,
  coalesceInFlight,
  ensureUserAndTenantVersions,
  getAuthRedisClient,
  isLocalAuthCacheFallbackAllowed,
  parseVersionValue,
  safeParseCachedJson,
  setVersionedRedisEntry,
  warnMissingRedisInProduction,
  withRedisTimeout,
} from './distributed-auth-cache.util';

interface CachedUserRecord {
  userRecord: any;
  expiresAt: number;
  userVer?: number;
  tenantVer?: number;
  primaryTenantId?: string;
}

const userMembershipCache = new BoundedLruCache<CachedUserRecord>(
  AUTH_CACHE_LOCAL_MAX_ENTRIES,
);

// Periodically clean expired user memberships in local fallback
setInterval(() => {
  userMembershipCache.sweepExpired();
}, 60000).unref?.();

/**
 * Invalidate cached membership for a user when roles/status change
 */
export function invalidateUserTenantCache(userId?: string) {
  if (userId) {
    userMembershipCache.deleteByPrefix(`${userId}:`);
    void bumpUserAuthVersion(userId);
  } else {
    userMembershipCache.clear();
  }
}

export async function invalidateUserTenantCacheAsync(
  userId?: string,
): Promise<void> {
  if (userId) {
    userMembershipCache.deleteByPrefix(`${userId}:`);
    await bumpUserAuthVersion(userId);
  } else {
    userMembershipCache.clear();
  }
}

export async function invalidateTenantAuthCacheAsync(
  tenantId: string,
): Promise<void> {
  if (!tenantId) return;
  userMembershipCache.clear();
  await bumpTenantAuthVersion(tenantId);
}

@Injectable()
export class TenantGuard implements CanActivate {
  private readonly logger = new Logger(TenantGuard.name);

  constructor(
    private prisma: PrismaService,
    @Optional() private tenantContext?: TenantContextService,
  ) {}

  private extractRequestedTenantId(request: any): string | undefined {
    const rawTenantHeader = request.headers?.['x-tenant-id'];
    if (rawTenantHeader === undefined) {
      return undefined;
    }

    let candidate: string;
    if (Array.isArray(rawTenantHeader)) {
      if (
        rawTenantHeader.length !== 1 ||
        typeof rawTenantHeader[0] !== 'string'
      ) {
        throw new ForbiddenException('Invalid tenant header');
      }
      candidate = rawTenantHeader[0].trim();
    } else if (typeof rawTenantHeader === 'string') {
      candidate = rawTenantHeader.trim();
    } else {
      throw new ForbiddenException('Invalid tenant header');
    }

    if (!candidate) {
      throw new ForbiddenException('Invalid tenant header');
    }

    return candidate;
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const user = request.user;
    const now = Date.now();

    if (!user) {
      throw new UnauthorizedException('User not authenticated');
    }

    const requestedTenantId = this.extractRequestedTenantId(request);
    const tenantScope = requestedTenantId || 'default';
    const localCacheKey = `${user.id}:${tenantScope}`;

    // Request-scoped memoization avoids duplicate lookups within the same HTTP request
    let userRecord: any = request._tenantGuardUserRecord || null;
    const redis = getAuthRedisClient();
    let redisUnavailable = false;
    let preFetchUserVer: number | null = null;
    let preFetchTenantVer: number | null = null;

    if (!userRecord && redis) {
      try {
        const mgetKeys = [
          authCacheKeys.userVersion(user.id),
          authCacheKeys.membership(user.id, tenantScope),
        ];
        if (requestedTenantId) {
          mgetKeys.push(authCacheKeys.tenantVersion(requestedTenantId));
        }
        const res = await withRedisTimeout(redis.mget<unknown[]>(...mgetKeys));
        const currentUserVer = parseVersionValue(res?.[0]);
        const rawMembership = res?.[1];
        const currentTenantVer = requestedTenantId
          ? parseVersionValue(res?.[2])
          : null;

        preFetchUserVer = currentUserVer;
        preFetchTenantVer = currentTenantVer;

        const parsed = safeParseCachedJson<CachedUserRecord>(rawMembership);
        if (rawMembership !== null && rawMembership !== undefined && !parsed) {
          await withRedisTimeout(
            redis.del(authCacheKeys.membership(user.id, tenantScope)),
          ).catch(() => {});
        }

        if (
          !this.prisma &&
          parsed &&
          parsed.userRecord &&
          typeof parsed.expiresAt === 'number' &&
          parsed.expiresAt > now &&
          currentUserVer !== null &&
          parsed.userVer === currentUserVer
        ) {
          let tenantVersionMatches = false;
          if (requestedTenantId) {
            tenantVersionMatches =
              currentTenantVer !== null && parsed.tenantVer === currentTenantVer;
          } else if (parsed.primaryTenantId) {
            const tvRaw = await withRedisTimeout(
              redis.get(authCacheKeys.tenantVersion(parsed.primaryTenantId)),
            );
            const tv = parseVersionValue(tvRaw);
            tenantVersionMatches = tv !== null && parsed.tenantVer === tv;
          }

          if (tenantVersionMatches) {
            userRecord = parsed.userRecord;
          }
        }
      } catch (err: any) {
        redisUnavailable = true;
        this.logger.warn(
          `Redis membership cache unavailable, falling back to DB: ${err?.message || err}`,
        );
      }
    } else if (!userRecord && !redis) {
      if (!isLocalAuthCacheFallbackAllowed()) {
        warnMissingRedisInProduction();
      } else if (!this.prisma) {
        const cached = userMembershipCache.get(localCacheKey);
        if (cached && cached.expiresAt > now) {
          userRecord = cached.userRecord || cached;
        }
      }
    }

    if (!userRecord) {
      if (
        redis &&
        !redisUnavailable &&
        (preFetchUserVer === null ||
          (requestedTenantId && preFetchTenantVer === null))
      ) {
        // Capture or initialize explicit non-zero versions before DB fetch
        const verCheck = await ensureUserAndTenantVersions(
          user.id,
          requestedTenantId,
        );
        if (verCheck.redisUnavailable) {
          redisUnavailable = true;
        } else {
          preFetchUserVer = verCheck.userVer;
          if (requestedTenantId) {
            preFetchTenantVer = verCheck.tenantVer;
          }
        }
      }

      userRecord = await coalesceInFlight(
        `tenant-membership:${user.id}:${tenantScope}`,
        () =>
          this.prisma.withTenantContext({ userId: user.id }, async (tx) =>
            tx.user.findUnique({
              where: { id: user.id },
              select: {
                id: true,
                status: true,
                isSuperAdmin: true,
                memberships: {
                  where: { status: 'ACTIVE' },
                  select: {
                    tenantId: true,
                    isOrgOwner: true,
                    branchId: true,
                    status: true,
                    role: {
                      include: {
                        permissions: true,
                      },
                    },
                    tenant: {
                      select: {
                        id: true,
                        name: true,
                        status: true,
                      },
                    },
                  },
                },
              },
            }),
          ),
      );

      if (userRecord) {
        const primaryTenantId =
          requestedTenantId || userRecord.memberships?.[0]?.tenantId;
        if (redis && !redisUnavailable && preFetchUserVer !== null) {
          let tenantVerToStore = preFetchTenantVer;
          if (!requestedTenantId && primaryTenantId) {
            const tv = await ensureUserAndTenantVersions(
              user.id,
              primaryTenantId,
            );
            if (!tv.redisUnavailable) {
              tenantVerToStore = tv.tenantVer;
            }
          }
          const entry: CachedUserRecord = {
            userRecord,
            expiresAt: now + 60000,
            userVer: preFetchUserVer,
            tenantVer: tenantVerToStore ?? undefined,
            primaryTenantId,
          };
          await setVersionedRedisEntry(
            authCacheKeys.membership(user.id, tenantScope),
            entry as unknown as Record<string, unknown>,
            60,
            preFetchUserVer,
            user.id,
            requestedTenantId ? preFetchTenantVer : undefined,
            requestedTenantId || undefined,
          );
        } else if (!redis && isLocalAuthCacheFallbackAllowed()) {
          userMembershipCache.set(
            localCacheKey,
            {
              userRecord,
              expiresAt: now + 60000,
            },
            60000,
          );
        }
      }
    }

    request._tenantGuardUserRecord = userRecord;

    if (!userRecord) {
      throw new UnauthorizedException('User account not found');
    }

    if (userRecord.status !== 'ACTIVE') {
      throw new UnauthorizedException(
        'User account is deactivated or suspended',
      );
    }

    if (userRecord.isSuperAdmin === true) {
      // Super Admin operating on a platform or tenant route
      let effectiveTenantId: string | undefined;

      if (requestedTenantId) {
        const targetTenant = await this.prisma.withTenantContext(
          { isSuperAdmin: true },
          async (tx) =>
            tx.tenant.findFirst({
              where: { id: requestedTenantId },
              select: { id: true },
            }),
        );

        if (!targetTenant) {
          throw new ForbiddenException('Invalid or unauthorized tenant');
        }
        effectiveTenantId = targetTenant.id;
      } else {
        throw new ForbiddenException(
          'Platform administrators must specify a target tenant via X-Tenant-Id to access tenant CRM resources.',
        );
      }

      request.tenantId = effectiveTenantId;
      request.userRole = {
        name: 'SUPER_ADMIN',
        permissions: [{ module: 'ALL', hasAccess: true }],
        isActive: true,
      };
      request.isSuperAdmin = true;
      request.isOrgOwner = true;
      request.isOrgAdmin = true;

      this.tenantContext?.setContext({
        userId: user.id,
        tenantId: effectiveTenantId,
        isSuperAdmin: true,
        isOrgOwner: true,
        userRole: request.userRole,
      });

      return true;
    }

    if (!userRecord.memberships || userRecord.memberships.length === 0) {
      throw new UnauthorizedException('User has no active tenant memberships');
    }

    const membership = requestedTenantId
      ? userRecord.memberships.find(
          (m: any) => m.tenantId === requestedTenantId,
        )
      : userRecord.memberships[0];

    if (!membership) {
      throw new ForbiddenException('Access to requested tenant is denied');
    }

    if (membership.tenant?.status === 'SUSPENDED') {
      throw new UnauthorizedException(
        'Your organization account is suspended. Please contact platform support.',
      );
    }

    request.tenantId = membership.tenantId;
    request.userRole = membership.role;
    request.isSuperAdmin = false;
    request.isOrgOwner = !!membership.isOrgOwner;
    request.branchId = membership.branchId || null;

    this.tenantContext?.setContext({
      userId: user.id,
      tenantId: membership.tenantId,
      isSuperAdmin: false,
      isOrgOwner: !!membership.isOrgOwner,
      branchId: membership.branchId || null,
      userRole: membership.role,
    });

    return true;
  }
}
