import { Logger } from '@nestjs/common';
import * as crypto from 'crypto';
import { getSharedRedisClient } from '../common/utils/rate-limit.util';
import { getSessionTimeoutConfig } from '../common/utils/session-config.util';

const logger = new Logger('DistributedAuthCache');

export const AUTH_CACHE_LOCAL_MAX_ENTRIES = 500;
export const AUTH_REDIS_TIMEOUT_MS = 800;
export const AUTH_VERSION_TTL_SECONDS = 86400; // 24 hours
export const AUTH_SESSION_REVOKED_TTL_SECONDS = 30 * 86400; // 30 days (matches max persistent session lifetime)

/**
 * Minimal Redis interface needed for distributed auth caching.
 * Compatible with @upstash/redis and isolated mock Redis clients.
 */
export interface AuthRedisClient {
  get<T = unknown>(key: string): Promise<T | null>;
  mget<T = unknown[]>(...keys: string[]): Promise<T>;
  set(
    key: string,
    value: unknown,
    opts?: { ex?: number; px?: number; nx?: boolean },
  ): Promise<unknown>;
  del(...keys: string[]): Promise<number>;
  incr(key: string): Promise<number>;
  expire?(key: string, seconds: number): Promise<unknown>;
}

let testRedisClientOverride: AuthRedisClient | null | undefined = undefined;
let loggedMissingRedisInProd = false;

/**
 * Override Redis client for isolated multi-instance / failure unit tests.
 * Pass `undefined` to restore default `getSharedRedisClient()` behavior.
 */
export function setAuthRedisClientForTest(
  client: AuthRedisClient | null | undefined,
): void {
  testRedisClientOverride = client;
}

export function resetMissingRedisWarningForTest(): void {
  loggedMissingRedisInProd = false;
}

export function getAuthRedisClient(): AuthRedisClient | null {
  if (testRedisClientOverride !== undefined) {
    return testRedisClientOverride;
  }
  return getSharedRedisClient() as unknown as AuthRedisClient | null;
}

/**
 * Process-local authorization caching is ONLY safe in local development or isolated unit tests.
 * In production, silently downgrading to process-local caching risks stale authorization across instances.
 */
export function isLocalAuthCacheFallbackAllowed(): boolean {
  return process.env.NODE_ENV !== 'production';
}

export function warnMissingRedisInProduction(): void {
  if (process.env.NODE_ENV === 'production' && !loggedMissingRedisInProd) {
    loggedMissingRedisInProd = true;
    logger.error(
      '[AUTH_CACHE_CONFIG_ERROR] Redis is not configured in production; process-local auth caching is disabled and requests will verify against authoritative state.',
    );
  }
}

export function getErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

export function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

/**
 * Deterministically hash an access token with SHA-256 so plaintext tokens
 * are never stored in cache keys or logs.
 */
export function hashAuthToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/**
 * Bounded LRU + TTL Map for Redis-less fallback (non-production) and in-process memoization.
 * Prevents unbounded memory growth.
 */
export class BoundedLruCache<V> {
  private readonly map = new Map<string, { value: V; expiresAt: number }>();

  constructor(
    private readonly maxEntries: number = AUTH_CACHE_LOCAL_MAX_ENTRIES,
  ) {}

  get(key: string): V | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.map.delete(key);
      return undefined;
    }
    // Refresh LRU order
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  set(key: string, value: V, ttlMs: number): void {
    const now = Date.now();
    if (this.map.size >= this.maxEntries) {
      for (const [k, v] of this.map.entries()) {
        if (v.expiresAt <= now) {
          this.map.delete(k);
        }
      }
      if (this.map.size >= this.maxEntries) {
        const first = this.map.keys().next();
        if (!first.done) {
          this.map.delete(first.value);
        }
      }
    }
    this.map.delete(key);
    this.map.set(key, { value, expiresAt: now + ttlMs });
  }

  delete(key: string): boolean {
    return this.map.delete(key);
  }

  deleteByPrefix(prefix: string): void {
    for (const k of this.map.keys()) {
      if (k.startsWith(prefix)) {
        this.map.delete(k);
      }
    }
  }

  deleteWhere(predicate: (value: V, key: string) => boolean): void {
    for (const [k, entry] of this.map.entries()) {
      if (predicate(entry.value, k)) {
        this.map.delete(k);
      }
    }
  }

  sweepExpired(): void {
    const now = Date.now();
    for (const [k, v] of this.map.entries()) {
      if (v.expiresAt <= now) {
        this.map.delete(k);
      }
    }
  }

  clear(): void {
    this.map.clear();
  }

  get size(): number {
    return this.map.size;
  }
}

