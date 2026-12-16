import { Injectable, Logger } from '@nestjs/common';
import { getErrorMessage } from '../../common/types/error.types';
import {
  AUTH_CACHE_LOCAL_MAX_ENTRIES,
  BoundedLruCache,
  authCacheKeys,
  bumpTenantAuthVersion,
  bumpUserAuthVersion,
  ensureUserAndTenantVersions,
  getAuthRedisClient,
  isLocalAuthCacheFallbackAllowed,
  parseVersionValue,
  safeParseCachedJson,
  setVersionedRedisEntry,
  warnMissingRedisInProduction,
  withRedisTimeout,
} from '../distributed-auth-cache.util';
import { DataScope } from './authorization-types';

interface CachedPermissions {
  permissions: Map<string, DataScope>;
  isOrgOwner: boolean;
  isSuperAdmin: boolean;
  expiresAt: number;
}

interface SerializedPermissionsEntry {
  entries: Array<[string, DataScope]>;
  isOrgOwner: boolean;
  isSuperAdmin: boolean;
  userVer: number;
  tenantVer: number;
  expiresAt: number;
}

interface CachedTeams {
  teamIds: string[];
  expiresAt: number;
}

interface SerializedTeamsEntry {
  teamIds: string[];
  userVer: number;
  tenantVer: number;
  expiresAt: number;
}

interface CachedHierarchy {
  subordinateIds: string[];
  expiresAt: number;
}

interface SerializedHierarchyEntry {
  subordinateIds: string[];
  userVer: number;
  tenantVer: number;
  expiresAt: number;
}

@Injectable()
export class AuthorizationCacheService {
  private readonly logger = new Logger(AuthorizationCacheService.name);
  private readonly DEFAULT_TTL_MS = 5 * 60 * 1000; // 5 minutes

  private readonly permissionCache = new BoundedLruCache<CachedPermissions>(
    AUTH_CACHE_LOCAL_MAX_ENTRIES,
  );
  private readonly teamCache = new BoundedLruCache<CachedTeams>(
    AUTH_CACHE_LOCAL_MAX_ENTRIES,
  );
  private readonly hierarchyCache = new BoundedLruCache<CachedHierarchy>(
    AUTH_CACHE_LOCAL_MAX_ENTRIES,
  );

  constructor() {
    // Periodic cache cleanup for local fallback
    setInterval(() => {
      this.permissionCache.sweepExpired();
      this.teamCache.sweepExpired();
      this.hierarchyCache.sweepExpired();
    }, 60000).unref?.();
  }

  private userKey(tenantId: string, userId: string): string {
    return `tenant:${tenantId}:user:${userId}`;
  }

  // --- Permissions Cache ---

  getPermissions(
    tenantId: string,
    userId: string,
  ): {
    permissions: Map<string, DataScope>;
    isOrgOwner: boolean;
    isSuperAdmin: boolean;
  } | null {
    const key = this.userKey(tenantId, userId);
    const cached = this.permissionCache.get(key);
    if (!cached || cached.expiresAt <= Date.now()) {
      return null;
    }
    return {
      permissions: cached.permissions,
      isOrgOwner: cached.isOrgOwner,
      isSuperAdmin: cached.isSuperAdmin,
    };
  }

  setPermissions(
    tenantId: string,
    userId: string,
    permissions: Map<string, DataScope>,
    isOrgOwner: boolean,
    isSuperAdmin: boolean,
    ttlMs: number = this.DEFAULT_TTL_MS,
  ): void {
    const key = this.userKey(tenantId, userId);
    this.permissionCache.set(
      key,
      {
        permissions,
        isOrgOwner,
        isSuperAdmin,
        expiresAt: Date.now() + ttlMs,
      },
      ttlMs,
    );
  }

