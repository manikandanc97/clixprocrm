import {
  HttpException,
  HttpStatus,
  Injectable,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataScope, Prisma, UserStatus } from '@prisma/client';
import { createHash, randomBytes } from 'crypto';
import { invalidateGetMeCacheAsync } from '../../auth/auth-profile-cache.util';
import {
  invalidateSessionCacheAsync,
  invalidateTokenUserCacheAsync,
} from '../../auth/supabase.guard';
import { invalidateUserTenantCacheAsync } from '../../auth/tenant.guard';
import { SubscriptionEntitlementService } from '../../common/plans/subscription-entitlement.service';
import { EmailService } from '../../common/services/email.service';
import { PrismaService } from '../../prisma/prisma.service';

export function hashInvitationToken(token: string): string {
  return createHash('sha256').update(token.trim()).digest('hex');
}

export interface InviteEmployeeOptions {
  departmentId?: string;
  designation?: string;
  dataScope?: DataScope;
  actorUserId?: string;
}

@Injectable()
export class EmployeesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    @Optional()
    private readonly entitlementService?: SubscriptionEntitlementService,
    @Optional()
    private readonly emailService?: EmailService,
  ) {}

  async getEmployees(tenantId: string, page = 1, limit = 10, search = '') {
    return this.prisma.withTenantContext({ tenantId }, async (tx) => {
      page = Math.max(1, page);
      limit = Math.max(1, Math.min(limit, 500));
      const skip = (page - 1) * limit;

      const [users, total] = await Promise.all([
        tx.user.findMany({
          where: { memberships: { some: { tenantId } } },
          select: {
            id: true,
            name: true,
            email: true,
            phone: true,
            avatar: true,
            status: true,
            createdAt: true,
            memberships: {
              where: { tenantId },
              select: {
                isOrgOwner: true,
                branchId: true,
                reportingManagerId: true,
                designation: true,
                dataScope: true,
                status: true,
                joinedAt: true,
                department: {
                  select: {
                    id: true,
                    name: true,
                  },
                },
                role: {
                  select: {
                    id: true,
                    name: true,
                  },
                },
              },
            },
          },
          orderBy: { createdAt: 'desc' },
          skip,
          take: limit,
        }),
        tx.user.count({
          where: { memberships: { some: { tenantId } } },
        }),
      ]);

      const mappedUsers = users.map((u) => {
        const membership = u.memberships[0];
        const effectiveStatus =
          membership?.status && membership.status !== 'ACTIVE'
            ? membership.status
            : u.status;
        return {
          id: u.id,
          name: u.name || 'Unknown User',
          email: u.email,
          phone: u.phone || null,
          avatar: u.avatar || null,
          status: effectiveStatus,
          role: membership?.role?.name || 'EMPLOYEE',
          roleId: membership?.role?.id || null,
          departmentId: membership?.department?.id || null,
          departmentName: membership?.department?.name || null,
          designation: membership?.designation || null,
          dataScope: membership?.dataScope || null,
          isOrgOwner: !!membership?.isOrgOwner,
          branchId: membership?.branchId || null,
          reportingManagerId: membership?.reportingManagerId || null,
          joinedAt: membership?.joinedAt || u.createdAt,
          createdAt: u.createdAt,
        };
      });

      return {
        employees: mappedUsers,
        stats: [
          {
            title: 'Total Employees',
            value: total.toString(),
            change: '0',
            positive: true,
          },
          {
            title: 'Active Now',
            value: total.toString(),
            change: '0',
            positive: true,
          },
          { title: 'Departments', value: '1', change: '0', positive: true },
          { title: 'On Leave', value: '0', change: '0', positive: true },
        ],
        activities: [],
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
        },
      };
    });
  }

  private buildInviteUrl(rawToken: string): string {
    const baseUrl =
      this.configService.get<string>('FRONTEND_URL') ||
      this.configService.get<string>('NEXT_PUBLIC_SITE_URL') ||
      'http://localhost:3000';
    return `${baseUrl.replace(/\/+$/, '')}/invite?token=${encodeURIComponent(rawToken)}`;
  }

  async inviteEmployee(
    tenantId: string,
    email: string,
    roleName: string,
    name?: string,
    options?: InviteEmployeeOptions | string,
  ) {
    const normalizedRoleUpper = roleName.toUpperCase().trim();
    if (
      normalizedRoleUpper === 'SUPER_ADMIN' ||
      normalizedRoleUpper === 'SUPER ADMIN'
    ) {
      throw new HttpException(
        'SUPER_ADMIN is a platform-level role and cannot be created inside an organization.',
        HttpStatus.FORBIDDEN,
      );
    }

    const opts: InviteEmployeeOptions =
      typeof options === 'object' && options !== null ? options : {};
    const normalizedEmail = email.toLowerCase().trim();

    // Enforce workspace active user limit
    await this.entitlementService?.assertWithinLimit(tenantId, 'maxUsers', 1);

    const inviteResult = await this.prisma.withTenantContext(
      { tenantId },
      async (tx) => {
        // Check if user is already an ACTIVE member in this tenant
        const existingTenantUser = await tx.tenantUser.findFirst({
          where: {
            tenantId,
            status: 'ACTIVE',
            user: { email: { equals: normalizedEmail, mode: 'insensitive' } },
          },
        });

        if (existingTenantUser) {
          throw new HttpException(
            'User is already an active employee in this workspace',
            HttpStatus.BAD_REQUEST,
          );
        }

        // Check cross-company active membership (cannot invite someone actively employed elsewhere)
        const otherActiveMembership = await this.prisma.withTenantContext(
          { isSuperAdmin: true },
          async (adminTx) =>
            adminTx.tenantUser.findFirst({
              where: {
                status: 'ACTIVE',
                tenantId: { not: tenantId },
                user: {
                  email: { equals: normalizedEmail, mode: 'insensitive' },
                },
              },
              select: { id: true },
            }),
        );

        if (otherActiveMembership) {
          throw new HttpException(
            'This user is already an active member of another company and must be released before joining.',
            HttpStatus.CONFLICT,
          );
        }

        let roleObj = await tx.role.findFirst({
          where: {
            tenantId,
            name: { equals: roleName.trim(), mode: 'insensitive' },
          },
        });
        if (!roleObj) {
          roleObj = await tx.role.create({
            data: { name: roleName.trim(), tenantId, isSystem: false },
          });
        }

        if (opts.departmentId) {
          const dept = await tx.department.findFirst({
            where: { id: opts.departmentId, tenantId },
          });
          if (!dept) {
            throw new HttpException(
              'Selected department does not exist in this workspace',
              HttpStatus.BAD_REQUEST,
            );
          }
        }

        const rawToken = randomBytes(32).toString('hex');
        const hashedToken = hashInvitationToken(rawToken);
        const expiresAt = new Date();
        expiresAt.setDate(expiresAt.getDate() + 7);

        const dataScope: DataScope = opts.dataScope || DataScope.OWN;

        const invitation = await tx.invitation.upsert({
          where: { tenantId_email: { tenantId, email: normalizedEmail } },
          update: {
            name: name?.trim() || null,
            roleId: roleObj.id,
            departmentId: opts.departmentId || null,
            designation: opts.designation?.trim() || null,
            dataScope,
            invitedById: opts.actorUserId || null,
            token: hashedToken,
            expiresAt,
            status: 'PENDING',
            revokedAt: null,
            acceptedAt: null,
          },
          create: {
            tenantId,
            email: normalizedEmail,
            name: name?.trim() || null,
            roleId: roleObj.id,
            departmentId: opts.departmentId || null,
            designation: opts.designation?.trim() || null,
            dataScope,
            invitedById: opts.actorUserId || null,
            token: hashedToken,
            expiresAt,
            status: 'PENDING',
          },
          include: {
            tenant: { select: { name: true } },
            role: { select: { name: true } },
            department: { select: { id: true, name: true } },
          },
        });

        await tx.auditLog
          .create({
            data: {
              tenantId,
              userId: opts.actorUserId || null,
              action: 'INVITATION_CREATED',
              module: 'Employees',
              details: {
                invitationId: invitation.id,
                email: normalizedEmail,
                roleName: roleObj.name,
                designation: opts.designation || null,
                dataScope,
              },
            },
          })
          .catch(() => {});

        const inviteUrl = this.buildInviteUrl(rawToken);

        return {
          id: invitation.id,
          name: invitation.name || name || normalizedEmail.split('@')[0],
          email: invitation.email,
          role: roleObj.name,
          designation: invitation.designation,
          departmentId: invitation.departmentId,
          departmentName: (invitation as any).department?.name || null,
          dataScope: invitation.dataScope,
          status: 'PENDING',
          expiresAt: invitation.expiresAt.toISOString(),
          createdAt: invitation.createdAt.toISOString(),
          inviteToken: rawToken,
          inviteUrl,
          companyName: (invitation as any).tenant?.name || 'ClixPro Workspace',
        };
      },
    );

    if (this.emailService) {
      await this.emailService
        .sendMail({
          to: inviteResult.email,
          subject: `You're invited to join ${inviteResult.companyName} on ClixPro CRM`,
          html: `
            <div style="font-family: Inter, Arial, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px;">
              <h2 style="margin: 0 0 12px;">You've been invited to ${inviteResult.companyName}</h2>
              <p style="color: #475569; line-height: 1.6;">
                Hi ${inviteResult.name},<br/>
                You have been invited to join <strong>${inviteResult.companyName}</strong> on ClixPro CRM as <strong>${inviteResult.role}</strong>${inviteResult.designation ? ` (${inviteResult.designation})` : ''}.
              </p>
              <p style="margin: 24px 0;">
                <a href="${inviteResult.inviteUrl}" style="background: #111827; color: #ffffff; padding: 12px 20px; border-radius: 8px; text-decoration: none; display: inline-block; font-weight: 600;">
                  Accept Invitation with Google
                </a>
              </p>
              <p style="color: #64748b; font-size: 13px;">
                Sign in with your Google account (${inviteResult.email}). This invitation expires in 7 days.
              </p>
            </div>
          `,
        })
        .catch(() => {});
    }

    return inviteResult;
  }

  async getInvitations(tenantId: string) {
    return this.prisma.withTenantContext({ tenantId }, async (tx) => {
      const rows = await tx.invitation.findMany({
        where: { tenantId },
        include: {
          role: { select: { id: true, name: true } },
          department: { select: { id: true, name: true } },
          invitedBy: { select: { id: true, name: true, email: true } },
        },
        orderBy: { createdAt: 'desc' },
      });

      const now = new Date();
      return rows.map((inv) => ({
        id: inv.id,
        name: inv.name,
        email: inv.email,
        roleId: inv.roleId,
        roleName: inv.role?.name,
        departmentId: inv.departmentId,
        departmentName: inv.department?.name || null,
        designation: inv.designation,
        dataScope: inv.dataScope,
        status:
          inv.status === 'PENDING' && inv.expiresAt <= now
            ? 'EXPIRED'
            : inv.status,
        expiresAt: inv.expiresAt,
        acceptedAt: inv.acceptedAt,
        revokedAt: inv.revokedAt,
        createdAt: inv.createdAt,
        invitedBy: inv.invitedBy || null,
      }));
    });
  }

  async revokeInvitation(
    tenantId: string,
    invitationId: string,
    actorUserId?: string,
  ) {
    return this.prisma.withTenantContext({ tenantId }, async (tx) => {
      const existing = await tx.invitation.findFirst({
        where: { id: invitationId, tenantId },
      });
      if (!existing) {
        throw new HttpException('Invitation not found', HttpStatus.NOT_FOUND);
      }
      if (existing.status === 'ACCEPTED') {
        throw new HttpException(
          'Cannot revoke an invitation that has already been accepted',
          HttpStatus.BAD_REQUEST,
        );
      }

      const updated = await tx.invitation.update({
        where: { id: invitationId },
        data: {
          status: 'REVOKED',
          revokedAt: new Date(),
        },
      });

      await tx.auditLog
        .create({
          data: {
            tenantId,
            userId: actorUserId || null,
            action: 'INVITATION_REVOKED',
            module: 'Employees',
            details: {
              invitationId,
              email: existing.email,
            },
          },
        })
        .catch(() => {});

      return updated;
    });
  }

  async resendInvitation(
    tenantId: string,
    invitationId: string,
    actorUserId?: string,
  ) {
    const result = await this.prisma.withTenantContext(
      { tenantId },
      async (tx) => {
        const existing = await tx.invitation.findFirst({
          where: { id: invitationId, tenantId },
          include: {
            tenant: { select: { name: true } },
            role: { select: { name: true } },
          },
        });
        if (!existing) {
          throw new HttpException('Invitation not found', HttpStatus.NOT_FOUND);
        }
        if (existing.status === 'ACCEPTED') {
          throw new HttpException(
            'Cannot resend an already accepted invitation',
            HttpStatus.BAD_REQUEST,
          );
        }

        const rawToken = randomBytes(32).toString('hex');
        const hashedToken = hashInvitationToken(rawToken);
        const expiresAt = new Date();
        expiresAt.setDate(expiresAt.getDate() + 7);

        const updated = await tx.invitation.update({
          where: { id: invitationId },
          data: {
            token: hashedToken,
            expiresAt,
            status: 'PENDING',
            revokedAt: null,
          },
        });

        await tx.auditLog
          .create({
            data: {
              tenantId,
              userId: actorUserId || null,
              action: 'INVITATION_RESENT',
              module: 'Employees',
              details: {
                invitationId,
                email: existing.email,
              },
            },
          })
          .catch(() => {});

        return {
          id: updated.id,
          email: updated.email,
          name: updated.name || updated.email.split('@')[0],
          roleName: existing.role?.name || 'Employee',
          designation: updated.designation,
          companyName: existing.tenant?.name || 'ClixPro Workspace',
          expiresAt: updated.expiresAt.toISOString(),
          inviteToken: rawToken,
          inviteUrl: this.buildInviteUrl(rawToken),
        };
      },
    );

    if (this.emailService) {
      await this.emailService
        .sendMail({
          to: result.email,
          subject: `Reminder: You're invited to join ${result.companyName} on ClixPro CRM`,
          html: `
            <div style="font-family: Inter, Arial, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px;">
              <h2 style="margin: 0 0 12px;">Invitation Reminder: ${result.companyName}</h2>
              <p style="color: #475569; line-height: 1.6;">
                Hi ${result.name},<br/>
                Your invitation to join <strong>${result.companyName}</strong> as <strong>${result.roleName}</strong> has been refreshed.
              </p>
              <p style="margin: 24px 0;">
                <a href="${result.inviteUrl}" style="background: #111827; color: #ffffff; padding: 12px 20px; border-radius: 8px; text-decoration: none; display: inline-block; font-weight: 600;">
                  Accept Invitation with Google
                </a>
              </p>
              <p style="color: #64748b; font-size: 13px;">
                Sign in with your Google account (${result.email}). This link expires in 7 days.
              </p>
            </div>
          `,
        })
        .catch(() => {});
    }

    return result;
  }

  async releaseMembership(
    tenantId: string,
    userId: string,
    actorUserId?: string,
  ) {
    return this.prisma.withTenantContext({ tenantId }, async (tx) => {
      const existing = await tx.tenantUser.findFirst({
        where: { tenantId, userId, status: 'ACTIVE' },
        include: { user: true, role: true },
      });
      if (!existing) {
        throw new HttpException(
          'Active employee membership not found',
          HttpStatus.NOT_FOUND,
        );
      }
      if (existing.isOrgOwner) {
        throw new HttpException(
          'Cannot release the active Company Owner. Transfer ownership first.',
          HttpStatus.FORBIDDEN,
        );
      }

      await tx.tenantUser.update({
        where: { id: existing.id },
        data: {
          status: 'INACTIVE',
          releasedAt: new Date(),
        },
      });

      await tx.userSession
        .updateMany({
          where: { userId, revokedAt: null },
          data: { revokedAt: new Date() },
        })
        .catch(() => {});

      await tx.auditLog
        .create({
          data: {
            tenantId,
            userId: actorUserId || null,
            targetUserId: userId,
            action: 'MEMBERSHIP_RELEASED',
            module: 'Employees',
            details: {
              email: existing.user?.email,
              roleName: existing.role?.name,
            },
          },
        })
        .catch(() => {});

      await Promise.all([
        invalidateTokenUserCacheAsync(userId),
        invalidateUserTenantCacheAsync(userId),
        invalidateGetMeCacheAsync(userId),
      ]);

      return { id: userId, released: true };
    });
  }

  async updateEmployee(
    tenantId: string,
    userId: string,
    actorRole: string,
    data: { name?: string; email?: string; role?: string },
  ) {
    if (
      data.role &&
      (data.role.toUpperCase() === 'SUPER_ADMIN' ||
        data.role.toUpperCase() === 'SUPER ADMIN')
    ) {
      throw new HttpException(
        'SUPER_ADMIN is a platform-level role and cannot be assigned by an organization admin.',
        HttpStatus.FORBIDDEN,
      );
    }

    if (data.role === 'ADMIN' && actorRole !== 'ADMIN') {
      throw new HttpException(
        'Only ADMIN can assign the ADMIN role',
        HttpStatus.FORBIDDEN,
      );
    }

    return this.prisma.withTenantContext({ tenantId }, async (tx) => {
      const existingUser = await tx.tenantUser.findFirst({
        where: { userId, tenantId },
        include: { user: true, role: true },
      });

      if (!existingUser) {
        throw new HttpException('Employee not found', HttpStatus.NOT_FOUND);
      }

      if (
        existingUser.isOrgOwner &&
        data.role !== undefined &&
        data.role !== existingUser.role?.name
      ) {
        throw new HttpException(
          'Cannot demote the active Organization Owner. Transfer ownership first.',
          HttpStatus.FORBIDDEN,
        );
      }

      if (existingUser.role?.name === 'ADMIN' && actorRole !== 'ADMIN') {
        throw new HttpException(
          'Only an ADMIN can modify an ADMIN',
          HttpStatus.FORBIDDEN,
        );
      }

      const userData: Prisma.UserUpdateInput = {};
      if (data.name) userData.name = data.name;
      if (data.email) userData.email = data.email;

      if (Object.keys(userData).length > 0) {
        await tx.user.update({
          where: { id: userId },
          data: userData,
        });
      }

      if (data.role !== undefined && data.role !== existingUser.role.name) {
        if (existingUser.role.name === 'ADMIN') {
          const adminCount = await tx.tenantUser.count({
            where: { tenantId, role: { name: 'ADMIN' }, status: 'ACTIVE' },
          });
          if (adminCount <= 1) {
            throw new HttpException(
              'Cannot demote the last active ADMIN.',
              HttpStatus.BAD_REQUEST,
            );
          }
        }

        let finalRoleId: string = data.role;
        const roleObj = await tx.role.findFirst({
          where: { tenantId, name: data.role },
        });
        if (roleObj) finalRoleId = roleObj.id;

        await tx.tenantUser.update({
          where: { id: existingUser.id },
          data: { roleId: finalRoleId },
        });
      }

      await Promise.all([
        invalidateTokenUserCacheAsync(userId),
        invalidateUserTenantCacheAsync(userId),
        invalidateGetMeCacheAsync(userId),
      ]);

      return { id: userId };
    });
  }

  async patchEmployeeStatus(
    tenantId: string,
    userId: string,
    actorRole: string,
    status: string,
  ) {
    if (status === 'ACTIVE') {
      await this.entitlementService?.assertWithinLimit(tenantId, 'maxUsers', 1);
    }

    return this.prisma.withTenantContext({ tenantId }, async (tx) => {
      const existingUser = await tx.tenantUser.findFirst({
        where: { userId, tenantId },
        include: { role: true },
      });

      if (!existingUser) {
        throw new HttpException('Employee not found', HttpStatus.NOT_FOUND);
      }

      if (existingUser.isOrgOwner && status === 'INACTIVE') {
        throw new HttpException(
          'Cannot deactivate the active Organization Owner. Transfer ownership first.',
          HttpStatus.FORBIDDEN,
        );
      }

      if (existingUser.role.name === 'ADMIN' && actorRole !== 'ADMIN') {
        throw new HttpException(
          'Only an ADMIN can deactivate an ADMIN',
          HttpStatus.FORBIDDEN,
        );
      }

      if (existingUser.role.name === 'ADMIN' && status === 'INACTIVE') {
        const adminCount = await tx.tenantUser.count({
          where: { tenantId, role: { name: 'ADMIN' }, status: 'ACTIVE' },
        });
        if (adminCount <= 1) {
          throw new HttpException(
            'Cannot deactivate the last active ADMIN.',
            HttpStatus.BAD_REQUEST,
          );
        }
      }

      await tx.user.update({
        where: { id: userId },
        data: { status: status as UserStatus },
      });

      await tx.tenantUser.updateMany({
        where: { userId, tenantId },
        data: { status: status as UserStatus },
      });

      if (status !== 'ACTIVE') {
        await tx.userSession
          .updateMany({
            where: { userId, revokedAt: null },
            data: { revokedAt: new Date() },
          })
          .catch(() => {});
        await invalidateSessionCacheAsync(undefined, userId);
      }

      await Promise.all([
        invalidateTokenUserCacheAsync(userId),
        invalidateUserTenantCacheAsync(userId),
        invalidateGetMeCacheAsync(userId),
      ]);

      return { id: userId };
    });
  }

  async deleteEmployee(tenantId: string, userId: string, actorRole: string) {
    return this.prisma.withTenantContext({ tenantId }, async (tx) => {
      const userRecord = await tx.user.findUnique({
        where: { id: userId },
        select: { isSuperAdmin: true },
      });

      if (userRecord?.isSuperAdmin) {
        throw new HttpException(
          'Cannot delete the Platform Super Admin from workspace employee management.',
          HttpStatus.FORBIDDEN,
        );
      }

      const existingUser = await tx.tenantUser.findFirst({
        where: { userId, tenantId },
        include: { role: true },
      });

      if (!existingUser) {
        throw new HttpException('Employee not found', HttpStatus.NOT_FOUND);
      }

      if (existingUser.isOrgOwner) {
        throw new HttpException(
          'Cannot delete the active Organization Owner. Transfer ownership first.',
          HttpStatus.FORBIDDEN,
        );
      }

      if (existingUser.role.name === 'ADMIN' && actorRole !== 'ADMIN') {
        throw new HttpException(
          'Only an ADMIN can delete an ADMIN',
          HttpStatus.FORBIDDEN,
        );
      }

      if (existingUser.role.name === 'ADMIN') {
        const adminCount = await tx.tenantUser.count({
          where: { tenantId, role: { name: 'ADMIN' }, status: 'ACTIVE' },
        });
        if (adminCount <= 1) {
          throw new HttpException(
            'Cannot delete the last active ADMIN.',
            HttpStatus.BAD_REQUEST,
          );
        }
      }

      const [leadsCount, dealsCount, tasksCount, customersCount] =
        await Promise.all([
          tx.lead.count({
            where: {
              OR: [{ createdById: userId }, { assignedToId: userId }],
              tenantId,
            },
          }),
          tx.deal.count({ where: { ownerId: userId, tenantId } }),
          tx.task.count({
            where: {
              OR: [{ createdById: userId }, { assignedToId: userId }],
              tenantId,
            },
          }),
          tx.customer.count({
            where: { assignedToId: userId, tenantId },
          }),
        ]);

      if (
        leadsCount > 0 ||
        dealsCount > 0 ||
        tasksCount > 0 ||
        customersCount > 0
      ) {
        throw new HttpException(
          'Cannot delete employee with historical CRM activity. Please DEACTIVATE the employee instead to preserve data.',
          HttpStatus.BAD_REQUEST,
        );
      }

      await tx.tenantUser.delete({
        where: { id: existingUser.id },
      });

      const remainingMemberships = await tx.tenantUser.count({
        where: { userId },
      });

      if (remainingMemberships === 0 && !userRecord?.isSuperAdmin) {
        await tx.user.delete({
          where: { id: userId },
        });
      }

      await Promise.all([
        invalidateTokenUserCacheAsync(userId),
        invalidateUserTenantCacheAsync(userId),
        invalidateGetMeCacheAsync(userId),
      ]);

      return { id: userId };
    });
  }
}
