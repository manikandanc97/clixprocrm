import { UnauthorizedException } from '@nestjs/common';
import { SupabaseClient } from '@supabase/supabase-js';
import {
  JwtVerificationError,
  validateVerifiedJwtClaims,
  verifySupabaseJwtOffline,
} from './jwt-verifier.util';
import {
  AuthenticatedUser,
  SupabaseClientLike,
  deriveSessionId,
  tokenUserCache,
} from './supabase-guard-cache.util';

export interface GuardHttpRequest {
  headers: Record<string, string | string[] | undefined>;
  originalUrl?: string;
  url?: string;
  tenantId?: string;
  user?: AuthenticatedUser;
  sessionId?: string;
  _verifiedDbUser?: import('./supabase-guard-cache.util').DbAuthUserSnapshot;
}

export function extractBearerOrCookieToken(request: GuardHttpRequest): string {
  const authHeader = request.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    return authHeader.substring(7);
  }

  const rawCookie = request.headers.cookie;
  if (typeof rawCookie !== 'string') {
    return '';
  }

  const match = rawCookie.match(/(?:^|;)\s*sb-[a-z0-9]+-auth-token=([^;]+)/);
  if (!match) {
    return '';
  }

  try {
    const parsed = JSON.parse(decodeURIComponent(match[1])) as
      string[] | { access_token?: string };
    const first = Array.isArray(parsed) ? parsed[0] : parsed.access_token;
    return typeof first === 'string' ? first : '';
  } catch {
    return decodeURIComponent(match[1]);
  }
}

function isSupabaseOutageError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return true;
  const errObj = err as { status?: number; message?: string };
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
}

function buildUserFromClaims(
  verifiedClaims: Record<string, unknown>,
  sessionId: string,
  defaultRoleAud = false,
): AuthenticatedUser {
  const sub = typeof verifiedClaims.sub === 'string' ? verifiedClaims.sub : '';
  return {
    id: sub,
    sub,
    email:
      typeof verifiedClaims.email === 'string'
        ? verifiedClaims.email
        : undefined,
    phone:
      typeof verifiedClaims.phone === 'string'
        ? verifiedClaims.phone
        : undefined,
    created_at:
      typeof verifiedClaims.created_at === 'string'
        ? verifiedClaims.created_at
        : '',
    user_metadata:
      verifiedClaims.user_metadata &&
      typeof verifiedClaims.user_metadata === 'object' &&
      !Array.isArray(verifiedClaims.user_metadata)
        ? verifiedClaims.user_metadata
        : {},
    app_metadata:
      verifiedClaims.app_metadata &&
      typeof verifiedClaims.app_metadata === 'object' &&
      !Array.isArray(verifiedClaims.app_metadata)
        ? verifiedClaims.app_metadata
        : {},
    role:
      typeof verifiedClaims.role === 'string'
        ? verifiedClaims.role
        : defaultRoleAud
          ? 'authenticated'
          : undefined,
    aud:
      typeof verifiedClaims.aud === 'string'
        ? verifiedClaims.aud
        : defaultRoleAud
          ? 'authenticated'
          : '',
    aal: typeof verifiedClaims.aal === 'string' ? verifiedClaims.aal : 'aal1',
    amr: Array.isArray(verifiedClaims.amr)
      ? verifiedClaims.amr.filter(
          (item): item is string | { method?: string } =>
            typeof item === 'string' ||
            (typeof item === 'object' && item !== null),
        )
      : [],
    exp:
      typeof verifiedClaims.exp === 'number' ? verifiedClaims.exp : undefined,
    sessionId,
  };
}

