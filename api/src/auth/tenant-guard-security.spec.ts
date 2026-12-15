import {
  ExecutionContext,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import { TenantGuard, invalidateUserTenantCache } from './tenant.guard';

describe('TenantGuard Security (Phase 1)', () => {
  let tenantGuard: TenantGuard;
  let mockPrisma: any;
  let mockTenantContext: any;

  function createMockContext(
    user: any,
    headers: Record<string, any> = {},
  ): ExecutionContext {
    const request: any = { user, headers };
    return {
      switchToHttp: () => ({
        getRequest: () => request,
      }),
    } as any;
  }

  beforeEach(() => {
    mockTenantContext = {
      setContext: jest.fn(),
    };
    mockPrisma = {
      withTenantContext: jest.fn(),
    };
    tenantGuard = new TenantGuard(mockPrisma, mockTenantContext);
    invalidateUserTenantCache();
  });

  it('allows authorized tenant access when x-tenant-id matches an active membership', async () => {
    const context = createMockContext(
      { id: 'user-1' },
      { 'x-tenant-id': 'tenant-b' },
    );

    mockPrisma.withTenantContext.mockImplementation(async (ctx: any, cb: any) =>
      cb({
        user: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'user-1',
            status: 'ACTIVE',
            isSuperAdmin: false,
            memberships: [
              {
                tenantId: 'tenant-a',
                isOrgOwner: false,
                branchId: null,
                status: 'ACTIVE',
                role: { name: 'SALES', isActive: true, permissions: [] },
                tenant: { id: 'tenant-a', name: 'A', status: 'ACTIVE' },
              },
              {
                tenantId: 'tenant-b',
                isOrgOwner: true,
                branchId: 'branch-1',
                status: 'ACTIVE',
                role: { name: 'ADMIN', isActive: true, permissions: [] },
                tenant: { id: 'tenant-b', name: 'B', status: 'ACTIVE' },
              },
            ],
          }),
        },
      }),
    );

    const allowed = await tenantGuard.canActivate(context);
    expect(allowed).toBe(true);

    const req = context.switchToHttp().getRequest();
    expect(req.tenantId).toBe('tenant-b');
    expect(req.isOrgOwner).toBe(true);
    expect(req.isSuperAdmin).toBe(false);
    expect(mockPrisma.withTenantContext).toHaveBeenCalledWith(
      { userId: 'user-1' },
      expect.any(Function),
    );
    expect(mockTenantContext.setContext).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        tenantId: 'tenant-b',
        isSuperAdmin: false,
        isOrgOwner: true,
        branchId: 'branch-1',
      }),
    );
  });

  it('preserves valid default tenant selection when x-tenant-id is not supplied', async () => {
    const context = createMockContext({ id: 'user-1' }, {});

    mockPrisma.withTenantContext.mockImplementation(async (ctx: any, cb: any) =>
      cb({
        user: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'user-1',
            status: 'ACTIVE',
            isSuperAdmin: false,
            memberships: [
              {
                tenantId: 'tenant-default',
                isOrgOwner: false,
                branchId: null,
                status: 'ACTIVE',
                role: { name: 'EMPLOYEE', isActive: true, permissions: [] },
                tenant: {
                  id: 'tenant-default',
                  name: 'Default',
                  status: 'ACTIVE',
                },
              },
            ],
          }),
        },
      }),
    );

    const allowed = await tenantGuard.canActivate(context);
    expect(allowed).toBe(true);
    expect(context.switchToHttp().getRequest().tenantId).toBe('tenant-default');
  });

  it('rejects explicitly supplied unauthorized x-tenant-id with HTTP 403 instead of falling back', async () => {
    const context = createMockContext(
      { id: 'user-1' },
      { 'x-tenant-id': 'tenant-unauthorized' },
    );

    mockPrisma.withTenantContext.mockImplementation(async (ctx: any, cb: any) =>
      cb({
        user: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'user-1',
            status: 'ACTIVE',
            isSuperAdmin: false,
            memberships: [
              {
                tenantId: 'tenant-a',
                isOrgOwner: false,
                branchId: null,
                status: 'ACTIVE',
                role: { name: 'SALES', isActive: true, permissions: [] },
                tenant: { id: 'tenant-a', name: 'A', status: 'ACTIVE' },
              },
            ],
          }),
        },
      }),
    );

    await expect(tenantGuard.canActivate(context)).rejects.toThrow(
      ForbiddenException,
    );
    expect(mockTenantContext.setContext).not.toHaveBeenCalled();
  });

  it('rejects empty or malformed x-tenant-id headers with HTTP 403', async () => {
    const emptyCtx = createMockContext(
      { id: 'user-1' },
      { 'x-tenant-id': '   ' },
    );
    await expect(tenantGuard.canActivate(emptyCtx)).rejects.toThrow(
      ForbiddenException,
    );

    const multiCtx = createMockContext(
      { id: 'user-1' },
      { 'x-tenant-id': ['tenant-a', 'tenant-b'] },
    );
    await expect(tenantGuard.canActivate(multiCtx)).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('rejects inactive Super Admin even if request.user.isSuperAdmin is set', async () => {
    const context = createMockContext(
      { id: 'sa-1', isSuperAdmin: true, dbUser: { isSuperAdmin: true } },
      {},
    );

    mockPrisma.withTenantContext.mockImplementation(async (ctx: any, cb: any) =>
      cb({
        user: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'sa-1',
            status: 'INACTIVE',
            isSuperAdmin: true,
            memberships: [],
          }),
        },
      }),
    );

    await expect(tenantGuard.canActivate(context)).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('rejects Super Admin supplying an invalid/non-existent x-tenant-id with HTTP 403', async () => {
    const context = createMockContext(
      { id: 'sa-1', isSuperAdmin: true },
      { 'x-tenant-id': 'non-existent-tenant' },
    );

    mockPrisma.withTenantContext.mockImplementation(
      async (ctx: any, cb: any) => {
        if (ctx.userId) {
          return cb({
            user: {
              findUnique: jest.fn().mockResolvedValue({
                id: 'sa-1',
                status: 'ACTIVE',
                isSuperAdmin: true,
                memberships: [],
              }),
            },
          });
        }
        return cb({
          tenant: {
            findFirst: jest.fn().mockResolvedValue(null),
          },
        });
      },
    );

    await expect(tenantGuard.canActivate(context)).rejects.toThrow(
      ForbiddenException,
    );
    expect(mockTenantContext.setContext).not.toHaveBeenCalled();
  });

  it('sets tenantContext for verified Super Admin with valid x-tenant-id', async () => {
    const context = createMockContext(
      { id: 'sa-1', isSuperAdmin: true },
      { 'x-tenant-id': 'tenant-target' },
    );

    mockPrisma.withTenantContext.mockImplementation(
      async (ctx: any, cb: any) => {
        if (ctx.userId) {
          return cb({
            user: {
              findUnique: jest.fn().mockResolvedValue({
                id: 'sa-1',
                status: 'ACTIVE',
                isSuperAdmin: true,
                memberships: [],
              }),
            },
          });
        }
        return cb({
          tenant: {
            findFirst: jest.fn().mockResolvedValue({ id: 'tenant-target' }),
          },
        });
      },
    );

    const allowed = await tenantGuard.canActivate(context);
    expect(allowed).toBe(true);
    expect(mockTenantContext.setContext).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'sa-1',
        tenantId: 'tenant-target',
        isSuperAdmin: true,
      }),
    );
  });
});