/**
 * Execute a Redis operation with a strict timeout so hanging connections
 * never stall request threads.
 */
export async function withRedisTimeout<T>(
  op: Promise<T>,
  timeoutMs: number = AUTH_REDIS_TIMEOUT_MS,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      op,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Redis operation timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Coalesce concurrent cache misses for the same key on a single instance
 * to prevent cache stampedes against the database or Supabase Auth.
 * Guarantees rejected promises are removed immediately and never retained.
 */
const inFlightRequests = new Map<string, Promise<unknown>>();

export async function coalesceInFlight<T>(
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const existing = inFlightRequests.get(key);
  if (existing) {
    return existing as Promise<T>;
  }
  const promise = Promise.resolve()
    .then(fn)
    .finally(() => {
      if (inFlightRequests.get(key) === promise) {
        inFlightRequests.delete(key);
      }
    });
  inFlightRequests.set(key, promise);
  return promise;
}

export function getInFlightCountForTest(): number {
  return inFlightRequests.size;
}

// --- Deterministic Cache Key Builders (Environment-Namespaced) ---

export function getAuthCacheNamespace(): string {
  const raw =
    process.env.AUTH_CACHE_NAMESPACE ||
    process.env.RAILWAY_ENVIRONMENT ||
    process.env.VERCEL_ENV ||
    process.env.NODE_ENV ||
    'default';
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function keyPrefix(): string {
  return `auth:${getAuthCacheNamespace()}:v2`;
}

export const authCacheKeys = {
  token: (tokenHash: string) => `${keyPrefix()}:token:${tokenHash}`,
  sessionRevoked: (sessionId: string) =>
    `${keyPrefix()}:sess:revoked:${sessionId}`,
  userVersion: (userId: string) => `${keyPrefix()}:ver:user:${userId}`,
  tenantVersion: (tenantId: string) => `${keyPrefix()}:ver:tenant:${tenantId}`,
  platformState: () => `${keyPrefix()}:platform:state`,
  membership: (userId: string, tenantScope: string) =>
    `${keyPrefix()}:membership:${userId}:${tenantScope}`,
  permissions: (tenantId: string, userId: string) =>
    `${keyPrefix()}:perms:${tenantId}:${userId}`,
  teams: (tenantId: string, userId: string) =>
    `${keyPrefix()}:teams:${tenantId}:${userId}`,
  hierarchy: (tenantId: string, userId: string) =>
    `${keyPrefix()}:hier:${tenantId}:${userId}`,
  profile: (userId: string, tenantScope: string) =>
    `${keyPrefix()}:me:${userId}:${tenantScope}`,
};

/**
 * Parse a Redis version counter strictly.
 * Missing, null, non-numeric, or <= 0 values return `null` so a missing
 * version counter is NEVER treated as proof that a cache entry is valid.
 */
export function parseVersionValue(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 1) {
    return Math.floor(raw);
  }
  if (typeof raw === 'string' && /^[1-9]\d*$/.test(raw)) {
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
  }
  return null;
}

/**
 * Generate a monotonically increasing, high-entropy positive integer version
 * to prevent ABA-style version reuse after Redis eviction or restart.
 */
export function generateInitialAuthVersion(): number {
  return Date.now() * 1000 + Math.floor(Math.random() * 1000);
}

async function retryRedisWrite<T>(
  fn: () => Promise<T>,
  label: string,
): Promise<T | null> {
  try {
    return await withRedisTimeout(fn());
  } catch (firstErr: unknown) {
    try {
      await new Promise((r) => setTimeout(r, 30));
      return await withRedisTimeout(fn());
    } catch (secondErr: unknown) {
      logger.error(
        `[CACHE_INVALIDATION_FAILURE] ${label} failed after retry: ${getErrorMessage(secondErr) || getErrorMessage(firstErr)}`,
      );
      return null;
    }
  }
}

export async function bumpUserAuthVersion(
  userId: string,
): Promise<number | null> {
  const redis = getAuthRedisClient();
  if (!redis) return null;
  const key = authCacheKeys.userVersion(userId);
  const next = await retryRedisWrite(async () => {
    let val = await redis.incr(key);
    if (val <= 1) {
      // Key was missing/evicted; replace 1 with a fresh timestamp-derived version to prevent ABA reuse
      val = generateInitialAuthVersion();
      await redis.set(key, val, { ex: AUTH_VERSION_TTL_SECONDS });
    } else if (typeof redis.expire === 'function') {
      await redis.expire(key, AUTH_VERSION_TTL_SECONDS).catch(() => {});
    }
    return val;
  }, `bumpUserAuthVersion(${userId})`);
  return next;
}

export async function bumpTenantAuthVersion(
  tenantId: string,
): Promise<number | null> {
  const redis = getAuthRedisClient();
  if (!redis) return null;
  const key = authCacheKeys.tenantVersion(tenantId);
  const next = await retryRedisWrite(async () => {
    let val = await redis.incr(key);
    if (val <= 1) {
      val = generateInitialAuthVersion();
      await redis.set(key, val, { ex: AUTH_VERSION_TTL_SECONDS });
    } else if (typeof redis.expire === 'function') {
      await redis.expire(key, AUTH_VERSION_TTL_SECONDS).catch(() => {});
    }
    return val;
  }, `bumpTenantAuthVersion(${tenantId})`);
  return next;
}

export async function markSessionRevokedDistributed(
  sessionId: string,
  ttlSeconds?: number,
): Promise<boolean> {
  const redis = getAuthRedisClient();
  if (!redis) return false;
  const effectiveTtl =
    ttlSeconds ??
    Math.max(
      AUTH_SESSION_REVOKED_TTL_SECONDS,
      Math.ceil(getSessionTimeoutConfig().persistentTimeoutMs / 1000),
    );
  const key = authCacheKeys.sessionRevoked(sessionId);
  const res = await retryRedisWrite(
    () => redis.set(key, '1', { ex: effectiveTtl }),
    `markSessionRevoked(${sessionId})`,
  );
  return res !== null;
}

export async function isSessionRevokedDistributed(
  sessionId: string,
): Promise<{ revoked: boolean; redisUnavailable: boolean }> {
  const redis = getAuthRedisClient();
  if (!redis) return { revoked: false, redisUnavailable: false };
  try {
    const val = await withRedisTimeout(
      redis.get(authCacheKeys.sessionRevoked(sessionId)),
    );
    return {
      revoked: val === '1' || val === 1 || val === true,
      redisUnavailable: false,
    };
  } catch (err: unknown) {
    logger.warn(
      `Redis revocation check failed for session ${sessionId}: ${getErrorMessage(err)}`,
    );
    return { revoked: false, redisUnavailable: true };
  }
}

export async function invalidatePlatformStateDistributed(): Promise<boolean> {
  const redis = getAuthRedisClient();
  if (!redis) return false;
  const res = await retryRedisWrite(
    () => redis.del(authCacheKeys.platformState()),
    'invalidatePlatformState',
  );
  return res !== null;
}

export interface VersionFetchResult {
  userVer: number | null;
  tenantVer: number | null;
  redisUnavailable: boolean;
}

export async function getUserAndTenantVersions(
  userId: string,
  tenantId?: string,
): Promise<VersionFetchResult> {
  const redis = getAuthRedisClient();
  if (!redis) {
    return { userVer: null, tenantVer: null, redisUnavailable: false };
  }
  try {
    const keys = [authCacheKeys.userVersion(userId)];
    if (tenantId) {
      keys.push(authCacheKeys.tenantVersion(tenantId));
    }
    const res = await withRedisTimeout(redis.mget<unknown[]>(...keys));
    return {
      userVer: parseVersionValue(res?.[0]),
      tenantVer: tenantId ? parseVersionValue(res?.[1]) : null,
      redisUnavailable: false,
    };
  } catch (err: unknown) {
    logger.warn(
      `Redis version fetch failed for user=${userId}: ${getErrorMessage(err)}`,
    );
    return { userVer: null, tenantVer: null, redisUnavailable: true };
  }
}

/**
 * Fetch current user/tenant versions, initializing any missing version keys
 * atomically with SET NX so newly populated cache entries always bind to an
 * explicit non-zero version counter.
 */
export async function ensureUserAndTenantVersions(
  userId: string,
  tenantId?: string,
): Promise<VersionFetchResult> {
  const redis = getAuthRedisClient();
  if (!redis) {
    return { userVer: null, tenantVer: null, redisUnavailable: false };
  }
  try {
    const current = await getUserAndTenantVersions(userId, tenantId);
    if (current.redisUnavailable) return current;

    let didInit = false;
    if (current.userVer === null) {
      await withRedisTimeout(
        redis.set(
          authCacheKeys.userVersion(userId),
          generateInitialAuthVersion(),
          { ex: AUTH_VERSION_TTL_SECONDS, nx: true },
        ),
      );
      didInit = true;
    }
    if (tenantId && current.tenantVer === null) {
      await withRedisTimeout(
        redis.set(
          authCacheKeys.tenantVersion(tenantId),
          generateInitialAuthVersion(),
          { ex: AUTH_VERSION_TTL_SECONDS, nx: true },
        ),
      );
      didInit = true;
    }

    if (!didInit) {
      return current;
    }
    return await getUserAndTenantVersions(userId, tenantId);
  } catch (err: unknown) {
    logger.warn(
      `Redis version initialization failed for user=${userId}: ${getErrorMessage(err)}`,
    );
    return { userVer: null, tenantVer: null, redisUnavailable: true };
  }
}

export function safeParseCachedJson<T>(
  raw: unknown,
  validator?: (
    obj: Record<string, unknown>,
  ) => obj is T & Record<string, unknown>,
): T | null {
  if (raw === null || raw === undefined) return null;
  let candidate: unknown = raw;
  if (typeof raw === 'string') {
    try {
      candidate = JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  }
  if (!isPlainRecord(candidate)) {
    return null;
  }
  if (validator && !validator(candidate)) {
    return null;
  }
  return candidate as T;
}

/**
 * Write a versioned cache entry only if the current Redis user/tenant versions
 * exist (>= 1) and still match the versions captured before the authoritative DB query.
 * Also guards against delayed Redis writes completing after a timeout by deleting
 * the key if the write times out.
 */
export async function setVersionedRedisEntry(
  key: string,
  payload: Record<string, unknown>,
  ttlSeconds: number,
  expectedUserVer: number | null,
  userId: string,
  expectedTenantVer?: number | null,
  tenantId?: string,
): Promise<boolean> {
  const redis = getAuthRedisClient();
  if (!redis) return false;
  if (expectedUserVer === null || expectedUserVer < 1) {
    return false;
  }
  if (
    tenantId &&
    (expectedTenantVer === null ||
      expectedTenantVer === undefined ||
      expectedTenantVer < 1)
  ) {
    return false;
  }

  let timedOut = false;
  try {
    const current = await getUserAndTenantVersions(userId, tenantId);
    if (current.redisUnavailable) return false;
    if (current.userVer === null || current.userVer !== expectedUserVer) {
      return false;
    }
    if (
      tenantId &&
      (current.tenantVer === null || current.tenantVer !== expectedTenantVer)
    ) {
      return false;
    }

    const writePromise = redis.set(key, payload, { ex: ttlSeconds });
    // If the write times out and later resolves in the background, delete the potentially stale key
    void writePromise
      .then(() => {
        if (timedOut) {
          void redis.del(key).catch(() => {});
        }
      })
      .catch(() => {});

    await withRedisTimeout(writePromise);
    return true;
  } catch (err: unknown) {
    const msg = getErrorMessage(err);
    if (msg.includes('timed out')) {
      timedOut = true;
    }
    logger.warn(`Redis cache write failed for key ${key}: ${msg}`);
    return false;
  }
}
