import {
  ExecutionContext,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AuthorizationCacheService } from './authorization/authorization-cache.service';
import { AuthorizationService } from './authorization/authorization.service';
import { UserAuthContext } from './authorization/authorization-types';
import {
  AUTH_CACHE_LOCAL_MAX_ENTRIES,
  AuthRedisClient,
  BoundedLruCache,
  authCacheKeys,
  bumpUserAuthVersion,
  coalesceInFlight,
  getAuthCacheNamespace,
  getInFlightCountForTest,
  hashAuthToken,
  resetMissingRedisWarningForTest,
  setAuthRedisClientForTest,
  setVersionedRedisEntry,
} from './distributed-auth-cache.util';
import {
  SupabaseAuthGuard,
  invalidateSessionCacheAsync,
  invalidateTokenUserCacheAsync,
  setSupabaseClient,
} from './supabase.guard';
import { SuperAdminGuard } from './super-admin.guard';
import {
  TenantGuard,
  invalidateTenantAuthCacheAsync,
  invalidateUserTenantCacheAsync,
} from './tenant.guard';

interface MockRolePermission {
  module: string;
  hasAccess: boolean;
  scope: string;
}

interface MockMembership {
  tenantId: string;
  isOrgOwner: boolean;
  branchId: string | null;
  status: string;
  role: {
    id: string;
    name: string;
    isActive: boolean;
    permissions: MockRolePermission[];
  };
  tenant: {
    id: string;
    name: string;
    status: string;
  };
}

interface MockUserRecord {
  id: string;
  email: string;
  name: string;
  status: string;
  securityStatus: string;
  mustResetPassword: boolean;
  isSuperAdmin: boolean;
  memberships: MockMembership[];
}

interface MockTenantRecord {
  id: string;
  name: string;
  status: string;
  securityStatus: string;
}

interface MockSessionRecord {
  id: string;
  sessionId: string;
  userId: string;
  createdAt: Date;
  lastActiveAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
  rememberMe: boolean;
}

interface MockRequest {
  headers: Record<string, string | undefined>;
  url?: string;
  originalUrl?: string;
  user?: {
    id: string;
    aal?: string;
    isSuperAdmin?: boolean;
    status?: string;
    dbUser?: unknown;
  };
  sessionId?: string;
  tenantId?: string;
  isSuperAdmin?: boolean;
  isOrgOwner?: boolean;
  _verifiedDbUser?: unknown;
  _tenantGuardUserRecord?: unknown;
}

interface MockDbState {
  users: Record<string, MockUserRecord>;
  tenants: Record<string, MockTenantRecord>;
  sessions: Record<string, MockSessionRecord>;
  permissions: Record<string, MockRolePermission[]>;
  queryCounts: {
    user: number;
    session: number;
    tenant: number;
    authz: number;
  };
}

interface MockPrismaClient {
  platformSecurityState: { findUnique: jest.Mock };
  platformConfig: { findUnique: jest.Mock };
  user: { findUnique: jest.Mock };
  tenant: { findUnique: jest.Mock; findFirst: jest.Mock };
  tenantUser: { findFirst: jest.Mock };
  userSession: {
    findUnique: jest.Mock;
    findMany: jest.Mock;
    create: jest.Mock;
    update: jest.Mock;
  };
  auditLog: { create: jest.Mock };
  withTenantContext: jest.Mock;
}

class MockSharedRedis implements AuthRedisClient {
  public store = new Map<
    string,
    { value: unknown; expiresAt: number | null }
  >();
  public ops = { get: 0, mget: 0, set: 0, del: 0, incr: 0 };
  public failMode:
    'none' | 'error' | 'timeout' | 'write-fail' | 'delayed-write' = 'none';
  public delayedWritesCompleted = 0;
  public nowFn: () => number = () => Date.now();

  resetOps(): void {
    this.ops = { get: 0, mget: 0, set: 0, del: 0, incr: 0 };
  }

  private async checkReadFail(): Promise<void> {
    if (this.failMode === 'error') {
      throw new Error('ECONNREFUSED: Redis unavailable');
    }
    if (this.failMode === 'timeout') {
      await new Promise((r) => setTimeout(r, 1200));
    }
  }

  private async checkWriteFail(): Promise<void> {
    if (this.failMode === 'error' || this.failMode === 'write-fail') {
      throw new Error('READONLY: Redis writes failing');
    }
    if (this.failMode === 'timeout') {
      await new Promise((r) => setTimeout(r, 1200));
    }
  }

