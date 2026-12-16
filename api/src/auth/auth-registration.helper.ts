import { ConflictException, ForbiddenException, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as crypto from 'crypto';
import {
  ROLE_DISPLAY_NAMES,
  SYSTEM_ROLE_PERMISSIONS,
} from '../common/role-permissions.constants';
import { PrismaService } from '../prisma/prisma.service';
import { BrandingService } from '../workspace/services/branding.service';
import { invalidateGetMeCacheAsync } from './auth-profile-cache.util';
import { invalidateUserTenantCacheAsync } from './tenant.guard';

interface RoleSeedDefinition {
  key: string;
  name: string;
  priority: number;
  scope: 'ORGANIZATION' | 'TEAM' | 'OWN';
}

const DEFAULT_WORKSPACE_ROLES: RoleSeedDefinition[] = [
  {
    key: 'COMPANY_OWNER',
    name: ROLE_DISPLAY_NAMES.COMPANY_OWNER || 'Company Owner',
    priority: 100,
    scope: 'ORGANIZATION',
  },
  { key: 'ADMIN', name: 'ADMIN', priority: 90, scope: 'ORGANIZATION' },
  { key: 'MANAGER', name: 'MANAGER', priority: 70, scope: 'TEAM' },
  {
    key: 'DEVELOPER',
    name: ROLE_DISPLAY_NAMES.DEVELOPER || 'Developer',
    priority: 50,
    scope: 'OWN',
  },
  {
    key: 'UI_UX_DESIGNER',
    name: ROLE_DISPLAY_NAMES.UI_UX_DESIGNER || 'UI/UX Designer',
    priority: 50,
    scope: 'OWN',
  },
  {
    key: 'DIGITAL_MARKETER',
    name: ROLE_DISPLAY_NAMES.DIGITAL_MARKETER || 'Digital Marketer',
    priority: 50,
    scope: 'TEAM',
  },
  {
    key: 'SALES_EXECUTIVE',
    name: ROLE_DISPLAY_NAMES.SALES_EXECUTIVE || 'Sales Executive',
    priority: 50,
    scope: 'OWN',
  },
  {
    key: 'ACCOUNTANT',
    name: ROLE_DISPLAY_NAMES.ACCOUNTANT || 'Accountant',
    priority: 50,
    scope: 'ORGANIZATION',
  },
  {
    key: 'VIEWER',
    name: ROLE_DISPLAY_NAMES.VIEWER || 'Viewer',
    priority: 20,
    scope: 'ORGANIZATION',
  },
  { key: 'EMPLOYEE', name: 'EMPLOYEE', priority: 10, scope: 'OWN' },
];

async function seedWorkspaceRoles(
  tx: Prisma.TransactionClient,
  tenantId: string,
) {
  let ownerRole: { id: string; name: string } | null = null;
  for (const def of DEFAULT_WORKSPACE_ROLES) {
    const createdRole = await tx.role.create({
      data: {
        name: def.name,
        tenantId,
        isSystem: true,
        priority: def.priority,
      },
    });
    if (def.key === 'COMPANY_OWNER') {
      ownerRole = createdRole;
    }
    const moduleList = SYSTEM_ROLE_PERMISSIONS[def.key] || [];
    if (moduleList.length > 0) {
      await tx.rolePermission.createMany({
        data: moduleList.map((module: string) => ({
          roleId: createdRole.id,
          module,
          scope: def.scope,
          hasAccess: true,
        })),
      });
    }
  }
  return ownerRole!;
}

export async function registerWorkspaceHelper(params: {
  prisma: PrismaService;
  brandingService: BrandingService;
  logger: Logger;
  data: {
    userId: string;
    name: string;
    email: string;
    companyName: string;
    logoFile?: { buffer: Buffer; filename?: string } | null;
  };
  reqInfo: { ip?: string; userAgent?: string };
}) {
  const { prisma, brandingService, logger, data, reqInfo } = params;
  const normalizedEmail = data.email.toLowerCase().trim();

  const existingUser = await prisma.user.findUnique({
    where: { id: data.userId },
    include: { memberships: { where: { status: 'ACTIVE' } } },
  });

  if (existingUser?.isSuperAdmin) {
    throw new ForbiddenException(
      'Platform administrators cannot create normal company workspaces.',
    );
  }

  if (existingUser?.memberships && existingUser.memberships.length > 0) {
    throw new ConflictException(
      'User already belongs to an active company workspace.',
    );
  }

  if (!existingUser) {
    const existingEmailUser = await prisma.user.findFirst({
      where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
      include: { memberships: { where: { status: 'ACTIVE' } } },
    });

    if (existingEmailUser) {
      if (existingEmailUser.isSuperAdmin) {
        throw new ForbiddenException(
          'Platform administrators cannot create normal company workspaces.',
        );
      }
      if (
        existingEmailUser.memberships &&
        existingEmailUser.memberships.length > 0
      ) {
        throw new ConflictException(
          'User already belongs to an active company workspace.',
        );
      }
      await prisma.user.update({
        where: { id: existingEmailUser.id },
        data: { id: data.userId },
      });
    }
  }

  const pendingInvite = await prisma.withTenantContext(
    { isSuperAdmin: true },
    async (tx) =>
      tx.invitation.findFirst({
        where: {
          email: { equals: normalizedEmail, mode: 'insensitive' },
          status: 'PENDING',
          revokedAt: null,
          expiresAt: { gt: new Date() },
        },
        select: { id: true, tenant: { select: { name: true } } },
      }),
  );
  if (pendingInvite) {
    throw new ForbiddenException(
      `You have a pending invitation to join ${pendingInvite.tenant?.name || 'a company'}. Please accept or decline your invitation before creating a new company.`,
    );
  }

  const platformConfig = await prisma.platformConfig
    .findUnique({ where: { id: 'global' } })
    .catch(() => null);

  if (platformConfig) {
    if (platformConfig.allowPublicRegistrations === false) {
      throw new ForbiddenException(
        'Public registration is currently disabled by system administrators.',
      );
    }
    if (platformConfig.allowWorkspaceSelfRegistration === false) {
      throw new ForbiddenException(
        'Workspace self-registration is currently disabled by system administrators.',
      );
    }
  }

  const defaultPlan = platformConfig?.defaultTenantPlan || 'free';
  const defaultCurrency = platformConfig?.defaultCurrency || 'INR';
  const defaultTimezone = platformConfig?.defaultTimezone || 'Asia/Kolkata';

  let slug = data.companyName.toLowerCase().replace(/[^a-z0-9]/g, '-');
  const existingTenant = await prisma.tenant.findUnique({ where: { slug } });
  if (existingTenant) {
    slug = `${slug}-${crypto.randomBytes(3).toString('hex')}`;
  }

  try {
    const result = await prisma.withTenantContext(
      { isSuperAdmin: true },
      async (tx) => {
        const tenant = await tx.tenant.create({
          data: {
            name: data.companyName,
            slug,
            plan: defaultPlan,
            currency: defaultCurrency,
            timezone: defaultTimezone,
          },
        });

        if (
          data.logoFile &&
          data.logoFile.buffer &&
          data.logoFile.buffer.length > 0
        ) {
          try {
            const { storageUrl, dominantColor } =
              await brandingService.processAndUploadLogo(
                tenant.id,
                data.logoFile.buffer,
                data.logoFile.filename,
              );

            await tx.tenant.update({
              where: { id: tenant.id },
              data: {
                logo: storageUrl,
                brandPrimaryColor: dominantColor,
              },
            });
            tenant.logo = storageUrl;
            tenant.brandPrimaryColor = dominantColor;
          } catch (logoErr: unknown) {
            const msg =
              logoErr instanceof Error ? logoErr.message : String(logoErr);
            logger.warn(
              `Initial branding processing notice during register: ${msg}`,
            );
          }
        }

        const ownerRole = await seedWorkspaceRoles(tx, tenant.id);

        let user = await tx.user.findUnique({ where: { id: data.userId } });
        if (!user) {
          user = await tx.user.create({
            data: {
              id: data.userId,
              name: data.name,
              email: normalizedEmail,
            },
          });
        } else if (!user.name && data.name) {
          user = await tx.user.update({
            where: { id: user.id },
            data: { name: data.name },
          });
        }

        await tx.tenantUser.create({
          data: {
            tenantId: tenant.id,
            userId: user.id,
            roleId: ownerRole.id,
            isOrgOwner: true,
            status: 'ACTIVE',
            dataScope: 'ORGANIZATION',
          },
        });

        await tx.auditLog.create({
          data: {
            userId: user.id,
            tenantId: tenant.id,
            action: 'REGISTER_SUCCESS',
            module: 'Authentication',
            details: {
              companyName: tenant.name,
              assignedRole: ownerRole.name,
              isOrgOwner: true,
            },
            ipAddress: reqInfo.ip || null,
            userAgent: reqInfo.userAgent || null,
          },
        });

        return { user, tenant };
      },
    );

    await invalidateGetMeCacheAsync(data.userId);
    await invalidateUserTenantCacheAsync(data.userId);
    return result;
  } catch (error: unknown) {
    const errObj = error as { code?: string; message?: string };
    if (
      errObj?.code === 'P2002' ||
      String(errObj?.message || '').includes(
        'unique_active_tenant_user_per_user',
      )
    ) {
      throw new ConflictException(
        'User already belongs to an active company workspace.',
      );
    }
    throw error;
  }
}