  async getPermissionsAsync(
    tenantId: string,
    userId: string,
  ): Promise<{
    permissions: Map<string, DataScope>;
    isOrgOwner: boolean;
    isSuperAdmin: boolean;
  } | null> {
    const redis = getAuthRedisClient();
    if (!redis) {
      if (!isLocalAuthCacheFallbackAllowed()) {
        warnMissingRedisInProduction();
        return null;
      }
      return this.getPermissions(tenantId, userId);
    }
    try {
      const res = await withRedisTimeout(
        redis.mget<unknown[]>(
          authCacheKeys.userVersion(userId),
          authCacheKeys.tenantVersion(tenantId),
          authCacheKeys.permissions(tenantId, userId),
        ),
      );
      const userVer = parseVersionValue(res?.[0]);
      const tenantVer = parseVersionValue(res?.[1]);
      const rawEntry = res?.[2];
      const parsed = safeParseCachedJson<SerializedPermissionsEntry>(rawEntry);

      if (rawEntry !== null && rawEntry !== undefined && !parsed) {
        await withRedisTimeout(
          redis.del(authCacheKeys.permissions(tenantId, userId)),
        ).catch(() => {});
        return null;
      }

      if (
        userVer !== null &&
        tenantVer !== null &&
        parsed &&
        Array.isArray(parsed.entries) &&
        typeof parsed.expiresAt === 'number' &&
        parsed.expiresAt > Date.now() &&
        parsed.userVer === userVer &&
        parsed.tenantVer === tenantVer
      ) {
        return {
          permissions: new Map<string, DataScope>(parsed.entries),
          isOrgOwner: Boolean(parsed.isOrgOwner),
          isSuperAdmin: Boolean(parsed.isSuperAdmin),
        };
      }
      return null;
    } catch (err: unknown) {
      this.logger.warn(
        `Redis permissions cache read failed, falling back to DB: ${getErrorMessage(err)}`,
      );
      return null;
    }
  }

  async setPermissionsAsync(
    tenantId: string,
    userId: string,
    permissions: Map<string, DataScope>,
    isOrgOwner: boolean,
    isSuperAdmin: boolean,
    preFetchVersions?: { userVer: number | null; tenantVer: number | null },
    ttlMs: number = this.DEFAULT_TTL_MS,
  ): Promise<void> {
    const redis = getAuthRedisClient();
    if (!redis) {
      if (!isLocalAuthCacheFallbackAllowed()) {
        warnMissingRedisInProduction();
        return;
      }
      this.setPermissions(
        tenantId,
        userId,
        permissions,
        isOrgOwner,
        isSuperAdmin,
        ttlMs,
      );
      return;
    }
    const versions =
      preFetchVersions || (await ensureUserAndTenantVersions(userId, tenantId));
    if ('redisUnavailable' in versions && versions.redisUnavailable) return;
    if (versions.userVer === null || versions.tenantVer === null) return;

    const payload: SerializedPermissionsEntry = {
      entries: Array.from(permissions.entries()),
      isOrgOwner,
      isSuperAdmin,
      userVer: versions.userVer,
      tenantVer: versions.tenantVer,
      expiresAt: Date.now() + ttlMs,
    };
    await setVersionedRedisEntry(
      authCacheKeys.permissions(tenantId, userId),
      payload as unknown as Record<string, unknown>,
      Math.max(1, Math.ceil(ttlMs / 1000)),
      versions.userVer,
      userId,
      versions.tenantVer,
      tenantId,
    );
  }

  // --- Teams Cache ---

  getTeams(tenantId: string, userId: string): string[] | null {
    const key = this.userKey(tenantId, userId);
    const cached = this.teamCache.get(key);
    if (!cached || cached.expiresAt <= Date.now()) {
      return null;
    }
    return cached.teamIds;
  }

  setTeams(
    tenantId: string,
    userId: string,
    teamIds: string[],
    ttlMs: number = this.DEFAULT_TTL_MS,
  ): void {
    const key = this.userKey(tenantId, userId);
    this.teamCache.set(
      key,
      {
        teamIds,
        expiresAt: Date.now() + ttlMs,
      },
      ttlMs,
    );
  }

