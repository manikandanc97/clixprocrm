import * as crypto from 'crypto';

export const ALLOWED_JWT_ALGORITHMS = new Set([
  'ES256',
  'RS256',
  'EdDSA',
  'HS256',
]);

export interface TrustedJwk {
  kty: string;
  kid?: string;
  alg?: string;
  use?: string;
  crv?: string;
  x?: string;
  y?: string;
  n?: string;
  e?: string;
}

export interface TrustedJwks {
  keys: TrustedJwk[];
}

export interface JwtHeader {
  alg?: unknown;
  kid?: unknown;
  typ?: unknown;
  jku?: unknown;
  x5u?: unknown;
  jwk?: unknown;
  x5c?: unknown;
}

export interface VerifiedJwtClaims {
  sub: string;
  exp?: number;
  nbf?: number;
  iat?: number;
  iss?: string;
  aud?: string | string[];
  email?: string;
  role?: string;
  aal?: string;
  amr?: unknown[];
  session_id?: string;
  app_metadata?: Record<string, unknown>;
  user_metadata?: Record<string, unknown>;
  [key: string]: unknown;
}

export class JwtVerificationError extends Error {
  constructor(
    public readonly code:
      | 'MALFORMED'
      | 'UNSUPPORTED_ALG'
      | 'UNTRUSTED_HEADER'
      | 'INVALID_SIGNATURE'
      | 'UNKNOWN_KEY'
      | 'EXPIRED'
      | 'NOT_YET_VALID'
      | 'INVALID_CLAIMS'
      | 'UNAVAILABLE',
    message: string,
  ) {
    super(message);
    this.name = 'JwtVerificationError';
  }
}

const JWKS_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const JWKS_MIN_REFRESH_INTERVAL_MS = 10 * 1000; // 10 seconds

let cachedJwks: { keys: TrustedJwk[]; fetchedAt: number } | null = null;
let lastJwksRefreshAttemptAt = 0;
let testJwksOverride: TrustedJwks | null | undefined = undefined;
let testJwtSecretOverride: string | null | undefined = undefined;

export function setTrustedJwksForTest(
  jwks: TrustedJwks | null | undefined,
): void {
  testJwksOverride = jwks;
  cachedJwks = null;
  lastJwksRefreshAttemptAt = 0;
}

export function setJwtSecretForTest(secret: string | null | undefined): void {
  testJwtSecretOverride = secret;
}

export function resetJwtVerifierCachesForTest(): void {
  cachedJwks = null;
  lastJwksRefreshAttemptAt = 0;
  testJwksOverride = undefined;
  testJwtSecretOverride = undefined;
}

