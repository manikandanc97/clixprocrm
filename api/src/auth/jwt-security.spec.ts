import {
  ExecutionContext,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import {
  AuthRedisClient,
  authCacheKeys,
  hashAuthToken,
  setAuthRedisClientForTest,
} from './distributed-auth-cache.util';
import {
  TrustedJwk,
  resetJwtVerifierCachesForTest,
  setJwtSecretForTest,
  setTrustedJwksForTest,
} from './jwt-verifier.util';
import {
  SupabaseAuthGuard,
  invalidateSessionCacheAsync,
  invalidateTokenUserCacheAsync,
  setSupabaseClient,
} from './supabase.guard';
import { SuperAdminGuard } from './super-admin.guard';

interface EcKeyPairFixture {
  kid: string;
  privateKey: crypto.KeyObject;
  publicJwk: TrustedJwk;
}

function createEcKeyPair(kid: string): EcKeyPairFixture {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const exported = publicKey.export({ format: 'jwk' }) as TrustedJwk;
  return {
    kid,
    privateKey,
    publicJwk: {
      ...exported,
      kid,
      alg: 'ES256',
      use: 'sig',
    },
  };
}

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function signEs256Jwt(
  payload: Record<string, unknown>,
  keyPair: EcKeyPairFixture,
  headerOverrides: Record<string, unknown> = {},
): string {
  const header = {
    alg: 'ES256',
    typ: 'JWT',
    kid: keyPair.kid,
    ...headerOverrides,
  };
  const headerB64 = base64UrlEncode(JSON.stringify(header));
  const payloadB64 = base64UrlEncode(JSON.stringify(payload));
  const signingInput = `${headerB64}.${payloadB64}`;
  const sig = crypto.sign('sha256', Buffer.from(signingInput, 'utf-8'), {
    key: keyPair.privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  return `${signingInput}.${base64UrlEncode(sig)}`;
}

class InMemoryRedis implements AuthRedisClient {
  public store = new Map<string, unknown>();
  public failAll = false;

  get<T = unknown>(key: string): Promise<T | null> {
    if (this.failAll) return Promise.reject(new Error('Redis down'));
    return Promise.resolve((this.store.get(key) as T) ?? null);
  }

  mget<T = unknown[]>(...keys: string[]): Promise<T> {
    if (this.failAll) return Promise.reject(new Error('Redis down'));
    return Promise.resolve(
      keys.map((k) => this.store.get(k) ?? null) as unknown as T,
    );
  }

  set(key: string, value: unknown): Promise<unknown> {
    if (this.failAll) return Promise.reject(new Error('Redis down'));
    this.store.set(key, value);
    return Promise.resolve('OK');
  }

  del(...keys: string[]): Promise<number> {
    if (this.failAll) return Promise.reject(new Error('Redis down'));
    let count = 0;
    for (const k of keys) {
      if (this.store.delete(k)) count++;
    }
    return Promise.resolve(count);
  }

  incr(key: string): Promise<number> {
    if (this.failAll) return Promise.reject(new Error('Redis down'));
    const next = Number(this.store.get(key) || 0) + 1;
    this.store.set(key, next);
    return Promise.resolve(next);
  }

  expire(): Promise<unknown> {
    return Promise.resolve(1);
  }
}

function makeCtx(req: Record<string, unknown>): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => req,
    }),
  } as unknown as ExecutionContext;
}

