import {
  ExecutionContext,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import { AuditLoggerService } from '../common/audit/audit-logger.service';
import type { RequestWithContext } from '../common/types/request.types';
import {
  assertAuthenticatedRequest,
  assertTenantRequest,
} from '../common/types/request.types';
import { PrismaService } from '../prisma/prisma.service';
import { BrandingService } from '../workspace/services/branding.service';
import { AuthService } from './auth.service';
import { AuthorizationCacheService } from './authorization/authorization-cache.service';
import { AuthorizationService } from './authorization/authorization.service';
import { validateVerifiedJwtClaims } from './jwt-verifier.util';
import { evaluatePlatformRestrictions } from './supabase-guard-session.helper';
import { SupabaseAuthGuard } from './supabase.guard';
import { TenantGuard } from './tenant.guard';

function makeExecutionContext(req: RequestWithContext): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: <T = RequestWithContext>() => req as unknown as T,
      getResponse: <T = unknown>() => ({}) as T,
      getNext: <T = unknown>() => ({}) as T,
    }),
    getClass: <T = unknown>() => Object as unknown as T,
    getHandler: () => () => undefined,
    getArgs: <T extends unknown[] = unknown[]>() => [] as unknown as T,
    getArgByIndex: <T = unknown>() => undefined as T,
    switchToRpc: () => ({
      getData: <T = unknown>() => undefined as T,
      getContext: <T = unknown>() => undefined as T,
    }),
    switchToWs: () => ({
      getData: <T = unknown>() => undefined as T,
      getClient: <T = unknown>() => undefined as T,
      getPattern: () => '',
    }),
    getType: <TContext extends string = 'http'>() => 'http' as TContext,
  };
}