  async getTeamsAsync(
    tenantId: string,
    userId: string,
  ): Promise<string[] | null> {
    const redis = getAuthRedisClient();
    if (!redis) {
      if (!isLocalAuthCacheFallbackAllowed()) {
        warnMissingRedisInProduction();
        return null;
      }
      return this.getTeams(tenantId, userId);
    }
    try {
      const res = await withRedisTimeout(
        redis.mget<unknown[]>(
          authCacheKeys.userVersion(userId),
          authCacheKeys.tenantVersion(tenantId),
          authCacheKeys.teams(tenantId, userId),
        ),
      );
      const userVer = parseVersionValue(res?.[0]);
      const tenantVer = parseVersionValue(res?.[1]);
      const parsed = safeParseCachedJson<SerializedTeamsEntry>(res?.[2]);
      if (
        userVer !== null &&
        tenantVer !== null &&
        parsed &&
        Array.isArray(parsed.teamIds) &&
        typeof parsed.expiresAt === 'number' &&
        parsed.expiresAt > Date.now() &&
        parsed.userVer === userVer &&
        parsed.tenantVer === tenantVer
      ) {
        return parsed.teamIds;
      }
      return null;
    } catch {
      return null;
    }
  }

  async setTeamsAsync(
    tenantId: string,
    userId: string,
    teamIds: string[],
    preFetchVersions?: { userVer: number | null; tenantVer: number | null },
    ttlMs: number = this.DEFAULT_TTL_MS,
  ): Promise<void> {
    const redis = getAuthRedisClient();
    if (!redis) {
      if (!isLocalAuthCacheFallbackAllowed()) {
        warnMissingRedisInProduction();
        return;
      }
      this.setTeams(tenantId, userId, teamIds, ttlMs);
      return;
    }
    const versions =
      preFetchVersions || (await ensureUserAndTenantVersions(userId, tenantId));
    if ('redisUnavailable' in versions && versions.redisUnavailable) return;
    if (versions.userVer === null || versions.tenantVer === null) return;

    const payload: SerializedTeamsEntry = {
      teamIds,
      userVer: versions.userVer,
      tenantVer: versions.tenantVer,
      expiresAt: Date.now() + ttlMs,
    };
    await setVersionedRedisEntry(
      authCacheKeys.teams(tenantId, userId),
      payload as unknown as Record<string, unknown>,
      Math.max(1, Math.ceil(ttlMs / 1000)),
      versions.userVer,
      userId,
      versions.tenantVer,
      tenantId,
    );
  }

  // --- Hierarchy Cache ---

  getHierarchy(tenantId: string, userId: string): string[] | null {
    const key = this.userKey(tenantId, userId);
    const cached = this.hierarchyCache.get(key);
    if (!cached || cached.expiresAt <= Date.now()) {
      return null;
    }
    return cached.subordinateIds;
  }

  setHierarchy(
    tenantId: string,
    userId: string,
    subordinateIds: string[],
    ttlMs: number = this.DEFAULT_TTL_MS,
  ): void {
    const key = this.userKey(tenantId, userId);
    this.hierarchyCache.set(
      key,
      {
        subordinateIds,
        expiresAt: Date.now() + ttlMs,
      },
      ttlMs,
    );
  }