export async function verifyTokenWithSupabaseOrOffline(
  supabase: SupabaseClientLike,
  token: string,
  tokenHash: string,
): Promise<{ user: AuthenticatedUser; sessionId: string }> {
  let user: AuthenticatedUser | null = null;
  let sessionId = '';

  const authClient = supabase.auth as SupabaseClient['auth'] & {
    getClaims?: (jwt: string) => Promise<{
      data?: { claims?: Record<string, unknown> };
      error?: unknown;
    }>;
  };

  if (typeof authClient.getClaims === 'function') {
    try {
      const { data, error } = await authClient.getClaims(token);
      if (!error && data?.claims) {
        const verifiedClaims = validateVerifiedJwtClaims(data.claims, {
          requireExp: process.env.NODE_ENV === 'production',
        });
        sessionId = deriveSessionId(token, verifiedClaims);
        user = buildUserFromClaims(verifiedClaims, sessionId);
      }
    } catch (claimsErr: unknown) {
      if (claimsErr instanceof JwtVerificationError) {
        tokenUserCache.delete(tokenHash);
        throw new UnauthorizedException(claimsErr.message);
      }
      // Fall through to getUser on Supabase client/network errors
    }
  }

  if (!user) {
    try {
      const { data, error } = await (supabase as SupabaseClient).auth.getUser(
        token,
      );
      if (!error && data?.user) {
        user = { ...(data.user as AuthenticatedUser) };
        sessionId = deriveSessionId(
          token,
          data.user as unknown as Record<string, unknown>,
        );
        try {
          const offlineClaims = await verifySupabaseJwtOffline(token);
          if (offlineClaims.aal) user.aal = offlineClaims.aal;
          if (Array.isArray(offlineClaims.amr)) {
            user.amr = offlineClaims.amr as Array<string | { method?: string }>;
          }
          if (offlineClaims.session_id) sessionId = offlineClaims.session_id;
          if (typeof offlineClaims.exp === 'number')
            user.exp = offlineClaims.exp;
        } catch {
          // Never decode unverified JWT payloads; keep defaults from Supabase getUser
        }
      } else if (error) {
        throw error;
      }
    } catch (netErr: unknown) {
      if (!isSupabaseOutageError(netErr)) {
        tokenUserCache.delete(tokenHash);
        throw new UnauthorizedException(
          'Invalid or expired authentication token',
        );
      }

      // During a Supabase Auth network/5xx outage, ONLY accept tokens that pass
      // full cryptographic signature + claims verification against trusted keys.
      try {
        const verifiedClaims = await verifySupabaseJwtOffline(token);
        sessionId = deriveSessionId(token, verifiedClaims);
        user = buildUserFromClaims(verifiedClaims, sessionId, true);
      } catch {
        tokenUserCache.delete(tokenHash);
        throw new UnauthorizedException(
          'Invalid, expired, or unverifiable authentication token',
        );
      }
    }

    if (!user) {
      throw new UnauthorizedException(
        'Invalid or expired authentication token',
      );
    }

    if (!user.id) user.id = user.sub || '';
    if (!user.sub) user.sub = user.id;
    user.aal = user.aal || 'aal1';
    user.amr = Array.isArray(user.amr) ? user.amr : [];
    user.sessionId = sessionId;
  }

  if (!user.aal) {
    user.aal = 'aal1';
  }
  user.sessionId = sessionId;

  return { user, sessionId };
}

export function enforceGoogleOnlyPolicy(
  user: AuthenticatedUser,
  tokenHash: string,
): void {
  if (
    process.env.ENFORCE_GOOGLE_ONLY_AUTH === 'false' ||
    process.env.NODE_ENV === 'test'
  ) {
    return;
  }

  const amrMethods = Array.isArray(user.amr)
    ? user.amr.map((entry) =>
        typeof entry === 'string' ? entry : entry?.method,
      )
    : [];
  const hasPasswordAmr = amrMethods.includes('password');
  const hasOAuthAmr = amrMethods.includes('oauth');
  const primaryProvider = String(
    user.app_metadata?.provider || '',
  ).toLowerCase();
  const providers = Array.isArray(user.app_metadata?.providers)
    ? user.app_metadata.providers.map((p: unknown) => String(p).toLowerCase())
    : [];
  const isGoogleProvider =
    primaryProvider === 'google' ||
    (providers.includes('google') && !hasPasswordAmr);

  if (
    (hasPasswordAmr && !hasOAuthAmr) ||
    (primaryProvider && !isGoogleProvider)
  ) {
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