describe('Phase 12.2 Security & Type Safety Regression Suite', () => {
  it('fails closed on missing authentication and tenant context', async () => {
    const emptyReq = { headers: {} } as RequestWithContext;
    expect(() => assertAuthenticatedRequest(emptyReq)).toThrow(
      UnauthorizedException,
    );
    expect(() => assertTenantRequest(emptyReq)).toThrow(UnauthorizedException);

    const authOnlyReq = {
      headers: {},
      user: {
        id: 'usr-1',
        app_metadata: {},
        user_metadata: {},
        aud: 'authenticated',
        created_at: '',
      },
    } as RequestWithContext;
    expect(() => assertTenantRequest(authOnlyReq)).toThrow(ForbiddenException);

    const guard = new SupabaseAuthGuard();
    await expect(
      guard.canActivate(makeExecutionContext(emptyReq)),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('rejects invalid JWT claims (missing sub or wrong issuer/audience)', () => {
    expect(() =>
      validateVerifiedJwtClaims(
        { aud: 'authenticated', exp: Math.floor(Date.now() / 1000) + 300 },
        { expectedIssuer: 'https://example.supabase.co/auth/v1' },
      ),
    ).toThrow();
  });

  it('blocks missing tenant context in TenantGuard when user is not Super Admin', async () => {
    const mockTx = {
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'usr-no-tenant',
          isSuperAdmin: false,
          status: 'ACTIVE',
          memberships: [],
        }),
      },
    };
    const mockPrisma = {
      withTenantContext: jest
        .fn()
        .mockImplementation(
          (
            _ctx: { userId?: string },
            cb: (tx: typeof mockTx) => Promise<unknown>,
          ) => cb(mockTx),
        ),
    } as unknown as PrismaService;
    const tenantGuard = new TenantGuard(mockPrisma);
    const req = {
      headers: {},
      user: {
        id: 'usr-no-tenant',
        app_metadata: {},
        user_metadata: {},
        aud: 'authenticated',
        created_at: '',
      },
    } as RequestWithContext;

    await expect(
      tenantGuard.canActivate(makeExecutionContext(req)),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('enforces emergency lockdown AAL2 restriction and blocks suspended users', async () => {
    expect(() =>
      evaluatePlatformRestrictions(
        { emergencyMode: true },
        null,
        { isSuperAdmin: true, aal: 'aal1' },
        '/api/v1/super-admin/dashboard',
      ),
    ).toThrow(ForbiddenException);

    const mockPrisma = {
      user: {
        findUnique: jest
          .fn()
          .mockResolvedValueOnce({ id: 'usr-susp', isSuperAdmin: false })
          .mockResolvedValueOnce({
            id: 'usr-susp',
            status: 'SUSPENDED',
            isSuperAdmin: false,
            memberships: [],
          }),
      },
    } as unknown as PrismaService;
    const authService = new AuthService(mockPrisma, {} as BrandingService);
    await expect(authService.getMe('usr-susp')).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('denies cross-tenant access and enforces OWN DataScope when permissions are missing or scoped', async () => {
    const mockPrisma = {
      withTenantContext: jest.fn(
        async (
          _ctx: { tenantId?: string },
          cb: (tx: unknown) => Promise<unknown>,
        ) =>
          cb({
            tenantUser: {
              findFirst: jest.fn().mockResolvedValue({
                isOrgOwner: false,
                role: {
                  isActive: true,
                  name: 'SALES',
                  permissions: [
                    { module: 'leads', hasAccess: true, scope: 'OWN' },
                  ],
                },
              }),
            },
          }),
      ),
      recordShare: { findFirst: jest.fn().mockResolvedValue(null) },
    } as unknown as PrismaService;
    const authzService = new AuthorizationService(
      mockPrisma,
      new AuthorizationCacheService(),
    );

    const crossTenantAllowed = await authzService.can(
      { userId: 'usr-1', tenantId: 'tenant-a' },
      'crm:leads:view',
      { id: 'lead-1', tenantId: 'tenant-b', ownerId: 'usr-1' },
    );
    expect(crossTenantAllowed).toBe(false);

    const ownAllowed = await authzService.can(
      { userId: 'usr-1', tenantId: 'tenant-a' },
      'crm:leads:view',
      { id: 'lead-1', tenantId: 'tenant-a', ownerId: 'usr-1' },
    );
    expect(ownAllowed).toBe(true);

    const otherOwnerDenied = await authzService.can(
      { userId: 'usr-1', tenantId: 'tenant-a' },
      'crm:leads:view',
      { id: 'lead-2', tenantId: 'tenant-a', ownerId: 'usr-2' },
    );
    expect(otherOwnerDenied).toBe(false);
  });

  it('serializes audit logs cleanly with null/undefined details and verifies hash chain', async () => {
    const stored: Array<Record<string, unknown>> = [];
    const mockTx = {
      $executeRawUnsafe: jest.fn().mockResolvedValue(1),
      auditLog: {
        findFirst: jest.fn().mockImplementation(() => {
          return Promise.resolve(stored[stored.length - 1] || null);
        }),
        create: jest
          .fn()
          .mockImplementation(({ data }: { data: Record<string, unknown> }) => {
            const row = { ...data };
            stored.push(row);
            return Promise.resolve(row);
          }),
      },
    };
    const mockPrisma = {
      $transaction: jest
        .fn()
        .mockImplementation((cb: (tx: typeof mockTx) => Promise<unknown>) =>
          cb(mockTx),
        ),
      auditLog: {
        findMany: jest.fn().mockImplementation(() => Promise.resolve(stored)),
      },
    } as unknown as PrismaService;

    const auditLogger = new AuditLoggerService(mockPrisma);
    const first = await auditLogger.log({
      tenantId: 'tenant-audit-1',
      userId: 'usr-1',
      action: 'LOGIN_SUCCESS',
      details: null,
    });
    const second = await auditLogger.log({
      tenantId: 'tenant-audit-1',
      userId: 'usr-1',
      action: 'SETTINGS_UPDATED',
      details: { action: 'update', password: 'must-be-stripped' },
    });

    expect(first.details).toBeUndefined();
    expect(second.details).toEqual({ action: 'update' });

    const verification = await auditLogger.verifyAuditChain('tenant-audit-1');
    expect(verification.valid).toBe(true);
    expect(verification.checkedRecords).toBe(2);
  });
});
