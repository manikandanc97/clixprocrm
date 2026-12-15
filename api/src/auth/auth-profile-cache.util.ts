import {
  AUTH_CACHE_LOCAL_MAX_ENTRIES,
  BoundedLruCache,
  authCacheKeys,
  bumpUserAuthVersion,
  ensureUserAndTenantVersions,
  getAuthRedisClient,
  isLocalAuthCacheFallbackAllowed,
  parseVersionValue,
  safeParseCachedJson,
  setVersionedRedisEntry,
  warnMissingRedisInProduction,
  withRedisTimeout,
} from './distributed-auth-cache.util';

export interface CachedUserProfile {
  data: any;
  expiresAt: number;
  userVer?: number;
  tenantVer?: number | null;
}

const meProfileCache = new BoundedLruCache<CachedUserProfile>(
  AUTH_CACHE_LOCAL_MAX_ENTRIES,
);

export function invalidateGetMeCache(userId?: string) {
  if (userId) {
    meProfileCache.deleteByPrefix(`${userId}:`);
    void bumpUserAuthVersion(userId);
  } else {
    meProfileCache.clear();
  }
}

export async function invalidateGetMeCacheAsync(userId?: string): Promise<void> {
  if (userId) {
    meProfileCache.deleteByPrefix(`${userId}:`);
    await bumpUserAuthVersion(userId);
  } else {
    meProfileCache.clear();
  }
}

export function getCachedUserProfile(cacheKey: string): any | null {
  const now = Date.now();
  const cached = meProfileCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.data;
  }
  return null;
}

export function setCachedUserProfile(
  cacheKey: string,
  data: any,
  ttlMs = 30000,
) {
  meProfileCache.set(
    cacheKey,
    {
      data,
      expiresAt: Date.now() + ttlMs,
    },
    ttlMs,
  );
}

export async function getCachedUserProfileAsync(
  userId: string,
  tenantId?: string | null,
): Promise<any | null> {
  const tenantScope = tenantId || 'default';
  const redis = getAuthRedisClient();
  if (!redis) {
    if (!isLocalAuthCacheFallbackAllowed()) {
      warnMissingRedisInProduction();
      return null;
    }
    return getCachedUserProfile(`${userId}:${tenantId || ''}`);
  }
  try {
    const keys = [
      authCacheKeys.userVersion(userId),
      authCacheKeys.profile(userId, tenantScope),
    ];
    if (tenantId) {
      keys.push(authCacheKeys.tenantVersion(tenantId));
    }
    const res = await withRedisTimeout(redis.mget<unknown[]>(...keys));
    const userVer = parseVersionValue(res?.[0]);
    const parsed = safeParseCachedJson<CachedUserProfile>(res?.[1]);
    const tenantVer = tenantId ? parseVersionValue(res?.[2]) : null;

    if (
      userVer !== null &&
      (!tenantId || tenantVer !== null) &&
      parsed &&
      parsed.data &&
      typeof parsed.expiresAt === 'number' &&
      parsed.expiresAt > Date.now() &&
      parsed.userVer === userVer &&
      (!tenantId || parsed.tenantVer === tenantVer)
    ) {
      return parsed.data;
    }
    return null;
  } catch {
    return null;
  }
}

export async function setCachedUserProfileAsync(
  userId: string,
  tenantId: string | null | undefined,
  data: any,
  preFetchVersions?: { userVer: number | null; tenantVer: number | null },
  ttlMs = 30000,
): Promise<void> {
  const tenantScope = tenantId || 'default';
  const redis = getAuthRedisClient();
  if (!redis) {
    if (!isLocalAuthCacheFallbackAllowed()) {
      warnMissingRedisInProduction();
      return;
    }
    setCachedUserProfile(`${userId}:${tenantId || ''}`, data, ttlMs);
    return;
  }
  const versions =
    preFetchVersions ||
    (await ensureUserAndTenantVersions(userId, tenantId || undefined));
  if ('redisUnavailable' in versions && versions.redisUnavailable) return;
  if (versions.userVer === null || (tenantId && versions.tenantVer === null)) {
    return;
  }

  const payload: CachedUserProfile = {
    data,
    expiresAt: Date.now() + ttlMs,
    userVer: versions.userVer,
    tenantVer: versions.tenantVer,
  };
  await setVersionedRedisEntry(
    authCacheKeys.profile(userId, tenantScope),
    payload as unknown as Record<string, unknown>,
    Math.max(1, Math.ceil(ttlMs / 1000)),
    versions.userVer,
    userId,
    tenantId ? versions.tenantVer : undefined,
    tenantId || undefined,
  );
}

export function buildSuperAdminProfile(user: any) {
  return {
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      phone: user.phone,
      avatar: user.avatar || null,
      status: user.status,
      mustResetPassword: Boolean(user.mustResetPassword),
      tenantId: null,
      companyName: 'ClixProCRM Platform',
      role: 'SUPER_ADMIN',
      isSuperAdmin: true,
      permissions: ['*'],
    },
  };
}

export function buildTenantUserProfile(user: any, membership: any) {
  const roleName = membership.role?.name || 'MEMBER';
  const permissions = (membership.role?.permissions || [])
    .filter((rp: any) => rp.hasAccess)
    .map((rp: any) => rp.module);

  return {
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      phone: user.phone,
      avatar: user.avatar || null,
      status: user.status,
      mustResetPassword: Boolean(user.mustResetPassword),
      tenantId: membership.tenantId,
      companyName: membership.tenant?.name || 'My Workspace',
      companyLogo: membership.tenant?.logo || null,
      brandPrimaryColor: membership.tenant?.brandPrimaryColor || null,
      role: roleName,
      isSuperAdmin: false,
      permissions,
    },
  };
}
