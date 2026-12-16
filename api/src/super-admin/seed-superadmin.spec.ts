import { PrismaClient } from '@prisma/client';
import { bootstrapSuperAdmin } from '../../scripts/seed-superadmin';

interface MockTargetUser {
  id: string;
  email: string;
  status: string;
  deletedAt: Date | null;
  isSuperAdmin: boolean;
}

interface MockAuditEntry {
  action: string;
  [key: string]: unknown;
}

describe('bootstrapSuperAdmin (seed-superadmin.ts) safety invariants', () => {
  const superAdminId = 'b8272eb8-cf25-456f-bd12-1838bbb7853e';
  const email = 'manibct1817@gmail.com';
  const ownTenantId = 'afc0e36c-eebe-4460-8a38-9c1e3814c2e3';
  const ownMembershipId = '65a5189e-9c36-458d-ab61-795dc747e02a';

  function createMockPrisma(overrides?: {
    authRows?: Array<Record<string, unknown>>;
    mfaRows?: Array<{ has_verified_factor: boolean }>;
    mappedUser?: Record<string, unknown> | null;
    activeMemberships?: Array<Record<string, unknown>>;
    targetUser?: MockTargetUser | null;
    secondaryAdmins?: Array<Record<string, unknown>>;
  }) {
    const state = {
      userIsSuperAdmin: overrides?.targetUser?.isSuperAdmin ?? false,
      secondaryDemoted: false,
      auditLogs: [] as MockAuditEntry[],
    };

    const tx = {
      tenantUser: {
        findMany: jest.fn().mockResolvedValue(
          overrides?.activeMemberships ?? [
            {
              id: ownMembershipId,
              tenantId: ownTenantId,
              isOrgOwner: true,
              tenant: {
                id: ownTenantId,
                name: 'clixpro',
                slug: 'clixpro',
                status: 'ACTIVE',
                type: 'CUSTOMER',
                isPlatformTenant: false,
              },
            },
          ],
        ),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
      },
      tenant: {
        update: jest.fn(),
        updateMany: jest.fn(),
      },
      user: {
        findUnique: jest.fn().mockImplementation(() =>
          Promise.resolve(
            overrides && 'targetUser' in overrides
              ? overrides.targetUser
                ? {
                    ...overrides.targetUser,
                    isSuperAdmin: state.userIsSuperAdmin,
                  }
                : null
              : {
                  id: superAdminId,
                  email,
                  status: 'ACTIVE',
                  deletedAt: null,
                  isSuperAdmin: state.userIsSuperAdmin,
                },
          ),
        ),
        findMany: jest.fn().mockResolvedValue(overrides?.secondaryAdmins ?? []),
        create: jest.fn().mockResolvedValue({ id: superAdminId }),
        update: jest
          .fn()
          .mockImplementation(
            ({
              where,
              data,
            }: {
              where: { id: string };
              data: { isSuperAdmin?: boolean };
            }) => {
              if (
                where.id === superAdminId &&
                typeof data.isSuperAdmin === 'boolean'
              ) {
                state.userIsSuperAdmin = data.isSuperAdmin;
              } else if (
                typeof data.isSuperAdmin === 'boolean' &&
                !data.isSuperAdmin
              ) {
                state.secondaryDemoted = true;
              }
              return Promise.resolve({ id: where.id, ...data });
            },
          ),
      },
      auditLog: {
        create: jest
          .fn()
          .mockImplementation(({ data }: { data: MockAuditEntry }) => {
            state.auditLogs.push(data);
            return Promise.resolve({
              id: `audit-${state.auditLogs.length}`,
              ...data,
            });
          }),
      },
      $executeRawUnsafe: jest.fn().mockResolvedValue(1),
    };

    const prisma = {
      $queryRawUnsafe: jest.fn().mockImplementation((sql: string) => {
        if (sql.includes('FROM auth.users')) {
          return Promise.resolve(
            overrides?.authRows ?? [
              {
                id: superAdminId,
                email,
                email_confirmed_at: new Date('2026-08-19T08:36:29.000Z'),
                raw_app_meta_data: {
                  provider: 'google',
                  providers: ['google'],
                },
              },
            ],
          );
        }
        if (sql.includes('FROM auth.mfa_factors')) {
          return Promise.resolve(
            overrides?.mfaRows ?? [{ has_verified_factor: true }],
          );
        }
        return Promise.resolve([]);
      }),
      user: {
        findFirst: jest.fn().mockResolvedValue(
          overrides && 'mappedUser' in overrides
            ? overrides.mappedUser
            : {
                id: superAdminId,
                email,
                status: 'ACTIVE',
                deletedAt: null,
              },
        ),
        findMany: jest.fn().mockImplementation(() =>
          Promise.resolve([
            {
              id: superAdminId,
              email,
              name: 'Manii',
              status: 'ACTIVE',
              isSuperAdmin: state.userIsSuperAdmin,
            },
          ]),
        ),
      },
      $transaction: jest
        .fn()
        .mockImplementation(
          async <T>(cb: (client: typeof tx) => Promise<T>): Promise<T> =>
            cb(tx),
        ),
    };

    return { prisma: prisma as unknown as PrismaClient, tx, state };
  }

  it('preserves own-company membership, ownership, and workspace status without granting arbitrary memberships', async () => {
    const { prisma, tx, state } = createMockPrisma();

    const result = await bootstrapSuperAdmin(prisma, {
      canonicalEmail: email,
      log: () => {},
    });

    expect(result.superAdminUserId).toBe(superAdminId);
    expect(result.preservedMembership).toEqual({
      tenantId: ownTenantId,
      tenantSlug: 'clixpro',
      isOrgOwner: true,
    });
    expect(result.alreadyDesignated).toBe(false);

    // Must NEVER deactivate memberships, remove ownership, archive tenant, or create new memberships
    expect(tx.tenantUser.updateMany).not.toHaveBeenCalled();
    expect(tx.tenantUser.update).not.toHaveBeenCalled();
    expect(tx.tenantUser.create).not.toHaveBeenCalled();
    expect(tx.tenant.update).not.toHaveBeenCalled();
    expect(tx.tenant.updateMany).not.toHaveBeenCalled();
    expect(state.userIsSuperAdmin).toBe(true);
    expect(state.auditLogs.map((a) => a.action)).toEqual([
      'SUPER_ADMIN_DESIGNATED',
    ]);
  });

  it('enforces single-active-company constraint if multiple active memberships exist', async () => {
    const { prisma, tx } = createMockPrisma({
      activeMemberships: [
        {
          id: ownMembershipId,
          tenantId: ownTenantId,
          isOrgOwner: true,
          tenant: {
            id: ownTenantId,
            name: 'clixpro',
            slug: 'clixpro',
            status: 'ACTIVE',
            type: 'CUSTOMER',
            isPlatformTenant: false,
          },
        },
        {
          id: 'other-tu',
          tenantId: 'other-tenant',
          isOrgOwner: false,
          tenant: {
            id: 'other-tenant',
            name: 'Other',
            slug: 'other',
            status: 'ACTIVE',
            type: 'CUSTOMER',
            isPlatformTenant: false,
          },
        },
      ],
    });

    await expect(
      bootstrapSuperAdmin(prisma, { canonicalEmail: email, log: () => {} }),
    ).rejects.toThrow('single-active-company constraint violated');

    expect(tx.user.update).not.toHaveBeenCalled();
  });

  it('demotes secondary super admins to preserve sole platform administrator invariant', async () => {
    const { prisma, state } = createMockPrisma({
      secondaryAdmins: [
        {
          id: 'old-admin-id',
          email: 'old-admin@clixprocrm.com',
          isSuperAdmin: true,
        },
      ],
    });

    const result = await bootstrapSuperAdmin(prisma, {
      canonicalEmail: email,
      log: () => {},
    });

    expect(result.demotedCount).toBe(1);
    expect(state.secondaryDemoted).toBe(true);
    expect(state.auditLogs.map((a) => a.action)).toEqual([
      'SUPER_ADMIN_REVOKED',
      'SUPER_ADMIN_DESIGNATED',
    ]);
  });

  it('requires Google OAuth provider and verified MFA factor', async () => {
    const nonGoogle = createMockPrisma({
      authRows: [
        {
          id: superAdminId,
          email,
          email_confirmed_at: new Date(),
          raw_app_meta_data: { provider: 'email', providers: ['email'] },
        },
      ],
    });
    await expect(
      bootstrapSuperAdmin(nonGoogle.prisma, {
        canonicalEmail: email,
        log: () => {},
      }),
    ).rejects.toThrow('verified Google OAuth identity');

    const noMfa = createMockPrisma({
      mfaRows: [{ has_verified_factor: false }],
    });
    await expect(
      bootstrapSuperAdmin(noMfa.prisma, {
        canonicalEmail: email,
        log: () => {},
      }),
    ).rejects.toThrow('enroll and verify MFA');
  });

  it('is idempotent on repeated execution when already designated', async () => {
    const { prisma, tx, state } = createMockPrisma({
      targetUser: {
        id: superAdminId,
        email,
        status: 'ACTIVE',
        deletedAt: null,
        isSuperAdmin: true,
      },
    });

    const first = await bootstrapSuperAdmin(prisma, {
      canonicalEmail: email,
      log: () => {},
    });
    const second = await bootstrapSuperAdmin(prisma, {
      canonicalEmail: email,
      log: () => {},
    });

    expect(first.alreadyDesignated).toBe(true);
    expect(second.alreadyDesignated).toBe(true);
    expect(tx.user.update).not.toHaveBeenCalled();
    expect(state.auditLogs).toHaveLength(0);
    expect(tx.tenantUser.updateMany).not.toHaveBeenCalled();
  });
});