function decodeBase64Url(segment: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) {
    throw new JwtVerificationError('MALFORMED', 'Invalid base64url segment');
  }
  const pad = segment.length % 4;
  const padded = pad === 0 ? segment : segment + '='.repeat(4 - pad);
  return Buffer.from(padded.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

function parseJsonObject(buf: Buffer, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString('utf-8')) as unknown;
  } catch {
    throw new JwtVerificationError('MALFORMED', `Invalid JSON in JWT ${label}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new JwtVerificationError(
      'MALFORMED',
      `JWT ${label} must be a JSON object`,
    );
  }
  return parsed as Record<string, unknown>;
}

export function parseAndValidateJwtStructure(token: string): {
  header: JwtHeader;
  payload: Record<string, unknown>;
  signingInput: string;
  signature: Buffer;
  alg: string;
} {
  if (typeof token !== 'string' || !token) {
    throw new JwtVerificationError(
      'MALFORMED',
      'Token must be a non-empty string',
    );
  }
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new JwtVerificationError(
      'MALFORMED',
      'JWT must have header, payload, and signature segments',
    );
  }

  const header = parseJsonObject(
    decodeBase64Url(parts[0]),
    'header',
  ) as JwtHeader;
  const payload = parseJsonObject(decodeBase64Url(parts[1]), 'payload');
  const signature = decodeBase64Url(parts[2]);

  if (signature.length === 0) {
    throw new JwtVerificationError('INVALID_SIGNATURE', 'Empty JWT signature');
  }

  // Never trust token-supplied key URLs or embedded keys
  if (
    header.jku !== undefined ||
    header.x5u !== undefined ||
    header.jwk !== undefined ||
    header.x5c !== undefined
  ) {
    throw new JwtVerificationError(
      'UNTRUSTED_HEADER',
      'Token-supplied key headers (jku/x5u/jwk/x5c) are forbidden',
    );
  }

  if (
    typeof header.alg !== 'string' ||
    !ALLOWED_JWT_ALGORITHMS.has(header.alg)
  ) {
    throw new JwtVerificationError(
      'UNSUPPORTED_ALG',
      `Unsupported or missing JWT algorithm: ${String(header.alg)}`,
    );
  }

  return {
    header,
    payload,
    signingInput: `${parts[0]}.${parts[1]}`,
    signature,
    alg: header.alg,
  };
}

export function validateVerifiedJwtClaims(
  payload: Record<string, unknown>,
  options: {
    requireExp?: boolean;
    expectedIssuer?: string;
    expectedAudience?: string;
    nowSec?: number;
  } = {},
): VerifiedJwtClaims {
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);

  if (typeof payload.sub !== 'string' || !payload.sub.trim()) {
    throw new JwtVerificationError(
      'INVALID_CLAIMS',
      'Missing or invalid sub claim',
    );
  }

  if (payload.exp !== undefined) {
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
      throw new JwtVerificationError('INVALID_CLAIMS', 'Invalid exp claim');
    }
    if (nowSec >= payload.exp) {
      throw new JwtVerificationError('EXPIRED', 'JWT has expired');
    }
  } else if (options.requireExp) {
    throw new JwtVerificationError(
      'INVALID_CLAIMS',
      'Missing required exp claim',
    );
  }

  if (payload.nbf !== undefined) {
    if (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf)) {
      throw new JwtVerificationError('INVALID_CLAIMS', 'Invalid nbf claim');
    }
    if (nowSec < payload.nbf) {
      throw new JwtVerificationError(
        'NOT_YET_VALID',
        'JWT is not yet valid (nbf)',
      );
    }
  }

  if (
    payload.iat !== undefined &&
    (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat))
  ) {
    throw new JwtVerificationError('INVALID_CLAIMS', 'Invalid iat claim');
  }

  const expectedIssuer =
    options.expectedIssuer ??
    (process.env.SUPABASE_JWT_ISSUER ||
      (process.env.SUPABASE_URL
        ? `${process.env.SUPABASE_URL.replace(/\/+$/, '')}/auth/v1`
        : undefined));

  if (expectedIssuer) {
    if (typeof payload.iss !== 'string' || payload.iss !== expectedIssuer) {
      throw new JwtVerificationError('INVALID_CLAIMS', 'Invalid JWT issuer');
    }
  }

  const expectedAudience =
    options.expectedAudience ??
    (process.env.SUPABASE_JWT_AUDIENCE ||
      (expectedIssuer ? 'authenticated' : undefined));

  if (expectedAudience) {
    const aud = payload.aud;
    const matchesAud =
      (typeof aud === 'string' && aud === expectedAudience) ||
      (Array.isArray(aud) && aud.includes(expectedAudience));
    if (!matchesAud) {
      throw new JwtVerificationError('INVALID_CLAIMS', 'Invalid JWT audience');
    }
  }

  return payload as VerifiedJwtClaims;
}

async function fetchTrustedJwksFromSupabase(): Promise<TrustedJwk[] | null> {
  const supabaseUrl = process.env.SUPABASE_URL?.replace(/\/+$/, '');
  if (!supabaseUrl) return null;

  const now = Date.now();
  if (now - lastJwksRefreshAttemptAt < JWKS_MIN_REFRESH_INTERVAL_MS) {
    return cachedJwks?.keys ?? null;
  }
  lastJwksRefreshAttemptAt = now;

  try {
    const res = await fetch(`${supabaseUrl}/auth/v1/.well-known/jwks.json`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return cachedJwks?.keys ?? null;
    const json = (await res.json()) as unknown;
    if (
      typeof json === 'object' &&
      json !== null &&
      Array.isArray((json as TrustedJwks).keys)
    ) {
      const keys = (json as TrustedJwks).keys.filter(
        (k) => typeof k === 'object' && k !== null && typeof k.kty === 'string',
      );
      cachedJwks = { keys, fetchedAt: now };
      return keys;
    }
  } catch {
    // Network unavailable; retain previously cached keys if any
  }
  return cachedJwks?.keys ?? null;
}

async function getTrustedJwksKeys(forceRefresh = false): Promise<TrustedJwk[]> {
  if (testJwksOverride !== undefined) {
    return testJwksOverride?.keys ?? [];
  }

  if (process.env.SUPABASE_JWKS_JSON) {
    try {
      const parsed = JSON.parse(process.env.SUPABASE_JWKS_JSON) as unknown;
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        Array.isArray((parsed as TrustedJwks).keys)
      ) {
        return (parsed as TrustedJwks).keys;
      }
    } catch {
      // Ignore malformed env JWKS
    }
  }

  const now = Date.now();
  if (
    !forceRefresh &&
    cachedJwks &&
    now - cachedJwks.fetchedAt < JWKS_CACHE_TTL_MS
  ) {
    return cachedJwks.keys;
  }

  return (await fetchTrustedJwksFromSupabase()) ?? [];
}

function selectMatchingJwk(
  keys: TrustedJwk[],
  kid: unknown,
  alg: string,
): TrustedJwk | null {
  if (typeof kid === 'string' && kid) {
    return keys.find((k) => k.kid === kid && (!k.alg || k.alg === alg)) ?? null;
  }
  if (
    keys.length === 1 &&
    !keys[0].kid &&
    (!keys[0].alg || keys[0].alg === alg)
  ) {
    return keys[0];
  }
  return null;
}

function verifyAsymmetricSignature(
  alg: string,
  signingInput: string,
  signature: Buffer,
  jwk: TrustedJwk,
): boolean {
  const publicKey = crypto.createPublicKey({
    key: jwk as unknown as crypto.JsonWebKey,
    format: 'jwk',
  });
  const data = Buffer.from(signingInput, 'utf-8');

  if (alg === 'ES256') {
    return crypto.verify(
      'sha256',
      data,
      { key: publicKey, dsaEncoding: 'ieee-p1363' },
      signature,
    );
  }
  if (alg === 'RS256') {
    return crypto.verify('RSA-SHA256', data, publicKey, signature);
  }
  if (alg === 'EdDSA') {
    return crypto.verify(null, data, publicKey, signature);
  }
  return false;
}

function getTrustedJwtSecret(): string | null {
  if (testJwtSecretOverride !== undefined) {
    return testJwtSecretOverride;
  }
  return process.env.SUPABASE_JWT_SECRET || null;
}

/**
 * Cryptographically verify a Supabase JWT using trusted JWKS or SUPABASE_JWT_SECRET.
 * Never falls back to decode-only parsing.
 */
export async function verifySupabaseJwtOffline(
  token: string,
  options: {
    expectedIssuer?: string;
    expectedAudience?: string;
    nowSec?: number;
  } = {},
): Promise<VerifiedJwtClaims> {
  const { header, payload, signingInput, signature, alg } =
    parseAndValidateJwtStructure(token);

  if (alg === 'HS256') {
    const secret = getTrustedJwtSecret();
    if (!secret) {
      throw new JwtVerificationError(
        'UNAVAILABLE',
        'HS256 offline verification unavailable without configured JWT secret',
      );
    }
    const expectedSig = crypto
      .createHmac('sha256', secret)
      .update(signingInput, 'utf-8')
      .digest();
    if (
      signature.length !== expectedSig.length ||
      !crypto.timingSafeEqual(signature, expectedSig)
    ) {
      throw new JwtVerificationError(
        'INVALID_SIGNATURE',
        'Invalid HS256 JWT signature',
      );
    }
  } else {
    let keys = await getTrustedJwksKeys(false);
    let jwk = selectMatchingJwk(keys, header.kid, alg);

    // Handle signing-key rotation: refresh JWKS once if kid is unknown
    if (!jwk && testJwksOverride === undefined) {
      keys = await getTrustedJwksKeys(true);
      jwk = selectMatchingJwk(keys, header.kid, alg);
    }

    if (keys.length === 0) {
      throw new JwtVerificationError(
        'UNAVAILABLE',
        'No trusted JWKS keys available for offline JWT verification',
      );
    }

    if (!jwk) {
      throw new JwtVerificationError(
        'UNKNOWN_KEY',
        'Signing key (kid) not found in trusted JWKS',
      );
    }

    let valid = false;
    try {
      valid = verifyAsymmetricSignature(alg, signingInput, signature, jwk);
    } catch {
      valid = false;
    }

    if (!valid) {
      throw new JwtVerificationError(
        'INVALID_SIGNATURE',
        `Invalid ${alg} JWT signature`,
      );
    }
  }

  return validateVerifiedJwtClaims(payload, {
    requireExp: true,
    expectedIssuer: options.expectedIssuer,
    expectedAudience: options.expectedAudience,
    nowSec: options.nowSec,
  });
}