  private readRaw(key: string): unknown {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && entry.expiresAt <= this.nowFn()) {
      this.store.delete(key);
      return null;
    }
    return entry.value;
  }

  async get<T = unknown>(key: string): Promise<T | null> {
    this.ops.get++;
    await this.checkReadFail();
    return (this.readRaw(key) as T) ?? null;
  }

  async mget<T = unknown[]>(...keys: string[]): Promise<T> {
    this.ops.mget++;
    await this.checkReadFail();
    return keys.map((k) => this.readRaw(k)) as unknown as T;
  }

  async set(
    key: string,
    value: unknown,
    opts?: { ex?: number; px?: number; nx?: boolean },
  ): Promise<unknown> {
    this.ops.set++;
    await this.checkWriteFail();
    if (this.failMode === 'delayed-write') {
      await new Promise((r) => setTimeout(r, 950));
      this.delayedWritesCompleted++;
    }
    if (opts?.nx && this.readRaw(key) !== null) return null;
    let expiresAt: number | null = null;
    if (opts?.ex) expiresAt = this.nowFn() + opts.ex * 1000;
    if (opts?.px) expiresAt = this.nowFn() + opts.px;
    this.store.set(key, { value, expiresAt });
    return 'OK';
  }

  async del(...keys: string[]): Promise<number> {
    this.ops.del++;
    await this.checkWriteFail();
    let count = 0;
    for (const k of keys) {
      if (this.store.delete(k)) count++;
    }
    return count;
  }

  async incr(key: string): Promise<number> {
    this.ops.incr++;
    await this.checkWriteFail();
    const cur = this.readRaw(key);
    const next = (typeof cur === 'number' ? cur : Number(cur || 0)) + 1;
    const existing = this.store.get(key);
    this.store.set(key, {
      value: next,
      expiresAt: existing?.expiresAt ?? null,
    });
    return next;
  }

  async expire(key: string, seconds: number): Promise<unknown> {
    await this.checkWriteFail();
    const existing = this.store.get(key);
    if (!existing) return 0;
    existing.expiresAt = this.nowFn() + seconds * 1000;
    return 1;
  }
}

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(
    JSON.stringify({ alg: 'HS256', typ: 'JWT' }),
  ).toString('base64');
  const iss = process.env.SUPABASE_URL
    ? `${process.env.SUPABASE_URL.replace(/\/+$/, '')}/auth/v1`
    : undefined;
  const enrichedPayload = {
    ...(iss ? { iss, aud: 'authenticated' } : {}),
    exp: Math.floor(Date.now() / 1000) + 3600,
    ...payload,
  };
  const body = Buffer.from(JSON.stringify(enrichedPayload)).toString('base64');
  const sub = typeof payload.sub === 'string' ? payload.sub : 'anon';
  return `${header}.${body}.sig-${sub}`;
}

function makeContext(req: MockRequest): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => req,
    }),
  } as unknown as ExecutionContext;
}

