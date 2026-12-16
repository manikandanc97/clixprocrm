import { createClient, SupabaseClient, User } from '@supabase/supabase-js';
import * as crypto from 'crypto';
import * as dns from 'dns';
import {
  AUTH_CACHE_LOCAL_MAX_ENTRIES,
  AUTH_SESSION_REVOKED_TTL_SECONDS,
  BoundedLruCache,
  bumpUserAuthVersion,
  invalidatePlatformStateDistributed,
  markSessionRevokedDistributed,
} from './distributed-auth-cache.util';

try {
  dns.setDefaultResultOrder('ipv4first');
} catch {
  // Ignore DNS order setup errors in restricted environments
}

export interface DbAuthUserSnapshot {
  id: string;
  name?: string | null;
  email?: string | null;
  phone?: string | null;
  avatar?: string | null;
  status?: string | null;
  securityStatus?: string | null;
  mustResetPassword?: boolean | null;
  isSuperAdmin?: boolean | null;
}

export type AuthenticatedUser = User & {
  sub?: string;
  aal?: string;
  amr?: Array<string | { method?: string }>;
  exp?: number;
  sessionId?: string;
  status?: string;
  securityStatus?: string;
  isSuperAdmin?: boolean;
  mustResetPassword?: boolean;
  name?: string;
  phone?: string;
  avatar?: string;
  dbUser?: DbAuthUserSnapshot;
};

export interface CachedTokenUser {
  user: AuthenticatedUser;
  sessionId: string;
  rememberMe?: boolean;
  createdAt: number;
  lastActiveAt: number;
  expiresAt: number;
  tokenExpMs?: number;
  userVer?: number;
}

export interface PlatformStateSnapshot {
  emergencyMode?: boolean;
  maintenanceMode?: boolean;
}

export const tokenUserCache = new BoundedLruCache<CachedTokenUser>(
  AUTH_CACHE_LOCAL_MAX_ENTRIES,
);
export const revokedSessionsCache = new BoundedLruCache<true>(
  AUTH_CACHE_LOCAL_MAX_ENTRIES,
);

let cachedPlatformSecurityState: { state: PlatformStateSnapshot | null; expiresAt: number } | null =
  null;
let cachedPlatformConfig: { config: PlatformStateSnapshot | null; expiresAt: number } | null =
  null;
export type SupabaseClientLike = SupabaseClient | { auth: Record<string, unknown> };
let cachedSupabaseClient: SupabaseClientLike | null = null;

setInterval(() => {
  tokenUserCache.sweepExpired();
  revokedSessionsCache.sweepExpired();
}, 60000).unref?.();

export function setLocalPlatformStateCache(
  state: PlatformStateSnapshot | null,
  config: PlatformStateSnapshot | null,
  expiresAt: number,
): void {
  cachedPlatformSecurityState = { state, expiresAt };
  cachedPlatformConfig = { config, expiresAt };
}

export function getLocalPlatformStateCache(): {
  state: typeof cachedPlatformSecurityState;
  config: typeof cachedPlatformConfig;
} {
  return {
    state: cachedPlatformSecurityState,
    config: cachedPlatformConfig,
  };
}

export function invalidatePlatformConfigCache(): void {
  cachedPlatformSecurityState = null;
  cachedPlatformConfig = null;
  void invalidatePlatformStateDistributed();
}

export async function invalidatePlatformConfigCacheAsync(): Promise<void> {
  cachedPlatformSecurityState = null;
  cachedPlatformConfig = null;
  await invalidatePlatformStateDistributed();
}

export function setSupabaseClient(client: SupabaseClientLike | null): void {
  cachedSupabaseClient = client;
}

export function getSupabaseClient(): SupabaseClientLike {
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
        fetch(url, { ...options, keepalive: true } as RequestInit),
    },
  });
  return cachedSupabaseClient;
}

export function invalidateTokenUserCache(userId?: string): void {
  if (userId) {
    tokenUserCache.deleteWhere(
      (cached) => cached.user?.id === userId || cached.user?.sub === userId,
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
      (cached) => cached.user?.id === userId || cached.user?.sub === userId,
    );
    await bumpUserAuthVersion(userId);
  } else {
    tokenUserCache.clear();
  }
}

export function invalidateSessionCache(
  sessionId?: string,
  userId?: string,
): void {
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

export function markLocalSessionRevoked(
  sessionId: string,
  tokenHash?: string,
): void {
  revokedSessionsCache.set(
    sessionId,
    true,
    AUTH_SESSION_REVOKED_TTL_SECONDS * 1000,
  );
  if (tokenHash) {
    tokenUserCache.delete(tokenHash);
  }
}

export function deriveSessionId(
  token: string,
  claimsOrUser?: Record<string, unknown>,
): string {
  if (typeof claimsOrUser?.session_id === 'string' && claimsOrUser.session_id) {
    return claimsOrUser.session_id;
  }
  try {
    const parts = token.split('.');
    if (parts.length >= 2) {
      const payload = JSON.parse(
        Buffer.from(parts[1], 'base64').toString('utf-8'),
      ) as Record<string, unknown>;
      if (typeof payload.session_id === 'string' && payload.session_id) {
        return payload.session_id;
      }
    }
  } catch {
    // Fall back to token hash
  }

  const userId =
    (typeof claimsOrUser?.id === 'string' && claimsOrUser.id) ||
    (typeof claimsOrUser?.sub === 'string' && claimsOrUser.sub) ||
    'anonymous';
  const tokenSig = token.split('.')[2] || token;
  return crypto
    .createHash('sha256')
    .update(`${userId}:${tokenSig}`)
    .digest('hex');
}

/**
 * Decode unverified JWT hint solely to construct deterministic Redis lookup keys.
 * Never trust unverified claims for authentication; cached entries were previously verified.
 */
export function extractJwtLookupHints(token: string): {
  hintUserId?: string;
  hintSessionId?: string;
} {
  try {
    const parts = token.split('.');
    if (parts.length < 2) return {};
    const payload = JSON.parse(
      Buffer.from(parts[1], 'base64').toString('utf-8'),
    ) as Record<string, unknown>;
    return {
      hintUserId:
        typeof payload?.sub === 'string' && payload.sub
          ? payload.sub
          : undefined,
      hintSessionId:
        typeof payload?.session_id === 'string' && payload.session_id
          ? payload.session_id
          : undefined,
    };
  } catch {
    return {};
  }
}