  async getHierarchyAsync(
    tenantId: string,
    userId: string,
  ): Promise<string[] | null> {
    const redis = getAuthRedisClient();
    if (!redis) {
      if (!isLocalAuthCacheFallbackAllowed()) {
        warnMissingRedisInProduction();
        return null;
      }
      return this.getHierarchy(tenantId, userId);
    }
    try {
      const res = await withRedisTimeout(
        redis.mget<unknown[]>(
          authCacheKeys.userVersion(userId),
          authCacheKeys.tenantVersion(tenantId),
          authCacheKeys.hierarchy(tenantId, userId),
        ),
      );
      const userVer = parseVersionValue(res?.[0]);
      const tenantVer = parseVersionValue(res?.[1]);
      const parsed = safeParseCachedJson<SerializedHierarchyEntry>(res?.[2]);
      if (
        userVer !== null &&
        tenantVer !== null &&
        parsed &&
        Array.isArray(parsed.subordinateIds) &&
        typeof parsed.expiresAt === 'number' &&
        parsed.expiresAt > Date.now() &&
        parsed.userVer === userVer &&
        parsed.tenantVer === tenantVer
      ) {
        return parsed.subordinateIds;
      }
      return null;
    } catch {
      return null;
    }
  }

  async setHierarchyAsync(
    tenantId: string,
    userId: string,
    subordinateIds: string[],
    preFetchVersions?: { userVer: number | null; tenantVer: number | null },
    ttlMs: number = this.DEFAULT_TTL_MS,
  ): Promise<void> {
    const redis = getAuthRedisClient();
    if (!redis) {
      if (!isLocalAuthCacheFallbackAllowed()) {
        warnMissingRedisInProduction();
        return;
      }
      this.setHierarchy(tenantId, userId, subordinateIds, ttlMs);
      return;
    }
    const versions =
      preFetchVersions || (await ensureUserAndTenantVersions(userId, tenantId));
    if ('redisUnavailable' in versions && versions.redisUnavailable) return;
    if (versions.userVer === null || versions.tenantVer === null) return;

    const payload: SerializedHierarchyEntry = {
      subordinateIds,
      userVer: versions.userVer,
      tenantVer: versions.tenantVer,
      expiresAt: Date.now() + ttlMs,
    };
    await setVersionedRedisEntry(
      authCacheKeys.hierarchy(tenantId, userId),
      payload as unknown as Record<string, unknown>,
      Math.max(1, Math.ceil(ttlMs / 1000)),
      versions.userVer,
      userId,
      versions.tenantVer,
      tenantId,
    );
  }

  // --- Invalidation ---

  invalidateUser(tenantId: string, userId: string): void {
    const key = this.userKey(tenantId, userId);
    this.permissionCache.delete(key);
    this.teamCache.delete(key);
    this.hierarchyCache.delete(key);
    void bumpUserAuthVersion(userId);
    this.logger.debug(
      `Invalidated auth cache for user ${userId} in tenant ${tenantId}`,
    );
  }

  async invalidateUserAsync(tenantId: string, userId: string): Promise<void> {
    const key = this.userKey(tenantId, userId);
    this.permissionCache.delete(key);
    this.teamCache.delete(key);
    this.hierarchyCache.delete(key);
    await bumpUserAuthVersion(userId);
    const redis = getAuthRedisClient();
    if (redis) {
      await withRedisTimeout(
        redis.del(
          authCacheKeys.permissions(tenantId, userId),
          authCacheKeys.teams(tenantId, userId),
          authCacheKeys.hierarchy(tenantId, userId),
        ),
      ).catch(() => {});
    }
  }

  invalidateTenant(tenantId: string): void {
    const prefix = `tenant:${tenantId}:`;
    this.permissionCache.deleteByPrefix(prefix);
    this.teamCache.deleteByPrefix(prefix);
    this.hierarchyCache.deleteByPrefix(prefix);
    void bumpTenantAuthVersion(tenantId);
    this.logger.debug(`Invalidated auth cache for tenant ${tenantId}`);
  }

  async invalidateTenantAsync(tenantId: string): Promise<void> {
    const prefix = `tenant:${tenantId}:`;
    this.permissionCache.deleteByPrefix(prefix);
    this.teamCache.deleteByPrefix(prefix);
    this.hierarchyCache.deleteByPrefix(prefix);
    await bumpTenantAuthVersion(tenantId);
  }

  invalidateAll(): void {
    this.permissionCache.clear();
    this.teamCache.clear();
    this.hierarchyCache.clear();
  }
}
