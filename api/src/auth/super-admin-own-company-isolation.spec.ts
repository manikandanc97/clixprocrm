import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';
import { TenantContextService } from '../common/context/tenant-context.service';
import { AuthService } from './auth.service';
import {
  getCachedUserProfile,
  invalidateGetMeCache,
  setCachedUserProfile,
} from './auth-profile-cache.util';
import { AuthorizationService } from './authorization/authorization.service';
import { SuperAdminGuard } from './super-admin.guard';
import { TenantGuard, invalidateUserTenantCache } from './tenant.guard';

describe('Super Admin Own-Company CRM Isolation', () => {
  type AuthArgs = ConstructorParameters<typeof AuthService>;
  type AuthzArgs = ConstructorParameters<typeof AuthorizationService>;
  let tenantContext: TenantContextService;
  let tenantGuard: TenantGuard;
  let superAdminGuard: SuperAdminGuard;
  let authService: AuthService;
  let authorizationService: AuthorizationService;
  let mockPrisma: {
    withTenantContext: jest.Mock;
    user: { findUnique: jest.Mock; findFirst: jest.Mock };
    tenantUser: { findFirst: jest.Mock };
    auditLog: { create: jest.Mock };
  };
  let mockAuthCache: {
    getPermissionsAsync: jest.Mock;
    setPermissionsAsync: jest.Mock;
  };

  function createHttpContext(
    user: Record<string, unknown>,
    headers: Record<string, string> = {},
    url = '/api/crm/leads',
  ): ExecutionContext {
    const request: Record<string, unknown> = {
      user,
      headers,
      url,
      originalUrl: url,
      ip: '127.0.0.1',
    };
    return {
      switchToHttp: () => ({
        getRequest: () => request,
      }),
    } as unknown as ExecutionContext;
  }

  beforeEach(() => {
    invalidateUserTenantCache();
    invalidateGetMeCache();
    tenantContext = new TenantContextService();
    mockPrisma = {
      withTenantContext: jest.fn(),
      user: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
      },
      tenantUser: {
        findFirst: jest.fn(),
      },
      auditLog: {
        create: jest.fn().mockResolvedValue({}),
      },
    };
    mockAuthCache = {
      getPermissionsAsync: jest.fn().mockResolvedValue(null),
      setPermissionsAsync: jest.fn().mockResolvedValue(undefined),
    };
    const prismaService = mockPrisma as unknown as PrismaService;
    tenantGuard = new TenantGuard(prismaService, tenantContext);
    superAdminGuard = new SuperAdminGuard(prismaService, tenantContext);
    authService = new AuthService(prismaService, {} as unknown as AuthArgs[1]);
    authorizationService = new AuthorizationService(
      prismaService,
      mockAuthCache as unknown as AuthzArgs[1],
    );
  });

  it('resolves own-company workspace without X-Tenant-Id and clears isSuperAdmin in TenantContextService', async () => {
    const ctx = createHttpContext({
      id: 'sa-user-1',
      email: 'manibct1817@gmail.com',
      aal: 'aal2',
    });

    mockPrisma.withTenantContext.mockImplementation(
      (_opts: unknown, cb: (tx: unknown) => Promise<unknown>) =>
        cb({
          user: {
            findUnique: jest.fn().mockResolvedValue({
              id: 'sa-user-1',
              status: 'ACTIVE',
              isSuperAdmin: true,
              memberships: [
                {
                  tenantId: 'own-company-tenant',
                  isOrgOwner: true,
                  branchId: null,
                  status: 'ACTIVE',
                  role: {
                    id: 'role-admin',
                    name: 'ADMIN',
                    isActive: true,
                    permissions: [{ module: 'Leads', hasAccess: true }],
                  },
                  tenant: {
                    id: 'own-company-tenant',
                    name: 'ClixPro Own Co',
                    status: 'ACTIVE',
                  },
                },
              ],
            }),
          },
        }),
    );

    await tenantContext.run({ isSuperAdmin: false }, async () => {
      const allowed = await tenantGuard.canActivate(ctx);
      expect(allowed).toBe(true);

      const req = ctx.switchToHttp().getRequest<{
        tenantId?: string;
        isSuperAdmin?: boolean;
        isOrgOwner?: boolean;
        userRole?: { name?: string };
      }>();
      expect(req.tenantId).toBe('own-company-tenant');
      expect(req.isSuperAdmin).toBe(false);
      expect(req.isOrgOwner).toBe(true);

      // TenantContextService must NOT have platform super-admin RLS bypass enabled
      expect(tenantContext.isSuperAdmin()).toBe(false);
      expect(tenantContext.getTenantId()).toBe('own-company-tenant');

      // Cross-tenant customer record-ID access must be denied by AuthorizationService
      const crossTenantAllowed = await authorizationService.can(
        {
          userId: 'sa-user-1',
          tenantId: req.tenantId,
          isSuperAdmin: req.isSuperAdmin,
          isOrgOwner: req.isOrgOwner,
          roleName: req.userRole?.name,
        },
        'crm:leads:view',
        { id: 'cust-lead-99', tenantId: 'customer-cosuniq' },
      );
      expect(crossTenantAllowed).toBe(false);

      // Own-company record access is allowed
      const ownAllowed = await authorizationService.can(
        {
          userId: 'sa-user-1',
          tenantId: req.tenantId,
          isSuperAdmin: req.isSuperAdmin,
          isOrgOwner: req.isOrgOwner,
          roleName: req.userRole?.name,
        },
        'crm:leads:view',
        { id: 'own-lead-1', tenantId: 'own-company-tenant' },
      );
      expect(ownAllowed).toBe(true);
    });
  });

  it('rejects Super Admin X-Tenant-Id pointing to a customer organization (Cosuniq / Construction)', async () => {
    const ctx = createHttpContext(
      { id: 'sa-user-1', email: 'manibct1817@gmail.com', aal: 'aal2' },
      { 'x-tenant-id': 'customer-cosuniq' },
    );

    mockPrisma.withTenantContext.mockImplementation(
      (_opts: unknown, cb: (tx: unknown) => Promise<unknown>) =>
        cb({
          user: {
            findUnique: jest.fn().mockResolvedValue({
              id: 'sa-user-1',
              status: 'ACTIVE',
              isSuperAdmin: true,
              memberships: [
                {
                  tenantId: 'own-company-tenant',
                  isOrgOwner: true,
                  branchId: null,
                  status: 'ACTIVE',
                  role: { name: 'ADMIN', isActive: true, permissions: [] },
                  tenant: {
                    id: 'own-company-tenant',
                    name: 'ClixPro Own Co',
                    status: 'ACTIVE',
                  },
                },
              ],
            }),
          },
        }),
    );

    await expect(tenantGuard.canActivate(ctx)).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('preserves SuperAdminGuard platform mode access when AAL2 is satisfied', async () => {
    const ctx = createHttpContext(
      {
        id: 'sa-user-1',
        email: 'manibct1817@gmail.com',
        aal: 'aal2',
        dbUser: { id: 'sa-user-1', isSuperAdmin: true, status: 'ACTIVE' },
      },
      {},
      '/api/super-admin/organizations',
    );

    await tenantContext.run({ isSuperAdmin: false }, async () => {
      const allowed = await superAdminGuard.canActivate(ctx);
      expect(allowed).toBe(true);
      expect(tenantContext.isSuperAdmin()).toBe(true);
    });
  });

  it('AuthService.getMe includes authoritative ownCompanyWorkspace for Super Admin and null when unconfigured', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      id: 'sa-user-1',
      name: 'Mani',
      email: 'manibct1817@gmail.com',
      phone: null,
      avatar: null,
      status: 'ACTIVE',
      mustResetPassword: false,
      isSuperAdmin: true,
    });

    mockPrisma.withTenantContext.mockImplementation(
      (_opts: unknown, cb: (tx: unknown) => Promise<unknown>) =>
        cb({
          tenantUser: {
            findFirst: jest.fn().mockResolvedValue({
              tenantId: 'own-company-tenant',
              isOrgOwner: true,
              role: {
                name: 'ADMIN',
                permissions: [{ hasAccess: true, module: 'Leads' }],
              },
              tenant: {
                name: 'ClixPro Own Co',
                logo: null,
                brandPrimaryColor: '#2563eb',
                status: 'ACTIVE',
              },
            }),
          },
        }),
    );

    const profileWithOwn = await authService.getMe('sa-user-1');
    expect(profileWithOwn.user.isSuperAdmin).toBe(true);
    expect(profileWithOwn.user.ownCompanyWorkspace).toEqual(
      expect.objectContaining({
        tenantId: 'own-company-tenant',
        companyName: 'ClixPro Own Co',
        status: 'ACTIVE',
        role: 'ADMIN',
        isOrgOwner: true,
      }),
    );

    invalidateGetMeCache('sa-user-2');
    mockPrisma.user.findUnique.mockResolvedValue({
      id: 'sa-user-2',
      name: 'Mani',
      email: 'manibct1817@gmail.com',
      phone: null,
      avatar: null,
      status: 'ACTIVE',
      mustResetPassword: false,
      isSuperAdmin: true,
    });
    mockPrisma.withTenantContext.mockImplementation(
      (_opts: unknown, cb: (tx: unknown) => Promise<unknown>) =>
        cb({
          tenantUser: {
            findFirst: jest.fn().mockResolvedValue(null),
          },
        }),
    );

    const profileWithoutOwn = await authService.getMe('sa-user-2');
    expect(profileWithoutOwn.user.isSuperAdmin).toBe(true);
    expect(profileWithoutOwn.user.ownCompanyWorkspace).toBeNull();
  });

  it('preserves regular single-company owner and employee TenantGuard behavior', async () => {
    const employeeCtx = createHttpContext({ id: 'emp-1', aal: 'aal1' }, {});

    mockPrisma.withTenantContext.mockImplementation(
      (_opts: unknown, cb: (tx: unknown) => Promise<unknown>) =>
        cb({
          user: {
            findUnique: jest.fn().mockResolvedValue({
              id: 'emp-1',
              status: 'ACTIVE',
              isSuperAdmin: false,
              memberships: [
                {
                  tenantId: 'tenant-customer-a',
                  isOrgOwner: false,
                  branchId: null,
                  status: 'ACTIVE',
                  role: { name: 'SALES', isActive: true, permissions: [] },
                  tenant: {
                    id: 'tenant-customer-a',
                    name: 'Customer A',
                    status: 'ACTIVE',
                  },
                },
              ],
            }),
          },
        }),
    );

    const allowed = await tenantGuard.canActivate(employeeCtx);
    expect(allowed).toBe(true);
    const req = employeeCtx
      .switchToHttp()
      .getRequest<Record<string, unknown>>();
    expect(req.tenantId).toBe('tenant-customer-a');
    expect(req.isSuperAdmin).toBe(false);
    expect(req.isOrgOwner).toBe(false);
  });

  it('treats stale cached Super Admin profile without ownCompanyWorkspace as cache miss and recomputes', async () => {
    invalidateGetMeCache('sa-stale-1');

    // Seed stale cached Super Admin profile (missing ownCompanyWorkspace property)
    setCachedUserProfile('sa-stale-1:', {
      user: {
        id: 'sa-stale-1',
        name: 'Mani',
        email: 'manibct1817@gmail.com',
        phone: null,
        avatar: null,
        status: 'ACTIVE',
        mustResetPassword: false,
        tenantId: null,
        companyName: 'ClixProCRM Platform',
        role: 'SUPER_ADMIN',
        isSuperAdmin: true,
        permissions: ['*'],
      },
    });

    // Direct cache helper must reject the stale entry
    expect(getCachedUserProfile('sa-stale-1:')).toBeNull();

    mockPrisma.user.findUnique.mockResolvedValue({
      id: 'sa-stale-1',
      name: 'Mani',
      email: 'manibct1817@gmail.com',
      phone: null,
      avatar: null,
      status: 'ACTIVE',
      mustResetPassword: false,
      isSuperAdmin: true,
    });
    mockPrisma.withTenantContext.mockImplementation(
      (_opts: unknown, cb: (tx: unknown) => Promise<unknown>) =>
        cb({
          tenantUser: {
            findFirst: jest.fn().mockResolvedValue({
              tenantId: 'afc0e36c-eebe-4460-8a38-9c1e3814c2e3',
              isOrgOwner: true,
              status: 'ACTIVE',
              role: {
                name: 'ADMIN',
                permissions: [{ module: 'Leads', hasAccess: true }],
              },
              tenant: {
                id: 'afc0e36c-eebe-4460-8a38-9c1e3814c2e3',
                name: 'clixpro',
                logo: null,
                brandPrimaryColor: null,
                status: 'ACTIVE',
              },
            }),
          },
        }),
    );

    const freshProfile = await authService.getMe('sa-stale-1');
    expect(freshProfile.user.isSuperAdmin).toBe(true);
    expect(freshProfile.user.ownCompanyWorkspace).toEqual(
      expect.objectContaining({
        tenantId: 'afc0e36c-eebe-4460-8a38-9c1e3814c2e3',
        companyName: 'clixpro',
        status: 'ACTIVE',
        role: 'ADMIN',
        isOrgOwner: true,
      }),
    );
  });
});