describe('Phase 3 & 3.1: Distributed Auth Cache Security & Hardening', () => {
  let sharedRedis: MockSharedRedis;
  let dbState: MockDbState;
  let mockPrisma: MockPrismaClient;
  let getClaimsMock: jest.Mock;
  const originalNodeEnv = process.env.NODE_ENV;

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    resetMissingRedisWarningForTest();
    sharedRedis = new MockSharedRedis();
    setAuthRedisClientForTest(sharedRedis);

    dbState = {
      users: {
        'usr-1': {
          id: 'usr-1',
          email: 'alice@acme.com',
          name: 'Alice',
          status: 'ACTIVE',
          securityStatus: 'ACTIVE',
          mustResetPassword: false,
          isSuperAdmin: false,
          memberships: [
            {
              tenantId: 'ten-a',
              isOrgOwner: false,
              branchId: null,
              status: 'ACTIVE',
              role: {
                id: 'role-sales',
                name: 'SALES',
                isActive: true,
                permissions: [
                  { module: 'Leads:View', hasAccess: true, scope: 'OWN' },
                ],
              },
              tenant: { id: 'ten-a', name: 'Acme Corp', status: 'ACTIVE' },
            },
          ],
        },
        'super-1': {
          id: 'super-1',
          email: 'root@clixpro.com',
          name: 'Root Admin',
          status: 'ACTIVE',
          securityStatus: 'ACTIVE',
          mustResetPassword: false,
          isSuperAdmin: true,
          memberships: [],
        },
      },
      tenants: {
        'ten-a': {
          id: 'ten-a',
          name: 'Acme Corp',
          status: 'ACTIVE',
          securityStatus: 'ACTIVE',
        },
      },
      sessions: {
        'sess-1': {
          id: 'db-sess-1',
          sessionId: 'sess-1',
          userId: 'usr-1',
          createdAt: new Date(Date.now() - 10000),
          lastActiveAt: new Date(),
          expiresAt: new Date(Date.now() + 3600_000),
          revokedAt: null,
          rememberMe: false,
        },
        'sess-super': {
          id: 'db-sess-super',
          sessionId: 'sess-super',
          userId: 'super-1',
          createdAt: new Date(Date.now() - 10000),
          lastActiveAt: new Date(),
          expiresAt: new Date(Date.now() + 3600_000),
          revokedAt: null,
          rememberMe: false,
        },
      },
      permissions: {
        'ten-a:usr-1': [
          { module: 'Leads:View', hasAccess: true, scope: 'OWN' },
        ],
      },
      queryCounts: { user: 0, session: 0, tenant: 0, authz: 0 },
    };

    mockPrisma = {
      platformSecurityState: { findUnique: jest.fn().mockResolvedValue(null) },
      platformConfig: { findUnique: jest.fn().mockResolvedValue(null) },
      user: {
        findUnique: jest.fn(({ where }: { where: { id: string } }) => {
          dbState.queryCounts.user++;
          return Promise.resolve(dbState.users[where.id] || null);
        }),
      },
      tenant: {
        findUnique: jest.fn(({ where }: { where: { id: string } }) => {
          dbState.queryCounts.tenant++;
          return Promise.resolve(dbState.tenants[where.id] || null);
        }),
        findFirst: jest.fn(({ where }: { where: { id: string } }) => {
          dbState.queryCounts.tenant++;
          return Promise.resolve(dbState.tenants[where.id] || null);
        }),
      },
      tenantUser: {
        findFirst: jest.fn(
          ({ where }: { where: { tenantId: string; userId: string } }) => {
            dbState.queryCounts.authz++;
            const u = dbState.users[where.userId];
            if (!u || u.status !== 'ACTIVE') return Promise.resolve(null);
            const m = u.memberships?.find(
              (x) => x.tenantId === where.tenantId && x.status === 'ACTIVE',
            );
            if (!m) return Promise.resolve(null);
            return Promise.resolve({
              ...m,
              role: {
                ...m.role,
                permissions:
                  dbState.permissions[`${where.tenantId}:${where.userId}`] ||
                  m.role.permissions,
              },
            });
          },
        ),
      },
      userSession: {
        findUnique: jest.fn(({ where }: { where: { sessionId: string } }) => {
          dbState.queryCounts.session++;
          return Promise.resolve(dbState.sessions[where.sessionId] || null);
        }),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue(null),
      },
      auditLog: { create: jest.fn().mockResolvedValue(null) },
      withTenantContext: jest.fn(
        (_ctx: unknown, cb: (tx: MockPrismaClient) => Promise<unknown>) =>
          cb(mockPrisma),
      ),
    };

    getClaimsMock = jest.fn((token: string) => {
      const payload = JSON.parse(
        Buffer.from(token.split('.')[1], 'base64').toString('utf-8'),
      ) as Record<string, unknown>;
      return Promise.resolve({ data: { claims: payload }, error: null });
    });

    setSupabaseClient({
      auth: {
        getClaims: getClaimsMock,
        getUser: jest.fn(),
      },
    });
  });

  afterEach(async () => {
    process.env.NODE_ENV = originalNodeEnv;
    await invalidateSessionCacheAsync();
    await invalidateTokenUserCacheAsync();
    await invalidateUserTenantCacheAsync();
    setAuthRedisClientForTest(undefined);
    setSupabaseClient(null);
  });

  const prismaAsService = (): PrismaService =>
    mockPrisma as unknown as PrismaService;

  it('1. Two simulated instances share Redis token verification while verifying authoritative DB state', async () => {
    const instanceA = new SupabaseAuthGuard(prismaAsService());
    const instanceB = new SupabaseAuthGuard(prismaAsService());
    const tenantA = new TenantGuard(prismaAsService());
    const tenantB = new TenantGuard(prismaAsService());

    const token = makeJwt({
      sub: 'usr-1',
      email: 'alice@acme.com',
      session_id: 'sess-1',
      aal: 'aal1',
      app_metadata: { provider: 'google', providers: ['google'] },
    });

    const req1: MockRequest = {
      headers: { authorization: `Bearer ${token}`, 'x-tenant-id': 'ten-a' },
      url: '/api/leads',
    };
    expect(await instanceA.canActivate(makeContext(req1))).toBe(true);
    expect(await tenantA.canActivate(makeContext(req1))).toBe(true);
    expect(getClaimsMock).toHaveBeenCalledTimes(1);

    // Request 2 on Instance B: Redis MGET hit avoids remote Supabase getClaims,
    // while authoritative DB verification still confirms user & session state.
    sharedRedis.resetOps();
    const req2: MockRequest = {
      headers: { authorization: `Bearer ${token}`, 'x-tenant-id': 'ten-a' },
      url: '/api/leads',
    };
    expect(await instanceB.canActivate(makeContext(req2))).toBe(true);
    expect(await tenantB.canActivate(makeContext(req2))).toBe(true);
    expect(getClaimsMock).toHaveBeenCalledTimes(1);
    expect(sharedRedis.ops.mget).toBe(3);
    expect(dbState.queryCounts.user).toBe(4);
    expect(dbState.queryCounts.session).toBe(2);
  });

  it('2. Never stores plaintext access tokens in Redis cache keys', async () => {
    const instanceA = new SupabaseAuthGuard(prismaAsService());
    const token = makeJwt({ sub: 'usr-1', session_id: 'sess-1', aal: 'aal1' });
    const req: MockRequest = {
      headers: { authorization: `Bearer ${token}` },
      url: '/api/leads',
    };
    await instanceA.canActivate(makeContext(req));

    const keys = Array.from(sharedRedis.store.keys());
    expect(keys.some((k) => k.includes(token))).toBe(false);
    expect(keys).toContain(authCacheKeys.token(hashAuthToken(token)));
  });

  it('3. Employee suspended on Instance A is immediately denied on Instance B', async () => {
    const instanceA = new SupabaseAuthGuard(prismaAsService());
    const instanceB = new SupabaseAuthGuard(prismaAsService());
    const tenantB = new TenantGuard(prismaAsService());

    const token = makeJwt({ sub: 'usr-1', session_id: 'sess-1', aal: 'aal1' });
    const req1: MockRequest = {
      headers: { authorization: `Bearer ${token}`, 'x-tenant-id': 'ten-a' },
      url: '/api/leads',
    };
    await instanceA.canActivate(makeContext(req1));

    dbState.users['usr-1'].status = 'SUSPENDED';
    dbState.sessions['sess-1'].revokedAt = new Date();
    await invalidateSessionCacheAsync('sess-1', 'usr-1');
    await invalidateUserTenantCacheAsync('usr-1');

    const req2: MockRequest = {
      headers: { authorization: `Bearer ${token}`, 'x-tenant-id': 'ten-a' },
      url: '/api/leads',
    };
    await expect(instanceB.canActivate(makeContext(req2))).rejects.toThrow(
      UnauthorizedException,
    );
    await expect(
      tenantB.canActivate(
        makeContext({
          user: { id: 'usr-1' },
          headers: { 'x-tenant-id': 'ten-a' },
        }),
      ),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('4. Session revoked on Instance A is immediately denied on Instance B', async () => {
    const instanceA = new SupabaseAuthGuard(prismaAsService());
    const instanceB = new SupabaseAuthGuard(prismaAsService());
    const token = makeJwt({ sub: 'usr-1', session_id: 'sess-1', aal: 'aal1' });

    await instanceA.canActivate(
      makeContext({
        headers: { authorization: `Bearer ${token}` },
        url: '/api/leads',
      }),
    );
    await invalidateSessionCacheAsync('sess-1', 'usr-1');

    await expect(
      instanceB.canActivate(
        makeContext({
          headers: { authorization: `Bearer ${token}` },
          url: '/api/leads',
        }),
      ),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('5. Permission changes propagate across instances immediately', async () => {
    const cacheA = new AuthorizationCacheService();
    const cacheB = new AuthorizationCacheService();
    const authzA = new AuthorizationService(prismaAsService(), cacheA);
    const authzB = new AuthorizationService(prismaAsService(), cacheB);

    const ctx: UserAuthContext = {
      userId: 'usr-1',
      tenantId: 'ten-a',
      isSuperAdmin: false,
      isOrgOwner: false,
      roleName: 'SALES',
    };
    expect(await authzA.can(ctx, 'Leads:Delete')).toBe(false);
    expect(await authzB.can(ctx, 'Leads:Delete')).toBe(false);

    dbState.permissions['ten-a:usr-1'] = [
      { module: 'Leads:View', hasAccess: true, scope: 'OWN' },
      { module: 'Leads:Delete', hasAccess: true, scope: 'ORGANIZATION' },
    ];
    await invalidateTenantAuthCacheAsync('ten-a');
    await cacheA.invalidateTenantAsync('ten-a');

    expect(await authzB.can(ctx, 'Leads:Delete')).toBe(true);
  });

  it('6. Company suspension on Instance A is immediately enforced on Instance B', async () => {
    const tenantA = new TenantGuard(prismaAsService());
    const tenantB = new TenantGuard(prismaAsService());

    const req1: MockRequest = {
      user: { id: 'usr-1' },
      headers: { 'x-tenant-id': 'ten-a' },
    };
    expect(await tenantA.canActivate(makeContext(req1))).toBe(true);

    dbState.users['usr-1'].memberships[0].tenant.status = 'SUSPENDED';
    await invalidateTenantAuthCacheAsync('ten-a');

    const req2: MockRequest = {
      user: { id: 'usr-1' },
      headers: { 'x-tenant-id': 'ten-a' },
    };
    await expect(tenantB.canActivate(makeContext(req2))).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('7. Tenant isolation in cache keys prevents cross-tenant cache reuse', async () => {
    const tenantGuard = new TenantGuard(prismaAsService());
    await tenantGuard.canActivate(
      makeContext({
        user: { id: 'usr-1' },
        headers: { 'x-tenant-id': 'ten-a' },
      }),
    );
    await expect(
      tenantGuard.canActivate(
        makeContext({
          user: { id: 'usr-1' },
          headers: { 'x-tenant-id': 'ten-b' },
        }),
      ),
    ).rejects.toThrow(ForbiddenException);

    expect(
      sharedRedis.store.has(authCacheKeys.membership('usr-1', 'ten-a')),
    ).toBe(true);
    expect(
      sharedRedis.store.has(authCacheKeys.membership('usr-1', 'ten-b')),
    ).toBe(true);
  });

  it('8. Redis unavailable falls back to authoritative DB and denies if DB also fails', async () => {
    const guard = new SupabaseAuthGuard(prismaAsService());
    const token = makeJwt({ sub: 'usr-1', session_id: 'sess-1', aal: 'aal1' });

    await guard.canActivate(
      makeContext({
        headers: { authorization: `Bearer ${token}` },
        url: '/api/leads',
      }),
    );
    sharedRedis.failMode = 'error';

    dbState.queryCounts.session = 0;
    expect(
      await guard.canActivate(
        makeContext({
          headers: { authorization: `Bearer ${token}` },
          url: '/api/leads',
        }),
      ),
    ).toBe(true);
    expect(dbState.queryCounts.session).toBe(1);

    mockPrisma.userSession.findUnique.mockRejectedValueOnce(
      new Error('DB connection lost'),
    );
    await expect(
      guard.canActivate(
        makeContext({
          headers: { authorization: `Bearer ${token}` },
          url: '/api/leads',
        }),
      ),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('9. Redis timeout falls back cleanly within strict timeout budget', async () => {
    const guard = new SupabaseAuthGuard(prismaAsService());
    const token = makeJwt({ sub: 'usr-1', session_id: 'sess-1', aal: 'aal1' });
    sharedRedis.failMode = 'timeout';

    const start = Date.now();
    const ok = await guard.canActivate(
      makeContext({
        headers: { authorization: `Bearer ${token}` },
        url: '/api/leads',
      }),
    );
    const elapsed = Date.now() - start;
    expect(ok).toBe(true);
    expect(elapsed).toBeLessThan(1500);
  });

  it('10. Cache expiration triggers authoritative refresh', async () => {
    let fakeNow = Date.now();
    sharedRedis.nowFn = () => fakeNow;
    const guard = new SupabaseAuthGuard(prismaAsService());
    const token = makeJwt({ sub: 'usr-1', session_id: 'sess-1', aal: 'aal1' });

    await guard.canActivate(
      makeContext({
        headers: { authorization: `Bearer ${token}` },
        url: '/api/leads',
      }),
    );
    const beforeCount = dbState.queryCounts.session;

    fakeNow += 61_000;
    await guard.canActivate(
      makeContext({
        headers: { authorization: `Bearer ${token}` },
        url: '/api/leads',
      }),
    );
    expect(dbState.queryCounts.session).toBe(beforeCount + 1);
    expect(getClaimsMock).toHaveBeenCalledTimes(2);
  });

  it('11. Concurrent stale-cache repopulation is blocked by version verification', async () => {
    const tenantB = new TenantGuard(prismaAsService());

    let resolveSlowDb!: (val: unknown) => void;
    mockPrisma.user.findUnique.mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolveSlowDb = res;
        }),
    );

    const inFlightReq = tenantB.canActivate(
      makeContext({
        user: { id: 'usr-1' },
        headers: { 'x-tenant-id': 'ten-a' },
      }),
    );

    await new Promise((r) => setTimeout(r, 20));
    dbState.users['usr-1'].status = 'SUSPENDED';
    await invalidateUserTenantCacheAsync('usr-1');

    resolveSlowDb({
      id: 'usr-1',
      status: 'ACTIVE',
      isSuperAdmin: false,
      memberships: dbState.users['usr-1'].memberships,
    });
    await inFlightReq;

    expect(
      sharedRedis.store.has(authCacheKeys.membership('usr-1', 'ten-a')),
    ).toBe(false);
  });

  it('12. Corrupted or invalid cache entries are purged and fall back to DB', async () => {
    const guard = new SupabaseAuthGuard(prismaAsService());
    const token = makeJwt({ sub: 'usr-1', session_id: 'sess-1', aal: 'aal1' });
    await sharedRedis.set(
      authCacheKeys.token(hashAuthToken(token)),
      'corrupted-not-json',
    );

    expect(
      await guard.canActivate(
        makeContext({
          headers: { authorization: `Bearer ${token}` },
          url: '/api/leads',
        }),
      ),
    ).toBe(true);
    expect(dbState.queryCounts.session).toBe(1);
  });

  it('13. Super Admin demotion and MFA (AAL2) enforcement across instances', async () => {
    const authGuardA = new SupabaseAuthGuard(prismaAsService());
    const authGuardB = new SupabaseAuthGuard(prismaAsService());
    const superGuardB = new SuperAdminGuard(prismaAsService());

    const aal1Token = makeJwt({
      sub: 'super-1',
      session_id: 'sess-super',
      aal: 'aal1',
    });
    const reqAal1: MockRequest = {
      headers: { authorization: `Bearer ${aal1Token}` },
      url: '/api/super-admin/dashboard',
    };
    await authGuardA.canActivate(makeContext(reqAal1));
    await expect(superGuardB.canActivate(makeContext(reqAal1))).rejects.toThrow(
      ForbiddenException,
    );

    const aal2Token = makeJwt({
      sub: 'super-1',
      session_id: 'sess-super',
      aal: 'aal2',
    });
    const reqAal2: MockRequest = {
      headers: { authorization: `Bearer ${aal2Token}` },
      url: '/api/super-admin/dashboard',
    };
    await authGuardA.canActivate(makeContext(reqAal2));
    expect(await superGuardB.canActivate(makeContext(reqAal2))).toBe(true);

    dbState.users['super-1'].isSuperAdmin = false;
    await invalidateTokenUserCacheAsync('super-1');
    const reqDemoted: MockRequest = {
      headers: { authorization: `Bearer ${aal2Token}` },
      url: '/api/super-admin/dashboard',
    };
    await authGuardB.canActivate(makeContext(reqDemoted));
    await expect(
      superGuardB.canActivate(makeContext(reqDemoted)),
    ).rejects.toThrow(ForbiddenException);
  });

  it('14. Normal Google login behavior & bounded local LRU cache eviction', async () => {
    const guard = new SupabaseAuthGuard(prismaAsService());
    const googleToken = makeJwt({
      sub: 'usr-1',
      session_id: 'sess-1',
      aal: 'aal1',
      app_metadata: { provider: 'google', providers: ['google'] },
      user_metadata: { email_verified: true },
    });
    const req: MockRequest = {
      headers: { authorization: `Bearer ${googleToken}` },
      url: '/api/auth/me',
    };
    expect(await guard.canActivate(makeContext(req))).toBe(true);
    expect(req.user?.id).toBe('usr-1');

    const bounded = new BoundedLruCache<number>(AUTH_CACHE_LOCAL_MAX_ENTRIES);
    for (let i = 0; i < AUTH_CACHE_LOCAL_MAX_ENTRIES + 50; i++) {
      bounded.set(`k-${i}`, i, 60_000);
    }
    expect(bounded.size).toBe(AUTH_CACHE_LOCAL_MAX_ENTRIES);
  });

  // --- Phase 3.1 Security Hardening Regression Tests ---

  it('15. Partial Redis failure: reads succeed while invalidation writes fail', async () => {
    const guardA = new SupabaseAuthGuard(prismaAsService());
    const guardB = new SupabaseAuthGuard(prismaAsService());
    const token = makeJwt({ sub: 'usr-1', session_id: 'sess-1', aal: 'aal1' });

    // Warm Redis cache while Redis is healthy
    await guardA.canActivate(
      makeContext({
        headers: { authorization: `Bearer ${token}` },
        url: '/api/leads',
      }),
    );
    expect(
      sharedRedis.store.has(authCacheKeys.token(hashAuthToken(token))),
    ).toBe(true);

    // Switch Redis to partial failure (reads succeed, writes fail)
    sharedRedis.failMode = 'write-fail';
    const bumped = await bumpUserAuthVersion('usr-1');
    expect(bumped).toBeNull();

    // Redis read still returns the old cached entry, but guardB still enforces authoritative DB
    dbState.users['usr-1'].status = 'SUSPENDED';
    await expect(
      guardB.canActivate(
        makeContext({
          headers: { authorization: `Bearer ${token}` },
          url: '/api/leads',
        }),
      ),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('16. Employee suspension during partial Redis failure is immediately denied', async () => {
    const authA = new SupabaseAuthGuard(prismaAsService());
    const authB = new SupabaseAuthGuard(prismaAsService());
    const tenantB = new TenantGuard(prismaAsService());
    const token = makeJwt({ sub: 'usr-1', session_id: 'sess-1', aal: 'aal1' });

    await authA.canActivate(
      makeContext({
        headers: { authorization: `Bearer ${token}`, 'x-tenant-id': 'ten-a' },
        url: '/api/leads',
      }),
    );

    // Partial Redis failure when Instance A suspends employee
    sharedRedis.failMode = 'write-fail';
    dbState.users['usr-1'].status = 'SUSPENDED';
    await invalidateTokenUserCacheAsync('usr-1');
    await invalidateUserTenantCacheAsync('usr-1');

    const reqB: MockRequest = {
      headers: { authorization: `Bearer ${token}`, 'x-tenant-id': 'ten-a' },
      url: '/api/leads',
    };
    await expect(authB.canActivate(makeContext(reqB))).rejects.toThrow(
      UnauthorizedException,
    );
    await expect(
      tenantB.canActivate(
        makeContext({
          user: { id: 'usr-1' },
          headers: { 'x-tenant-id': 'ten-a' },
        }),
      ),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('17. Session revocation during partial Redis failure is immediately denied', async () => {
    const authA = new SupabaseAuthGuard(prismaAsService());
    const authB = new SupabaseAuthGuard(prismaAsService());
    const token = makeJwt({ sub: 'usr-1', session_id: 'sess-1', aal: 'aal1' });

    await authA.canActivate(
      makeContext({
        headers: { authorization: `Bearer ${token}` },
        url: '/api/leads',
      }),
    );

    sharedRedis.failMode = 'write-fail';
    dbState.sessions['sess-1'].revokedAt = new Date();
    await invalidateSessionCacheAsync('sess-1', 'usr-1');

    await expect(
      authB.canActivate(
        makeContext({
          headers: { authorization: `Bearer ${token}` },
          url: '/api/leads',
        }),
      ),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('18. Permission reduction during partial Redis failure is immediately enforced', async () => {
    const cacheA = new AuthorizationCacheService();
    const cacheB = new AuthorizationCacheService();
    const authzA = new AuthorizationService(prismaAsService(), cacheA);
    const authzB = new AuthorizationService(prismaAsService(), cacheB);

    dbState.permissions['ten-a:usr-1'] = [
      { module: 'Leads:View', hasAccess: true, scope: 'ORGANIZATION' },
      { module: 'Leads:Delete', hasAccess: true, scope: 'ORGANIZATION' },
    ];
    const ctx: UserAuthContext = {
      userId: 'usr-1',
      tenantId: 'ten-a',
      isSuperAdmin: false,
      isOrgOwner: false,
      roleName: 'SALES',
    };
    expect(await authzA.can(ctx, 'Leads:Delete')).toBe(true);

    // Partial Redis failure during permission reduction
    sharedRedis.failMode = 'write-fail';
    dbState.permissions['ten-a:usr-1'] = [
      { module: 'Leads:View', hasAccess: true, scope: 'OWN' },
    ];
    await cacheA.invalidateTenantAsync('ten-a');

    expect(await authzB.can(ctx, 'Leads:Delete')).toBe(false);
  });

  it('19. Super Admin demotion during partial Redis failure is immediately denied', async () => {
    const authA = new SupabaseAuthGuard(prismaAsService());
    const authB = new SupabaseAuthGuard(prismaAsService());
    const superB = new SuperAdminGuard(prismaAsService());
    const aal2Token = makeJwt({
      sub: 'super-1',
      session_id: 'sess-super',
      aal: 'aal2',
    });

    await authA.canActivate(
      makeContext({
        headers: { authorization: `Bearer ${aal2Token}` },
        url: '/api/super-admin/dashboard',
      }),
    );

    sharedRedis.failMode = 'write-fail';
    dbState.users['super-1'].isSuperAdmin = false;
    await invalidateTokenUserCacheAsync('super-1');

    const reqB: MockRequest = {
      headers: { authorization: `Bearer ${aal2Token}` },
      url: '/api/super-admin/dashboard',
    };
    await authB.canActivate(makeContext(reqB));
    await expect(superB.canActivate(makeContext(reqB))).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('20. Tenant suspension during partial Redis failure is immediately denied', async () => {
    const tenantA = new TenantGuard(prismaAsService());
    const tenantB = new TenantGuard(prismaAsService());

    expect(
      await tenantA.canActivate(
        makeContext({
          user: { id: 'usr-1' },
          headers: { 'x-tenant-id': 'ten-a' },
        }),
      ),
    ).toBe(true);

    sharedRedis.failMode = 'write-fail';
    dbState.users['usr-1'].memberships[0].tenant.status = 'SUSPENDED';
    await invalidateTenantAuthCacheAsync('ten-a');

    await expect(
      tenantB.canActivate(
        makeContext({
          user: { id: 'usr-1' },
          headers: { 'x-tenant-id': 'ten-a' },
        }),
      ),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('21. Missing or evicted version counters are never treated as valid (prevents ABA reuse)', async () => {
    const authCache = new AuthorizationCacheService();
    const perms = new Map<string, 'OWN'>([['Leads:View', 'OWN']]);
    await authCache.setPermissionsAsync('ten-a', 'usr-1', perms, false, false);

    // Evict version counter while leaving permission payload in Redis
    sharedRedis.store.delete(authCacheKeys.userVersion('usr-1'));
    expect(await authCache.getPermissionsAsync('ten-a', 'usr-1')).toBeNull();

    // Even if version counter is bumped/recreated after eviction, old cached payload remains invalid
    const newVer = await bumpUserAuthVersion('usr-1');
    expect(newVer).not.toBeNull();
    expect(newVer).toBeGreaterThan(1);
    expect(await authCache.getPermissionsAsync('ten-a', 'usr-1')).toBeNull();
  });

  it('22. Environment namespace separates cache keys across deployments', () => {
    const prevNs = process.env.AUTH_CACHE_NAMESPACE;
    process.env.AUTH_CACHE_NAMESPACE = 'staging-eu';
    expect(getAuthCacheNamespace()).toBe('staging-eu');
    expect(authCacheKeys.token('abc')).toBe('auth:staging-eu:v2:token:abc');

    process.env.AUTH_CACHE_NAMESPACE = 'production-us';
    expect(authCacheKeys.token('abc')).toBe('auth:production-us:v2:token:abc');

    if (prevNs === undefined) {
      delete process.env.AUTH_CACHE_NAMESPACE;
    } else {
      process.env.AUTH_CACHE_NAMESPACE = prevNs;
    }
  });

  it('23. Delayed Redis writes completing after timeout are cleaned up and never leave stale entries', async () => {
    const ver = await bumpUserAuthVersion('usr-1');
    sharedRedis.failMode = 'delayed-write';

    const key = authCacheKeys.token('delayed-token-hash');
    const ok = await setVersionedRedisEntry(
      key,
      { user: { id: 'usr-1' }, expiresAt: Date.now() + 60_000 },
      60,
      ver,
      'usr-1',
    );
    expect(ok).toBe(false);

    // Wait for delayed background write + cleanup delete to settle
    sharedRedis.failMode = 'none';
    await new Promise((r) => setTimeout(r, 1100));
    expect(sharedRedis.store.has(key)).toBe(false);
  });

  it('24. Missing Redis configuration in production disables process-local auth caching', async () => {
    process.env.NODE_ENV = 'production';
    setAuthRedisClientForTest(null);

    const guard = new SupabaseAuthGuard(prismaAsService());
    const authCache = new AuthorizationCacheService();
    const token = makeJwt({ sub: 'usr-1', session_id: 'sess-1', aal: 'aal1' });

    expect(
      await guard.canActivate(
        makeContext({
          headers: { authorization: `Bearer ${token}` },
          url: '/api/leads',
        }),
      ),
    ).toBe(true);
    // Second request in production without Redis MUST NOT hit local cache; must re-verify
    expect(
      await guard.canActivate(
        makeContext({
          headers: { authorization: `Bearer ${token}` },
          url: '/api/leads',
        }),
      ),
    ).toBe(true);
    expect(getClaimsMock).toHaveBeenCalledTimes(2);

    // AuthorizationCacheService must also refuse process-local caching in production
    await authCache.setPermissionsAsync(
      'ten-a',
      'usr-1',
      new Map([['Leads:View', 'OWN']]),
      false,
      false,
    );
    expect(await authCache.getPermissionsAsync('ten-a', 'usr-1')).toBeNull();
  });

  it('25. Concurrent requests during Redis recovery converge safely without stale cache', async () => {
    const guard = new SupabaseAuthGuard(prismaAsService());
    const token = makeJwt({ sub: 'usr-1', session_id: 'sess-1', aal: 'aal1' });

    sharedRedis.failMode = 'error';
    await expect(
      Promise.all([
        guard.canActivate(
          makeContext({
            headers: { authorization: `Bearer ${token}` },
            url: '/api/leads',
          }),
        ),
        guard.canActivate(
          makeContext({
            headers: { authorization: `Bearer ${token}` },
            url: '/api/leads',
          }),
        ),
      ]),
    ).resolves.toEqual([true, true]);

    // Redis recovers
    sharedRedis.failMode = 'none';
    await expect(
      Promise.all([
        guard.canActivate(
          makeContext({
            headers: { authorization: `Bearer ${token}` },
            url: '/api/leads',
          }),
        ),
        guard.canActivate(
          makeContext({
            headers: { authorization: `Bearer ${token}` },
            url: '/api/leads',
          }),
        ),
      ]),
    ).resolves.toEqual([true, true]);
    expect(
      sharedRedis.store.has(authCacheKeys.token(hashAuthToken(token))),
    ).toBe(true);
  });

  it('26. Authoritative DB verification failure fails closed & coalesceInFlight does not retain rejected promises', async () => {
    const guard = new SupabaseAuthGuard(prismaAsService());
    const token = makeJwt({ sub: 'usr-1', session_id: 'sess-1', aal: 'aal1' });

    // Warm Redis cache first
    await guard.canActivate(
      makeContext({
        headers: { authorization: `Bearer ${token}` },
        url: '/api/leads',
      }),
    );

    // Even with warm Redis cache, if authoritative DB verification fails, deny (fail closed)
    mockPrisma.userSession.findUnique.mockRejectedValueOnce(
      new Error('DB timeout'),
    );
    await expect(
      guard.canActivate(
        makeContext({
          headers: { authorization: `Bearer ${token}` },
          url: '/api/leads',
        }),
      ),
    ).rejects.toThrow(UnauthorizedException);

    // coalesceInFlight must remove rejected promises immediately
    await expect(
      coalesceInFlight('failing-key', () => Promise.reject(new Error('boom'))),
    ).rejects.toThrow('boom');
    expect(getInFlightCountForTest()).toBe(0);
  });
});
