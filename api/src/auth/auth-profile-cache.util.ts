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

export interface OwnCompanyWorkspaceInfo {
  tenantId: string;
  companyName: string;
  companyLogo?: string | null;
  brandPrimaryColor?: string | null;
  status: string;
  role: string;
  isOrgOwner: boolean;
  permissions: string[];
}

export interface AuthProfileUser {
  id: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  avatar: string | null;
  status: string;
  mustResetPassword: boolean;
  tenantId: string | null;
  companyName: string;
  companyLogo?: string | null;
  brandPrimaryColor?: string | null;
  role: string;
  isSuperAdmin: boolean;
  permissions: string[];
  ownCompanyWorkspace?: OwnCompanyWorkspaceInfo | null;
}

export interface UserProfileResponse {
  user: AuthProfileUser;
}

export interface ProfileUserInput {
  id: string;
  name?: string | null;
  email?: string | null;
  phone?: string | null;
  avatar?: string | null;
  status?: string | null;
  mustResetPassword?: boolean | null;
}

export interface ProfileMembershipInput {
  tenantId: string;
  isOrgOwner?: boolean;
  role?: {
    name?: string | null;
    permissions?: Array<{
      hasAccess: boolean;
      module: string;
    }>;
  } | null;
  tenant?: {
    name?: string | null;
    logo?: string | null;
    brandPrimaryColor?: string | null;
    status?: string | null;
  } | null;
}

export interface CachedUserProfile {
  data: UserProfileResponse;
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

export async function invalidateGetMeCacheAsync(
  userId?: string,
): Promise<void> {
  if (userId) {
    meProfileCache.deleteByPrefix(`${userId}:`);
    await bumpUserAuthVersion(userId);
  } else {
    meProfileCache.clear();
  }
}

function isStaleSuperAdminProfile(data: UserProfileResponse): boolean {
  return (
    data?.user?.isSuperAdmin === true &&
    data.user.ownCompanyWorkspace === undefined
  );
}

export function getCachedUserProfile(
  cacheKey: string,
): UserProfileResponse | null {
  const now = Date.now();
  const cached = meProfileCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    if (isStaleSuperAdminProfile(cached.data)) {
      meProfileCache.delete(cacheKey);
      return null;
    }
    return cached.data;
  }
  return null;
}

export function setCachedUserProfile(
  cacheKey: string,
  data: UserProfileResponse,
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
): Promise<UserProfileResponse | null> {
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
      !isStaleSuperAdminProfile(parsed.data) &&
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
  data: UserProfileResponse,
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

export function buildSuperAdminProfile(
  user: ProfileUserInput,
  ownMembership?: ProfileMembershipInput | null,
): UserProfileResponse {
  const ownCompanyWorkspace: OwnCompanyWorkspaceInfo | null = ownMembership
    ? {
        tenantId: ownMembership.tenantId,
        companyName: ownMembership.tenant?.name || 'My Company',
        companyLogo: ownMembership.tenant?.logo || null,
        brandPrimaryColor: ownMembership.tenant?.brandPrimaryColor || null,
        status: ownMembership.tenant?.status || 'ACTIVE',
        role: ownMembership.role?.name || 'ADMIN',
        isOrgOwner: !!ownMembership.isOrgOwner,
        permissions: (ownMembership.role?.permissions || [])
          .filter((rp) => rp.hasAccess)
          .map((rp) => rp.module),
      }
    : null;

  return {
    user: {
      id: user.id,
      name: user.name ?? null,
      email: user.email ?? null,
      phone: user.phone ?? null,
      avatar: user.avatar || null,
      status: user.status ?? 'ACTIVE',
      mustResetPassword: Boolean(user.mustResetPassword),
      tenantId: null,
      companyName: 'ClixProCRM Platform',
      role: 'SUPER_ADMIN',
      isSuperAdmin: true,
      permissions: ['*'],
      ownCompanyWorkspace,
    },
  };
}

export function buildTenantUserProfile(
  user: ProfileUserInput,
  membership: ProfileMembershipInput,
): UserProfileResponse {
  const roleName = membership.role?.name || 'MEMBER';
  const permissions = (membership.role?.permissions || [])
    .filter((rp) => rp.hasAccess)
    .map((rp) => rp.module);

  return {
    user: {
      id: user.id,
      name: user.name ?? null,
      email: user.email ?? null,
      phone: user.phone ?? null,
      avatar: user.avatar || null,
      status: user.status ?? 'ACTIVE',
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
