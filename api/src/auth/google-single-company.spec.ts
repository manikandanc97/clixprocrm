import { ConflictException, ForbiddenException } from '@nestjs/common';
import { createHash } from 'crypto';
import type { PrismaService } from '../prisma/prisma.service';
import type { PublicRequest } from '../common/types/request.types';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';

describe('Google-Only Auth, Single-Company Membership & Invitations', () => {
  type AuthArgs = ConstructorParameters<typeof AuthService>;
  type CtrlArgs = ConstructorParameters<typeof AuthController>;
  let mockPrisma: {
    user: {
      findUnique: jest.Mock;
      findFirst: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
    };
    tenant: {
      findUnique: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
    };
    role: { create: jest.Mock };
    rolePermission: { createMany: jest.Mock };
    tenantUser: { findUnique: jest.Mock; create: jest.Mock; update: jest.Mock };
    invitation: {
      findMany: jest.Mock;
      findFirst: jest.Mock;
      findUnique: jest.Mock;
      updateMany: jest.Mock;
    };
    platformConfig: { findUnique: jest.Mock };
    auditLog: { create: jest.Mock };
    withTenantContext: jest.Mock;
  };
  let mockBranding: { processAndUploadLogo: jest.Mock };
  let authService: AuthService;
  let authController: AuthController;

  beforeEach(() => {
    mockPrisma = {
      user: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
      tenant: {
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
      role: {
        create: jest
          .fn()
          .mockImplementation(
            ({ data }: { data: { name: string } & Record<string, unknown> }) =>
              Promise.resolve({ id: `role-${data.name}`, ...data }),
          ),
      },
      rolePermission: {
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      tenantUser: {
        findUnique: jest.fn(),
        create: jest.fn().mockResolvedValue({ id: 'tu-1' }),
        update: jest.fn().mockResolvedValue({ id: 'tu-1' }),
      },
      invitation: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn(),
        updateMany: jest.fn(),
      },
      platformConfig: {
        findUnique: jest.fn().mockResolvedValue(null),
      },
      auditLog: {
        create: jest.fn().mockResolvedValue({ id: 'audit-1' }),
      },
      withTenantContext: jest
        .fn()
        .mockImplementation(
          (_ctx: unknown, cb: (tx: typeof mockPrisma) => unknown) =>
            cb(mockPrisma),
        ),
    };

    mockBranding = {
      processAndUploadLogo: jest.fn(),
    };

    authService = new AuthService(
      mockPrisma as unknown as PrismaService,
      mockBranding as unknown as AuthArgs[1],
    );
    authController = new AuthController(
      authService,
      {} as unknown as CtrlArgs[1],
    );
  });

  it('rejects password endpoints when ENFORCE_GOOGLE_ONLY_AUTH=true', async () => {
    const prev = process.env.ENFORCE_GOOGLE_ONLY_AUTH;
    process.env.ENFORCE_GOOGLE_ONLY_AUTH = 'true';
    try {
      await expect(
        authController.loginRateLimit({ headers: {} } as PublicRequest, {
          email: 'a@b.com',
        }),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        authController.registerRateLimit({ headers: {} } as PublicRequest),
      ).rejects.toThrow(ForbiddenException);
    } finally {
      process.env.ENFORCE_GOOGLE_ONLY_AUTH = prev;
    }
  });

  it('rejects invalid X-Tenant-Id in getMe instead of falling back', async () => {
    mockPrisma.user.findUnique
      .mockResolvedValueOnce({
        id: 'u-1',
        name: 'Alice',
        email: 'alice@gmail.com',
        status: 'ACTIVE',
        isSuperAdmin: false,
      })
      .mockResolvedValueOnce({
        id: 'u-1',
        name: 'Alice',
        email: 'alice@gmail.com',
        status: 'ACTIVE',
        isSuperAdmin: false,
        memberships: [
          {
            tenantId: 'tenant-1',
            isOrgOwner: true,
            status: 'ACTIVE',
            role: { id: 'r-1', name: 'Company Owner', permissions: [] },
            tenant: { id: 'tenant-1', name: 'Acme', status: 'ACTIVE' },
          },
        ],
      });

    await expect(
      authService.getMe('u-1', 'tenant-other', 'alice@gmail.com', {
        email_confirmed_at: new Date().toISOString(),
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('throws INVITATION_REQUIRED in getMe when user has a pending invitation', async () => {
    mockPrisma.user.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);
    mockPrisma.user.findFirst.mockResolvedValueOnce(null);
    mockPrisma.invitation.findMany.mockResolvedValueOnce([{ id: 'inv-1' }]);

    await expect(
      authService.getMe('u-2', undefined, 'dev@gmail.com', {
        email_confirmed_at: new Date().toISOString(),
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('assigns isOrgOwner=true and seeds standard roles on company onboarding', async () => {
    mockPrisma.user.findUnique
      .mockResolvedValueOnce(null) // initial lookup
      .mockResolvedValueOnce(null); // inside tx
    mockPrisma.user.findFirst.mockResolvedValueOnce(null);
    mockPrisma.invitation.findFirst.mockResolvedValueOnce(null);
    mockPrisma.tenant.findUnique.mockResolvedValueOnce(null);
    mockPrisma.tenant.create.mockResolvedValueOnce({
      id: 'tenant-new',
      name: 'Orbit Labs',
      slug: 'orbit-labs',
    });
    mockPrisma.user.create.mockResolvedValueOnce({
      id: 'u-owner',
      name: 'Owner',
      email: 'owner@gmail.com',
    });

    await authService.register(
      {
        userId: 'u-owner',
        name: 'Owner',
        email: 'owner@gmail.com',
        companyName: 'Orbit Labs',
      },
      {},
    );

    expect(mockPrisma.tenantUser.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          tenantId: 'tenant-new',
          userId: 'u-owner',
          isOrgOwner: true,
          status: 'ACTIVE',
        }) as unknown,
      }),
    );
    expect(mockPrisma.role.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ name: 'Developer' }) as unknown,
      }),
    );
    expect(mockPrisma.role.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ name: 'UI/UX Designer' }) as unknown,
      }),
    );
    expect(mockPrisma.role.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ name: 'Digital Marketer' }) as unknown,
      }),
    );
  });

  it('rejects second company creation for existing active member', async () => {
    mockPrisma.user.findUnique.mockResolvedValueOnce({
      id: 'u-1',
      isSuperAdmin: false,
      memberships: [{ tenantId: 'tenant-1', status: 'ACTIVE' }],
    });

    await expect(
      authService.register(
        {
          userId: 'u-1',
          name: 'User',
          email: 'user@gmail.com',
          companyName: 'Second Co',
        },
        {},
      ),
    ).rejects.toThrow(ConflictException);
  });

  it('rejects invitation acceptance with wrong Google account', async () => {
    const rawToken = 'secret-token-123';
    const tokenHash = createHash('sha256').update(rawToken).digest('hex');
    mockPrisma.invitation.findUnique.mockResolvedValueOnce({
      id: 'inv-1',
      tenantId: 'tenant-1',
      email: 'dev@gmail.com',
      roleId: 'role-dev',
      token: tokenHash,
      status: 'PENDING',
      revokedAt: null,
      expiresAt: new Date(Date.now() + 86400000),
      tenant: { id: 'tenant-1', name: 'Orbit', status: 'ACTIVE' },
      role: { id: 'role-dev', name: 'Developer' },
    });

    await expect(
      authService.acceptInvitation({
        userId: 'u-wrong',
        email: 'wrong@gmail.com',
        token: rawToken,
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('accepts invitation atomically and rejects concurrent reuse', async () => {
    const rawToken = 'valid-token-456';
    const tokenHash = createHash('sha256').update(rawToken).digest('hex');
    mockPrisma.invitation.findUnique.mockResolvedValue({
      id: 'inv-2',
      tenantId: 'tenant-1',
      email: 'designer@gmail.com',
      name: 'Maya',
      roleId: 'role-designer',
      designation: 'Lead Designer',
      dataScope: 'OWN',
      token: tokenHash,
      status: 'PENDING',
      revokedAt: null,
      expiresAt: new Date(Date.now() + 86400000),
      tenant: { id: 'tenant-1', name: 'Orbit', status: 'ACTIVE' },
      role: { id: 'role-designer', name: 'UI/UX Designer' },
    });
    mockPrisma.user.findUnique.mockResolvedValueOnce({
      id: 'u-maya',
      email: 'designer@gmail.com',
      status: 'ACTIVE',
      isSuperAdmin: false,
      memberships: [],
    });
    mockPrisma.invitation.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    mockPrisma.tenantUser.findUnique.mockResolvedValueOnce(null);

    const res = await authService.acceptInvitation({
      userId: 'u-maya',
      email: 'designer@gmail.com',
      token: rawToken,
    });
    expect(res.tenantId).toBe('tenant-1');
    expect(mockPrisma.tenantUser.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          tenantId: 'tenant-1',
          userId: 'u-maya',
          roleId: 'role-designer',
          designation: 'Lead Designer',
          isOrgOwner: false,
          status: 'ACTIVE',
        }) as unknown,
      }),
    );

    // Concurrent second attempt fails because updateMany count === 0
    mockPrisma.user.findUnique.mockResolvedValueOnce({
      id: 'u-maya',
      email: 'designer@gmail.com',
      status: 'ACTIVE',
      isSuperAdmin: false,
      memberships: [],
    });
    await expect(
      authService.acceptInvitation({
        userId: 'u-maya',
        email: 'designer@gmail.com',
        token: rawToken,
      }),
    ).rejects.toThrow(ConflictException);
  });
});
