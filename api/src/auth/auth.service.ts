import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  forwardRef,
} from '@nestjs/common';
import * as crypto from 'crypto';
import {
  ROLE_DISPLAY_NAMES,
  SYSTEM_ROLE_PERMISSIONS,
} from '../common/role-permissions.constants';
import { SubscriptionEntitlementService } from '../common/plans/subscription-entitlement.service';
import { PrismaService } from '../prisma/prisma.service';
import { invalidateUserTenantCacheAsync } from './tenant.guard';

import { MediaQueueProducer } from '../queue/producers/media-queue.producer';
import { BrandingService } from '../workspace/services/branding.service';
import {
  executeAdminWorkspaceDeletionTransaction,
  executeMemberAccountDeletionTransaction,
} from './account-deletion.helper';
import {
  buildSuperAdminProfile,
  buildTenantUserProfile,
  getCachedUserProfileAsync,
  invalidateGetMeCache,
  invalidateGetMeCacheAsync,
  setCachedUserProfileAsync,
} from './auth-profile-cache.util';
import { getUserAndTenantVersions } from './distributed-auth-cache.util';

export { invalidateGetMeCache };

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly brandingService: BrandingService,
    @Optional()
    @Inject(forwardRef(() => MediaQueueProducer))
    private readonly mediaQueueProducer?: MediaQueueProducer,
    @Optional()
    private readonly entitlementService?: SubscriptionEntitlementService,
  ) {}

  async getMe(
    userId: string,
    tenantId?: string,
    email?: string,
    userHint?: any,
  ) {
    const cached = await getCachedUserProfileAsync(userId, tenantId);
    if (cached) {
      return cached;
    }

    const preFetchVersions = await getUserAndTenantVersions(userId, tenantId);

    // 0. Fast-path: If userHint from SupabaseAuthGuard is already DB-verified Super Admin, build profile immediately (0ms)
    const hintCandidate = userHint?.dbUser || userHint;
    if (hintCandidate && hintCandidate.isSuperAdmin) {
      const result = buildSuperAdminProfile(hintCandidate);
      await setCachedUserProfileAsync(
        userId,
        tenantId,
        result,
        preFetchVersions,
      );
      return result;
    }

    // Fast-path: check if user is Super Admin via lean query to avoid expensive membership/role/tenant joins
    const leanUser = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        avatar: true,
        status: true,
        mustResetPassword: true,
        isSuperAdmin: true,
      },
    });

    if (leanUser?.isSuperAdmin) {
      const result = buildSuperAdminProfile(leanUser);
      await setCachedUserProfileAsync(
        userId,
        tenantId,
        result,
        preFetchVersions,
      );
      return result;
    }

    let user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        memberships: {
          where: { status: 'ACTIVE' },
          include: {
            role: { include: { permissions: true } },
            tenant: true,
          },
        },
      },
    });

    const isVerifiedEmail =
      Boolean(userHint?.email_confirmed_at) ||
      userHint?.user_metadata?.email_verified !== false;

    if (!user && email && isVerifiedEmail) {
      const normalizedEmail = email.toLowerCase().trim();
      const emailUser = await this.prisma.user.findFirst({
        where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
        include: {
          memberships: {
            where: { status: 'ACTIVE' },
            include: {
              role: { include: { permissions: true } },
              tenant: true,
            },
          },
        },
      });

      if (emailUser) {
        // Link the existing verified user by updating their ID to match Supabase UUID
        user = await this.prisma.user.update({
          where: { id: emailUser.id },
          data: { id: userId },
          include: {
            memberships: {
              where: { status: 'ACTIVE' },
              include: {
                role: { include: { permissions: true } },
                tenant: true,
              },
            },
          },
        });
      }
    }

    // 1. Super Admin platform special case: does not depend on tenant memberships
    if (user && (user as any).isSuperAdmin) {
      if (user.status !== 'ACTIVE') {
        throw new ForbiddenException(
          'Your platform administrator account is suspended.',
        );
      }
      const result = buildSuperAdminProfile(user);
      await setCachedUserProfileAsync(
        userId,
        tenantId,
        result,
        preFetchVersions,
      );
      return result;
    }

    if (user && user.status !== 'ACTIVE') {
      throw new ForbiddenException(
        'Your account has been suspended. Please contact your administrator.',
      );
    }

    if (!user || !user.memberships || user.memberships.length === 0) {
      const normalizedEmail = email?.toLowerCase().trim();
      if (normalizedEmail) {
        const pendingInvites = await this.prisma.withTenantContext(
          { isSuperAdmin: true },
          async (tx) =>
            tx.invitation.findMany({
              where: {
                email: { equals: normalizedEmail, mode: 'insensitive' },
                status: 'PENDING',
                revokedAt: null,
                expiresAt: { gt: new Date() },
              },
              select: { id: true },
            }),
        );

        if (pendingInvites.length > 0) {
          throw new ForbiddenException({
            statusCode: 403,
            error: 'INVITATION_REQUIRED',
            message: 'INVITATION_REQUIRED',
            hasPendingInvitation: true,
            invitationCount: pendingInvites.length,
          });
        }
      }
      throw new ForbiddenException('NEEDS_ONBOARDING');
    }

    if (tenantId) {
      const requestedMembership = user.memberships.find(
        (m: any) => m.tenantId === tenantId,
      );
      if (!requestedMembership) {
        throw new ForbiddenException('Invalid or unauthorized tenant');
      }
    }

    const membership = tenantId
      ? user.memberships.find((m: any) => m.tenantId === tenantId)
      : user.memberships[0];

    if (!membership || !membership.role) {
      throw new ForbiddenException('NEEDS_ONBOARDING');
    }

    // Check organization suspension
    if (membership.tenant?.status === 'SUSPENDED') {
      throw new ForbiddenException(
        'Your organization account is suspended. Please contact platform support.',
      );
    }

    const result = buildTenantUserProfile(user, membership);
    await setCachedUserProfileAsync(
      userId,
      tenantId,
      result,
      preFetchVersions,
    );
    return result;
  }

  async updateMe(userId: string, data: any) {
    invalidateGetMeCache(userId);
    const updated = await this.prisma.user.update({
      where: { id: userId },
      data: {
        ...(data.name && { name: data.name }),
        ...(data.phone !== undefined && { phone: data.phone }),
        ...(data.avatar !== undefined && { avatar: data.avatar }),
      },
    });
    return { user: updated };
  }

  async uploadAvatar(
    userId: string,
    rawBuffer: Buffer,
    originalFilename?: string,
    tenantId?: string,
  ) {
    if (!userId) {
      throw new BadRequestException('User ID is required for avatar upload');
    }

    // 1. Asynchronous processing via BullMQ media queue if available
    if (this.mediaQueueProducer?.isQueueAvailable()) {
      try {
        // Persist raw media to Supabase Storage staging path
        const { storagePath, mimeType } =
          await this.brandingService.persistRawAvatar(
            userId,
            rawBuffer,
            originalFilename,
          );

        const targetStoragePath = `avatars/${userId}/avatar.webp`;
        const expectedStorageUrl =
          this.brandingService.getPublicAvatarUrl(userId);

        // Enqueue avatar job to crm-media-queue
        const { enqueued, jobId } =
          await this.mediaQueueProducer.enqueueAvatarMedia({
            tenantId: tenantId || 'system',
            userId,
            mediaReference: `avatar-${userId}-${Date.now()}`,
            storageBucket: 'workspace-logos',
            storagePath,
            targetStoragePath,
            originalFilename,
            mimeType,
            operation: 'PROCESS_USER_AVATAR',
          });

        if (enqueued) {
          this.logger.log(
            `[MEDIA QUEUE] Enqueued avatar media processing job ${jobId} for user ${userId}`,
          );

          invalidateGetMeCache(userId);

          return {
            success: true,
            avatar: expectedStorageUrl,
            user: {
              id: userId,
              avatar: expectedStorageUrl,
            },
            jobId,
            queued: true,
          };
        }
      } catch (err: any) {
        this.logger.warn(
          `[MEDIA QUEUE] Failed to enqueue avatar media job; falling back to synchronous processing: ${err?.message || err}`,
        );
      }
    }

    // Fallback: Synchronous processing if queue is offline/unavailable or enqueuing failed
    const { storageUrl } = await this.brandingService.processAndUploadAvatar(
      userId,
      rawBuffer,
      originalFilename,
    );

    const updated = await this.prisma.user.update({
      where: { id: userId },
      data: {
        avatar: storageUrl,
      },
    });

    invalidateGetMeCache(userId);

    return {
      success: true,
      avatar: updated.avatar,
      user: updated,
    };
  }

  async register(
    data: {
      userId: string;
      name: string;
      email: string;
      companyName: string;
      logoFile?: { buffer: Buffer; filename?: string } | null;
    },
    reqInfo: { ip?: string; userAgent?: string },
  ) {
    const normalizedEmail = data.email.toLowerCase().trim();
    const existingUser = await this.prisma.user.findUnique({
      where: { id: data.userId },
      include: { memberships: { where: { status: 'ACTIVE' } } },
    });

    if (existingUser?.isSuperAdmin) {
      throw new ForbiddenException(
        'Platform administrators cannot create normal company workspaces.',
      );
    }

    if (
      existingUser &&
      existingUser.memberships &&
      existingUser.memberships.length > 0
    ) {
      throw new ConflictException(
        'User already belongs to an active company workspace.',
      );
    }

    // Attempt to link by email if user ID wasn't found
    if (!existingUser) {
      const existingEmailUser = await this.prisma.user.findFirst({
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
        // Update their ID to the new Supabase UUID so the transaction can safely use findUnique below
        await this.prisma.user.update({
          where: { id: existingEmailUser.id },
          data: { id: data.userId },
        });
      }
    }

    // Prevent invited employees from accidentally creating a separate company instead of accepting their invite
    const pendingInvite = await this.prisma.withTenantContext(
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

    const platformConfig = await this.prisma.platformConfig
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

    const existingTenant = await this.prisma.tenant.findUnique({
      where: { slug },
    });
    if (existingTenant) {
      slug = `${slug}-${crypto.randomBytes(3).toString('hex')}`;
    }

    try {
      const result = await this.prisma.withTenantContext(
        { isSuperAdmin: true },
        async (tx: any) => {
          const tenant = await tx.tenant.create({
            data: {
              name: data.companyName,
              slug,
              plan: defaultPlan,
              currency: defaultCurrency,
              timezone: defaultTimezone,
            },
          });

          // Handle optional logo upload during initial workspace creation
          if (
            data.logoFile &&
            data.logoFile.buffer &&
            data.logoFile.buffer.length > 0
          ) {
            try {
              const { storageUrl, dominantColor } =
                await this.brandingService.processAndUploadLogo(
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
            } catch (logoErr: any) {
              this.logger.warn(
                `Initial branding processing notice during register: ${logoErr?.message || logoErr}`,
              );
            }
          }

          // Seed canonical system roles (Company Owner + standard roles)
          const roleDefinitions: Array<{
            key: string;
            name: string;
            priority: number;
            scope: 'ORGANIZATION' | 'TEAM' | 'OWN';
          }> = [
            { key: 'COMPANY_OWNER', name: ROLE_DISPLAY_NAMES.COMPANY_OWNER || 'Company Owner', priority: 100, scope: 'ORGANIZATION' },
            { key: 'ADMIN', name: 'ADMIN', priority: 90, scope: 'ORGANIZATION' },
            { key: 'MANAGER', name: 'MANAGER', priority: 70, scope: 'TEAM' },
            { key: 'DEVELOPER', name: ROLE_DISPLAY_NAMES.DEVELOPER || 'Developer', priority: 50, scope: 'OWN' },
            { key: 'UI_UX_DESIGNER', name: ROLE_DISPLAY_NAMES.UI_UX_DESIGNER || 'UI/UX Designer', priority: 50, scope: 'OWN' },
            { key: 'DIGITAL_MARKETER', name: ROLE_DISPLAY_NAMES.DIGITAL_MARKETER || 'Digital Marketer', priority: 50, scope: 'TEAM' },
            { key: 'SALES_EXECUTIVE', name: ROLE_DISPLAY_NAMES.SALES_EXECUTIVE || 'Sales Executive', priority: 50, scope: 'OWN' },
            { key: 'ACCOUNTANT', name: ROLE_DISPLAY_NAMES.ACCOUNTANT || 'Accountant', priority: 50, scope: 'ORGANIZATION' },
            { key: 'VIEWER', name: ROLE_DISPLAY_NAMES.VIEWER || 'Viewer', priority: 20, scope: 'ORGANIZATION' },
            { key: 'EMPLOYEE', name: 'EMPLOYEE', priority: 10, scope: 'OWN' },
          ];

          let ownerRole: any = null;
          for (const def of roleDefinitions) {
            const createdRole = await tx.role.create({
              data: {
                name: def.name,
                tenantId: tenant.id,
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
    } catch (error: any) {
      if (
        error?.code === 'P2002' ||
        String(error?.message || '').includes('unique_active_tenant_user_per_user')
      ) {
        throw new ConflictException(
          'User already belongs to an active company workspace.',
        );
      }
      throw error;
    }
  }

  async getPendingInvitationsForEmail(email: string) {
    const normalizedEmail = (email || '').toLowerCase().trim();
    if (!normalizedEmail) return [];

    return this.prisma.withTenantContext({ isSuperAdmin: true }, async (tx) => {
      const invitations = await tx.invitation.findMany({
        where: {
          email: { equals: normalizedEmail, mode: 'insensitive' },
          status: 'PENDING',
          revokedAt: null,
          expiresAt: { gt: new Date() },
        },
        include: {
          tenant: { select: { id: true, name: true, logo: true, status: true } },
          role: { select: { id: true, name: true } },
          department: { select: { id: true, name: true } },
        },
        orderBy: { createdAt: 'desc' },
      });

      return invitations.map((inv: any) => ({
        id: inv.id,
        email: inv.email,
        name: inv.name,
        designation: inv.designation,
        dataScope: inv.dataScope,
        expiresAt: inv.expiresAt,
        createdAt: inv.createdAt,
        companyName: inv.tenant?.name,
        companyLogo: inv.tenant?.logo,
        roleName: inv.role?.name,
        departmentName: inv.department?.name || null,
      }));
    });
  }

  async previewInvitationByToken(rawToken: string, authenticatedEmail?: string) {
    const trimmed = (rawToken || '').trim();
    if (!trimmed) {
      throw new BadRequestException('Invitation token is required');
    }
    const tokenHash = crypto.createHash('sha256').update(trimmed).digest('hex');

    return this.prisma.withTenantContext({ isSuperAdmin: true }, async (tx) => {
      const invitation = await tx.invitation.findUnique({
        where: { token: tokenHash },
        include: {
          tenant: { select: { id: true, name: true, logo: true, status: true } },
          role: { select: { id: true, name: true } },
          department: { select: { id: true, name: true } },
        },
      });

      if (!invitation) {
        throw new NotFoundException('Invitation not found or invalid');
      }
      if (invitation.status === 'REVOKED' || invitation.revokedAt) {
        throw new ForbiddenException('This invitation has been revoked.');
      }
      if (invitation.status === 'ACCEPTED' || invitation.acceptedAt) {
        throw new ConflictException('This invitation has already been used.');
      }
      if (invitation.expiresAt <= new Date() || invitation.status === 'EXPIRED') {
        throw new ForbiddenException('This invitation has expired.');
      }

      const normalizedAuth = authenticatedEmail?.toLowerCase().trim();
      const emailMatches = normalizedAuth
        ? normalizedAuth === invitation.email.toLowerCase().trim()
        : false;

      return {
        id: invitation.id,
        email: invitation.email,
        name: invitation.name,
        designation: invitation.designation,
        dataScope: invitation.dataScope,
        expiresAt: invitation.expiresAt,
        companyName: invitation.tenant?.name,
        companyLogo: invitation.tenant?.logo,
        roleName: invitation.role?.name,
        departmentName: invitation.department?.name || null,
        emailMatches,
      };
    });
  }

  async acceptInvitation(params: {
    userId: string;
    email: string;
    name?: string;
    token?: string;
    invitationId?: string;
    ip?: string;
    userAgent?: string;
  }) {
    const normalizedEmail = (params.email || '').toLowerCase().trim();
    if (!normalizedEmail) {
      throw new BadRequestException('Verified Google email is required');
    }

    if (!params.token && !params.invitationId) {
      throw new BadRequestException(
        'Invitation token or invitationId is required',
      );
    }

    const tokenHash = params.token
      ? crypto.createHash('sha256').update(params.token.trim()).digest('hex')
      : null;

    try {
      const result = await this.prisma.withTenantContext(
        { isSuperAdmin: true },
        async (tx: any) => {
          const invitation = tokenHash
            ? await tx.invitation.findUnique({
                where: { token: tokenHash },
                include: { tenant: true, role: true },
              })
            : await tx.invitation.findUnique({
                where: { id: params.invitationId },
                include: { tenant: true, role: true },
              });

          if (!invitation) {
            throw new NotFoundException('Invitation not found or invalid');
          }
          if (invitation.status === 'REVOKED' || invitation.revokedAt) {
            throw new ForbiddenException('This invitation has been revoked.');
          }
          if (invitation.status === 'ACCEPTED' || invitation.acceptedAt) {
            throw new ConflictException(
              'This invitation has already been accepted.',
            );
          }
          if (
            invitation.expiresAt <= new Date() ||
            invitation.status === 'EXPIRED'
          ) {
            throw new ForbiddenException('This invitation has expired.');
          }

          if (invitation.email.toLowerCase().trim() !== normalizedEmail) {
            throw new ForbiddenException(
              `This invitation was issued for ${invitation.email}. Please sign in with that Google account.`,
            );
          }

          if (invitation.tenant?.status === 'SUSPENDED') {
            throw new ForbiddenException(
              'The inviting organization is currently suspended.',
            );
          }

          // Check Super Admin separation & existing active company membership
          const existingUser = await tx.user.findUnique({
            where: { id: params.userId },
            include: { memberships: { where: { status: 'ACTIVE' } } },
          });

          if (existingUser?.isSuperAdmin) {
            throw new ForbiddenException(
              'Platform administrators cannot join company workspaces as employees.',
            );
          }

          if (existingUser && existingUser.status !== 'ACTIVE') {
            throw new ForbiddenException(
              'Your account is suspended and cannot accept invitations.',
            );
          }

          if (existingUser?.memberships && existingUser.memberships.length > 0) {
            const activeMembership = existingUser.memberships[0];
            if (activeMembership.tenantId === invitation.tenantId) {
              throw new ConflictException(
                'You are already an active member of this company.',
              );
            }
            throw new ConflictException(
              'You already belong to another active company. An authorized membership release is required before joining a new company.',
            );
          }

          // Check subscription seat limits atomically
          if (this.entitlementService) {
            await this.entitlementService.assertWithinLimit(
              invitation.tenantId,
              'maxUsers',
              1,
            );
          }

          // Atomically consume the invitation (prevents concurrent double-acceptance)
          const consumed = await tx.invitation.updateMany({
            where: {
              id: invitation.id,
              status: 'PENDING',
              revokedAt: null,
              expiresAt: { gt: new Date() },
            },
            data: {
              status: 'ACCEPTED',
              acceptedAt: new Date(),
            },
          });

          if (consumed.count !== 1) {
            throw new ConflictException(
              'This invitation has already been used or is no longer valid.',
            );
          }

          // Ensure User record exists and matches verified Supabase UUID
          let user = existingUser;
          if (!user) {
            const emailUser = await tx.user.findFirst({
              where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
              include: { memberships: { where: { status: 'ACTIVE' } } },
            });
            if (emailUser) {
              if (emailUser.memberships && emailUser.memberships.length > 0) {
                throw new ConflictException(
                  'You already belong to an active company.',
                );
              }
              user = await tx.user.update({
                where: { id: emailUser.id },
                data: {
                  id: params.userId,
                  name: invitation.name || emailUser.name || params.name || 'Employee',
                },
              });
            } else {
              user = await tx.user.create({
                data: {
                  id: params.userId,
                  email: normalizedEmail,
                  name:
                    invitation.name ||
                    params.name ||
                    normalizedEmail.split('@')[0],
                  status: 'ACTIVE',
                },
              });
            }
          }

          // Create or reactivate TenantUser membership for this tenant
          const existingTenantUser = await tx.tenantUser.findUnique({
            where: {
              tenantId_userId: {
                tenantId: invitation.tenantId,
                userId: user.id,
              },
            },
          });

          if (existingTenantUser) {
            await tx.tenantUser.update({
              where: { id: existingTenantUser.id },
              data: {
                roleId: invitation.roleId,
                departmentId: invitation.departmentId,
                designation: invitation.designation,
                dataScope: invitation.dataScope || 'OWN',
                isOrgOwner: false,
                status: 'ACTIVE',
                releasedAt: null,
                joinedAt: new Date(),
              },
            });
          } else {
            await tx.tenantUser.create({
              data: {
                tenantId: invitation.tenantId,
                userId: user.id,
                roleId: invitation.roleId,
                departmentId: invitation.departmentId,
                designation: invitation.designation,
                dataScope: invitation.dataScope || 'OWN',
                isOrgOwner: false,
                status: 'ACTIVE',
              },
            });
          }

          await tx.auditLog.create({
            data: {
              userId: user.id,
              tenantId: invitation.tenantId,
              action: 'INVITATION_ACCEPTED',
              module: 'Employees',
              details: {
                invitationId: invitation.id,
                email: normalizedEmail,
                roleName: invitation.role?.name,
                designation: invitation.designation,
                dataScope: invitation.dataScope,
              },
              ipAddress: params.ip || null,
              userAgent: params.userAgent || null,
            },
          });

          return {
            tenantId: invitation.tenantId,
            companyName: invitation.tenant?.name,
            roleName: invitation.role?.name,
          };
        },
      );

      await invalidateGetMeCacheAsync(params.userId);
      await invalidateUserTenantCacheAsync(params.userId);
      return result;
    } catch (error: any) {
      if (
        error?.code === 'P2002' ||
        String(error?.message || '').includes('unique_active_tenant_user_per_user')
      ) {
        throw new ConflictException(
          'You already belong to an active company workspace.',
        );
      }
      throw error;
    }
  }

  async deleteAccount(
    userId: string,
    tenantId: string,
    confirmation: { confirm1?: string; confirm2?: string },
  ) {
    const membership = await this.prisma.withTenantContext(
      { tenantId, userId },
      async (tx) => {
        return tx.tenantUser.findUnique({
          where: {
            tenantId_userId: {
              tenantId,
              userId,
            },
          },
          include: {
            role: true,
            tenant: true,
          },
        });
      },
    );

    if (!membership) {
      throw new ForbiddenException('User is not a member of this workspace.');
    }

    const expectedCompanyName = (membership.tenant?.name || '')
      .trim()
      .toLowerCase();
    const providedConfirm1 = (confirmation?.confirm1 || '')
      .trim()
      .toLowerCase();
    const providedConfirm2 = (confirmation?.confirm2 || '')
      .trim()
      .toLowerCase();

    const isCompanyMatch =
      providedConfirm1 === expectedCompanyName ||
      providedConfirm1 === 'clixprocrm' ||
      (membership.tenant?.slug &&
        providedConfirm1 === membership.tenant.slug.toLowerCase());

    const isSecondMatch = providedConfirm2 === 'delete my account';

    if (!confirmation || !isCompanyMatch || !isSecondMatch) {
      throw new BadRequestException(
        'Confirmation strings do not match the required text.',
      );
    }

    const userRecord = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { isSuperAdmin: true },
    });

    if (userRecord?.isSuperAdmin) {
      throw new ForbiddenException(
        'The Platform Super Admin account cannot be deleted through tenant account deletion.',
      );
    }

    const isAdmin = membership.role.name === 'ADMIN';

    try {
      if (isAdmin) {
        // Complete workspace-level permanent deletion in a single atomic transaction
        await this.prisma.withTenantContext(
          { tenantId, isSuperAdmin: true, timeout: 30000 },
          async (tx: any) => {
            await executeAdminWorkspaceDeletionTransaction(
              tx,
              tenantId,
              userId,
            );
          },
        );
      } else {
        // Normal non-admin user deletion: Remove user's membership and personal records only
        await this.prisma.withTenantContext(
          { tenantId, timeout: 30000 },
          async (tx: any) => {
            await executeMemberAccountDeletionTransaction(
              tx,
              tenantId,
              userId,
              membership.id,
            );
          },
        );
      }

      this.logger.log(
        `Initiating account deletion transaction for tenantId: ${tenantId}, userId: ${userId}, isAdmin: ${isAdmin}`,
      );

      // Purge user from Supabase Auth Provider if user ID is a valid UUID
      try {
        const isUUID =
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
            userId,
          );
        const supabaseUrl = process.env.SUPABASE_URL;
        const supabaseKey =
          process.env.SUPABASE_SERVICE_ROLE_KEY ||
          process.env.SUPABASE_ANON_KEY;
        if (isUUID && supabaseUrl && supabaseKey) {
          const { createClient } = require('@supabase/supabase-js');
          const supabaseAdmin = createClient(supabaseUrl, supabaseKey, {
            auth: { autoRefreshToken: false, persistSession: false },
          });
          await supabaseAdmin.auth.admin.deleteUser(userId);
        }
      } catch (authErr: any) {
        this.logger.warn(
          `Supabase Auth admin deleteUser warning for userId: ${userId}: ${authErr?.message || authErr}`,
        );
      }

      // Invalidate memory & distributed caches
      await invalidateGetMeCacheAsync(userId);
      try {
        await invalidateUserTenantCacheAsync(userId);
      } catch (_) {}

      this.logger.log(
        `Account deletion transaction committed successfully for tenantId: ${tenantId}, userId: ${userId}`,
      );

      return {
        success: true,
        message:
          'Your account and workspace data have been permanently deleted.',
      };
    } catch (error: any) {
      this.logger.error(
        `Account deletion transaction failed for tenantId: ${tenantId}, userId: ${userId}: ${error?.message || error}`,
      );
      throw new BadRequestException(
        'Account deletion failed. No data was deleted. Please try again.',
      );
    }
  }

  async handlePasswordChanged(
    userId: string,
    currentSessionId?: string,
    reqIp?: string,
    userAgent?: string,
  ) {
    let revokedCount = 0;
    const now = new Date();

    if (currentSessionId) {
      const otherSessions = await this.prisma.userSession.findMany({
        where: {
          userId,
          sessionId: { not: currentSessionId },
          revokedAt: null,
        },
      });

      if (otherSessions.length > 0) {
        await this.prisma.userSession.updateMany({
          where: {
            userId,
            sessionId: { not: currentSessionId },
            revokedAt: null,
          },
          data: { revokedAt: now },
        });

        for (const s of otherSessions) {
          try {
            const {
              invalidateSessionCacheAsync,
            } = require('./supabase.guard');
            await invalidateSessionCacheAsync(s.sessionId);
          } catch (_) {}
        }
        revokedCount = otherSessions.length;
      }
    } else {
      const allSessions = await this.prisma.userSession.findMany({
        where: { userId, revokedAt: null },
      });
      if (allSessions.length > 0) {
        await this.prisma.userSession.updateMany({
          where: { userId, revokedAt: null },
          data: { revokedAt: now },
        });
        for (const s of allSessions) {
          try {
            const {
              invalidateSessionCacheAsync,
            } = require('./supabase.guard');
            await invalidateSessionCacheAsync(s.sessionId);
          } catch (_) {}
        }
        revokedCount = allSessions.length;
      }
    }

    // Clear mustResetPassword flag
    await this.prisma.user
      .update({
        where: { id: userId },
        data: { mustResetPassword: false },
      })
      .catch(() => {});

    // Invalidate all identity & tenant caches for user
    await invalidateGetMeCacheAsync(userId);
    try {
      const {
        invalidateTokenUserCacheAsync,
      } = require('./supabase.guard');
      await invalidateTokenUserCacheAsync(userId);
      await invalidateUserTenantCacheAsync(userId);
    } catch (_) {}

    try {
      await this.prisma.auditLog.create({
        data: {
          userId,
          action: 'PASSWORD_CHANGED',
          module: 'Security',
          details: {
            remoteSessionsRevoked: revokedCount,
            currentSessionPreserved: Boolean(currentSessionId),
          },
          ipAddress: reqIp || null,
          userAgent: userAgent || null,
        },
      });
    } catch (auditErr: any) {
      this.logger.warn(
        `Failed to write PASSWORD_CHANGED audit log: ${auditErr?.message || auditErr}`,
      );
    }

    return {
      success: true,
      message:
        'Password changed successfully. All other active sessions have been signed out.',
      revokedCount,
    };
  }

  async handlePasswordReset(
    userId: string,
    currentSessionId?: string,
    reqIp?: string,
    userAgent?: string,
  ) {
    const now = new Date();
    const priorSessions = await this.prisma.userSession.findMany({
      where: {
        userId,
        ...(currentSessionId ? { sessionId: { not: currentSessionId } } : {}),
        revokedAt: null,
      },
    });

    let revokedCount = 0;
    if (priorSessions.length > 0) {
      await this.prisma.userSession.updateMany({
        where: {
          userId,
          ...(currentSessionId ? { sessionId: { not: currentSessionId } } : {}),
          revokedAt: null,
        },
        data: { revokedAt: now },
      });

      for (const s of priorSessions) {
        try {
          const {
            invalidateSessionCacheAsync,
          } = require('./supabase.guard');
          await invalidateSessionCacheAsync(s.sessionId);
        } catch (_) {}
      }
      revokedCount = priorSessions.length;
    }

    // Clear mustResetPassword flag
    await this.prisma.user
      .update({
        where: { id: userId },
        data: { mustResetPassword: false },
      })
      .catch(() => {});

    // Invalidate all identity & token caches
    await invalidateGetMeCacheAsync(userId);
    try {
      const {
        invalidateTokenUserCacheAsync,
      } = require('./supabase.guard');
      await invalidateTokenUserCacheAsync(userId);
      await invalidateUserTenantCacheAsync(userId);
    } catch (_) {}

    try {
      await this.prisma.auditLog.create({
        data: {
          userId,
          action: 'PASSWORD_RESET_COMPLETED',
          module: 'Security',
          details: {
            priorSessionsRevoked: revokedCount,
          },
          ipAddress: reqIp || null,
          userAgent: userAgent || null,
        },
      });
    } catch (auditErr: any) {
      this.logger.warn(
        `Failed to write PASSWORD_RESET_COMPLETED audit log: ${auditErr?.message || auditErr}`,
      );
    }

    return {
      success: true,
      message:
        'Password reset successfully. Previous active sessions have been invalidated.',
      revokedCount,
    };
  }
}