describe('Phase 3.2: Cryptographic JWT Verification & Trust Boundary Security', () => {
  const issuer = 'https://mock-project.supabase.co/auth/v1';
  let keyV1: EcKeyPairFixture;
  let keyV2: EcKeyPairFixture;
  let redis: InMemoryRedis;
  let dbUsers: Record<
    string,
    {
      id: string;
      status: string;
      securityStatus: string;
      isSuperAdmin: boolean;
      mustResetPassword: boolean;
      name: string;
      email: string;
    }
  >;
  let dbSessions: Record<
    string,
    {
      id: string;
      sessionId: string;
      userId: string;
      createdAt: Date;
      lastActiveAt: Date;
      expiresAt: Date;
      revokedAt: Date | null;
      rememberMe: boolean;
    }
  >;
  let mockPrisma: PrismaService;
  const origSupabaseUrl = process.env.SUPABASE_URL;
  const origNodeEnv = process.env.NODE_ENV;
  const origEnforceGoogle = process.env.ENFORCE_GOOGLE_ONLY_AUTH;
  const origFetch = global.fetch;

  beforeAll(() => {
    keyV1 = createEcKeyPair('kid-v1');
    keyV2 = createEcKeyPair('kid-v2');
  });

  beforeEach(() => {
    process.env.SUPABASE_URL = 'https://mock-project.supabase.co';
    process.env.NODE_ENV = 'test';
    process.env.ENFORCE_GOOGLE_ONLY_AUTH = 'true';
    resetJwtVerifierCachesForTest();
    setTrustedJwksForTest({ keys: [keyV1.publicJwk] });
    setJwtSecretForTest(null);

    redis = new InMemoryRedis();
    setAuthRedisClientForTest(redis);

    dbUsers = {
      'usr-1': {
        id: 'usr-1',
        status: 'ACTIVE',
        securityStatus: 'ACTIVE',
        isSuperAdmin: false,
        mustResetPassword: false,
        name: 'Alice',
        email: 'alice@acme.com',
      },
      'super-1': {
        id: 'super-1',
        status: 'ACTIVE',
        securityStatus: 'ACTIVE',
        isSuperAdmin: true,
        mustResetPassword: false,
        name: 'Root Admin',
        email: 'root@clixpro.com',
      },
    };

    dbSessions = {
      'sess-1': {
        id: 'db-sess-1',
        sessionId: 'sess-1',
        userId: 'usr-1',
        createdAt: new Date(Date.now() - 10_000),
        lastActiveAt: new Date(),
        expiresAt: new Date(Date.now() + 3600_000),
        revokedAt: null,
        rememberMe: false,
      },
      'sess-super': {
        id: 'db-sess-super',
        sessionId: 'sess-super',
        userId: 'super-1',
        createdAt: new Date(Date.now() - 10_000),
        lastActiveAt: new Date(),
        expiresAt: new Date(Date.now() + 3600_000),
        revokedAt: null,
        rememberMe: false,
      },
    };

    mockPrisma = {
      platformSecurityState: { findUnique: jest.fn().mockResolvedValue(null) },
      platformConfig: { findUnique: jest.fn().mockResolvedValue(null) },
      user: {
        findUnique: jest.fn(({ where }: { where: { id: string } }) =>
          Promise.resolve(dbUsers[where.id] || null),
        ),
      },
      userSession: {
        findUnique: jest.fn(({ where }: { where: { sessionId: string } }) =>
          Promise.resolve(dbSessions[where.sessionId] || null),
        ),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue(null),
      },
      auditLog: { create: jest.fn().mockResolvedValue(null) },
    } as unknown as PrismaService;

    // Default Supabase client simulates outage so offline cryptographic verification is exercised directly
    setSupabaseClient({
      auth: {
        getClaims: jest.fn().mockRejectedValue(new Error('ETIMEDOUT')),
        getUser: jest.fn().mockRejectedValue(new Error('ECONNREFUSED')),
      },
    });
  });

  afterEach(async () => {
    global.fetch = origFetch;
    process.env.SUPABASE_URL = origSupabaseUrl;
    process.env.NODE_ENV = origNodeEnv;
    process.env.ENFORCE_GOOGLE_ONLY_AUTH = origEnforceGoogle;
    resetJwtVerifierCachesForTest();
    await invalidateSessionCacheAsync();
    await invalidateTokenUserCacheAsync();
    setAuthRedisClientForTest(undefined);
    setSupabaseClient(null);
  });

  const validGooglePayload = (overrides: Record<string, unknown> = {}) => ({
    sub: 'usr-1',
    email: 'alice@acme.com',
    session_id: 'sess-1',
    iss: issuer,
    aud: 'authenticated',
    role: 'authenticated',
    aal: 'aal1',
    amr: [{ method: 'oauth' }],
    app_metadata: { provider: 'google', providers: ['google'] },
    user_metadata: { email_verified: true },
    exp: Math.floor(Date.now() / 1000) + 300,
    iat: Math.floor(Date.now() / 1000) - 5,
    ...overrides,
  });

  it('1. Accepts valid cryptographically signed Google OAuth token during Supabase outage', async () => {
    const guard = new SupabaseAuthGuard(mockPrisma);
    const token = signEs256Jwt(validGooglePayload(), keyV1);
    const req: Record<string, unknown> = {
      headers: { authorization: `Bearer ${token}` },
      url: '/api/leads',
    };
    expect(await guard.canActivate(makeCtx(req))).toBe(true);
    expect((req.user as { id: string }).id).toBe('usr-1');
  });

  it('2. Rejects invalid JWT signature during Supabase outage', async () => {
    const guard = new SupabaseAuthGuard(mockPrisma);
    const token = signEs256Jwt(validGooglePayload(), keyV2); // signed with untrusted keyV2
    await expect(
      guard.canActivate(
        makeCtx({
          headers: { authorization: `Bearer ${token}` },
          url: '/api/leads',
        }),
      ),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('3. Rejects unsigned JWT (alg=none and empty signature)', async () => {
    const guard = new SupabaseAuthGuard(mockPrisma);
    const headerB64 = base64UrlEncode(
      JSON.stringify({ alg: 'none', typ: 'JWT' }),
    );
    const payloadB64 = base64UrlEncode(JSON.stringify(validGooglePayload()));
    const unsignedToken = `${headerB64}.${payloadB64}.`;
    const fakeSigToken = `${headerB64}.${payloadB64}.fakesig`;

    await expect(
      guard.canActivate(
        makeCtx({
          headers: { authorization: `Bearer ${unsignedToken}` },
          url: '/api/leads',
        }),
      ),
    ).rejects.toThrow(UnauthorizedException);

    await expect(
      guard.canActivate(
        makeCtx({
          headers: { authorization: `Bearer ${fakeSigToken}` },
          url: '/api/leads',
        }),
      ),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('4. Rejects malformed JWTs', async () => {
    const guard = new SupabaseAuthGuard(mockPrisma);
    for (const bad of ['not-a-jwt', 'a.b', 'a.b.c.d', '!!!.@@@.###']) {
      await expect(
        guard.canActivate(
          makeCtx({
            headers: { authorization: `Bearer ${bad}` },
            url: '/api/leads',
          }),
        ),
      ).rejects.toThrow(UnauthorizedException);
    }
  });

  it('5. Rejects expired JWT', async () => {
    const guard = new SupabaseAuthGuard(mockPrisma);
    const token = signEs256Jwt(
      validGooglePayload({ exp: Math.floor(Date.now() / 1000) - 30 }),
      keyV1,
    );
    await expect(
      guard.canActivate(
        makeCtx({
          headers: { authorization: `Bearer ${token}` },
          url: '/api/leads',
        }),
      ),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('6. Rejects invalid issuer', async () => {
    const guard = new SupabaseAuthGuard(mockPrisma);
    const token = signEs256Jwt(
      validGooglePayload({ iss: 'https://evil.supabase.co/auth/v1' }),
      keyV1,
    );
    await expect(
      guard.canActivate(
        makeCtx({
          headers: { authorization: `Bearer ${token}` },
          url: '/api/leads',
        }),
      ),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('7. Rejects invalid audience', async () => {
    const guard = new SupabaseAuthGuard(mockPrisma);
    const token = signEs256Jwt(validGooglePayload({ aud: 'anon' }), keyV1);
    await expect(
      guard.canActivate(
        makeCtx({
          headers: { authorization: `Bearer ${token}` },
          url: '/api/leads',
        }),
      ),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('8. Rejects unsupported signing algorithms and header key injection (jku/jwk)', async () => {
    const guard = new SupabaseAuthGuard(mockPrisma);
    const psHeader = base64UrlEncode(
      JSON.stringify({ alg: 'PS256', typ: 'JWT', kid: keyV1.kid }),
    );
    const payloadB64 = base64UrlEncode(JSON.stringify(validGooglePayload()));
    await expect(
      guard.canActivate(
        makeCtx({
          headers: { authorization: `Bearer ${psHeader}.${payloadB64}.sig` },
          url: '/api/leads',
        }),
      ),
    ).rejects.toThrow(UnauthorizedException);

    const injectedToken = signEs256Jwt(validGooglePayload(), keyV1, {
      jku: 'https://attacker.example/jwks.json',
    });
    await expect(
      guard.canActivate(
        makeCtx({
          headers: { authorization: `Bearer ${injectedToken}` },
          url: '/api/leads',
        }),
      ),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('9. Rejects unknown signing key (kid)', async () => {
    const guard = new SupabaseAuthGuard(mockPrisma);
    const unknownKey = createEcKeyPair('kid-unknown');
    const token = signEs256Jwt(validGooglePayload(), unknownKey);
    await expect(
      guard.canActivate(
        makeCtx({
          headers: { authorization: `Bearer ${token}` },
          url: '/api/leads',
        }),
      ),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('10. Fails closed during Supabase outage when no trusted verification keys are available', async () => {
    setTrustedJwksForTest({ keys: [] });
    setJwtSecretForTest(null);
    const guard = new SupabaseAuthGuard(mockPrisma);
    const token = signEs256Jwt(validGooglePayload(), keyV1);

    await expect(
      guard.canActivate(
        makeCtx({
          headers: { authorization: `Bearer ${token}` },
          url: '/api/leads',
        }),
      ),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('11. Rejects forged user identity (sub) claims', async () => {
    const guard = new SupabaseAuthGuard(mockPrisma);
    const token = signEs256Jwt(validGooglePayload(), keyV1);
    const parts = token.split('.');
    const forgedPayload = base64UrlEncode(
      JSON.stringify(validGooglePayload({ sub: 'super-1' })),
    );
    const tamperedToken = `${parts[0]}.${forgedPayload}.${parts[2]}`;

    await expect(
      guard.canActivate(
        makeCtx({
          headers: { authorization: `Bearer ${tamperedToken}` },
          url: '/api/leads',
        }),
      ),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('12. Rejects forged session_id claims', async () => {
    const guard = new SupabaseAuthGuard(mockPrisma);
    const token = signEs256Jwt(validGooglePayload(), keyV1);
    const parts = token.split('.');
    const forgedPayload = base64UrlEncode(
      JSON.stringify(validGooglePayload({ session_id: 'sess-super' })),
    );
    const tamperedToken = `${parts[0]}.${forgedPayload}.${parts[2]}`;

    await expect(
      guard.canActivate(
        makeCtx({
          headers: { authorization: `Bearer ${tamperedToken}` },
          url: '/api/leads',
        }),
      ),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('13. Rejects forged Super Admin / AAL2 claims & SuperAdminGuard remains DB-authoritative', async () => {
    const authGuard = new SupabaseAuthGuard(mockPrisma);
    const superGuard = new SuperAdminGuard(mockPrisma);

    const token = signEs256Jwt(validGooglePayload({ aal: 'aal1' }), keyV1);
    const parts = token.split('.');
    const forgedPayload = base64UrlEncode(
      JSON.stringify(validGooglePayload({ aal: 'aal2', isSuperAdmin: true })),
    );
    const tamperedToken = `${parts[0]}.${forgedPayload}.${parts[2]}`;

    await expect(
      authGuard.canActivate(
        makeCtx({
          headers: { authorization: `Bearer ${tamperedToken}` },
          url: '/api/super-admin/dashboard',
        }),
      ),
    ).rejects.toThrow(UnauthorizedException);

    // Even with a validly signed AAL2 token for a non-super-admin user, SuperAdminGuard denies via DB
    const validNonAdminAal2 = signEs256Jwt(
      validGooglePayload({ aal: 'aal2' }),
      keyV1,
    );
    const req: Record<string, unknown> = {
      headers: { authorization: `Bearer ${validNonAdminAal2}` },
      url: '/api/super-admin/dashboard',
    };
    await authGuard.canActivate(makeCtx(req));
    await expect(superGuard.canActivate(makeCtx(req))).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('14. Authentication cache hit with an expired token is rejected', async () => {
    const guard = new SupabaseAuthGuard(mockPrisma);
    // Token expires in 1 second
    const shortExp = Math.floor(Date.now() / 1000) + 1;
    const token = signEs256Jwt(validGooglePayload({ exp: shortExp }), keyV1);

    const req1: Record<string, unknown> = {
      headers: { authorization: `Bearer ${token}` },
      url: '/api/leads',
    };
    expect(await guard.canActivate(makeCtx(req1))).toBe(true);
    expect(redis.store.has(authCacheKeys.token(hashAuthToken(token)))).toBe(
      true,
    );

    // Wait past token exp (1.2s) — Redis cache TTL might not be evicted in mock,
    // but tokenExpMs check MUST reject the expired token!
    await new Promise((r) => setTimeout(r, 1200));
    await expect(
      guard.canActivate(
        makeCtx({
          headers: { authorization: `Bearer ${token}` },
          url: '/api/leads',
        }),
      ),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('15. Revoked session during Supabase outage is denied by authoritative DB', async () => {
    const guard = new SupabaseAuthGuard(mockPrisma);
    const token = signEs256Jwt(validGooglePayload(), keyV1);
    dbSessions['sess-1'].revokedAt = new Date();

    await expect(
      guard.canActivate(
        makeCtx({
          headers: { authorization: `Bearer ${token}` },
          url: '/api/leads',
        }),
      ),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('16. Suspended user during Supabase outage is denied by authoritative DB', async () => {
    const guard = new SupabaseAuthGuard(mockPrisma);
    const token = signEs256Jwt(validGooglePayload(), keyV1);
    dbUsers['usr-1'].status = 'SUSPENDED';

    await expect(
      guard.canActivate(
        makeCtx({
          headers: { authorization: `Bearer ${token}` },
          url: '/api/leads',
        }),
      ),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('17. Redis failure combined with Supabase outage verifies valid signed token & denies revoked/forged', async () => {
    redis.failAll = true;
    const guard = new SupabaseAuthGuard(mockPrisma);
    const validToken = signEs256Jwt(validGooglePayload(), keyV1);

    expect(
      await guard.canActivate(
        makeCtx({
          headers: { authorization: `Bearer ${validToken}` },
          url: '/api/leads',
        }),
      ),
    ).toBe(true);

    const badSigToken = signEs256Jwt(validGooglePayload(), keyV2);
    await expect(
      guard.canActivate(
        makeCtx({
          headers: { authorization: `Bearer ${badSigToken}` },
          url: '/api/leads',
        }),
      ),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('18. Signing-key rotation: refreshes trusted JWKS when unknown kid is encountered', async () => {
    // Enable live JWKS fetch path (no test override)
    setTrustedJwksForTest(undefined);
    let callCount = 0;
    global.fetch = jest.fn(() => {
      callCount++;
      const keys =
        callCount === 1
          ? [keyV1.publicJwk]
          : [keyV1.publicJwk, keyV2.publicJwk];
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ keys }),
      } as Response);
    });

    const guard = new SupabaseAuthGuard(mockPrisma);
    // Warm JWKS cache with keyV1
    const tokenV1 = signEs256Jwt(validGooglePayload(), keyV1);
    expect(
      await guard.canActivate(
        makeCtx({
          headers: { authorization: `Bearer ${tokenV1}` },
          url: '/api/leads',
        }),
      ),
    ).toBe(true);

    // Clear refresh cooldown by resetting caches? Wait: in real rotation > 10s elapses,
    // so simulate keyV2 token arriving after refresh interval:
    resetJwtVerifierCachesForTest();
    const tokenV2 = signEs256Jwt(validGooglePayload(), keyV2);
    expect(
      await guard.canActivate(
        makeCtx({
          headers: { authorization: `Bearer ${tokenV2}` },
          url: '/api/leads',
        }),
      ),
    ).toBe(true);
    expect(callCount).toBeGreaterThanOrEqual(2);
  });
});
