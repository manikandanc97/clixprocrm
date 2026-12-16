import {
  HttpException,
  HttpStatus,
  Injectable,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataScope, Prisma, UserStatus } from '@prisma/client';
import { invalidateGetMeCacheAsync } from '../../auth/auth-profile-cache.util';
import {
  invalidateSessionCacheAsync,
  invalidateTokenUserCacheAsync,
} from '../../auth/supabase.guard';
import { invalidateUserTenantCacheAsync } from '../../auth/tenant.guard';
import { SubscriptionEntitlementService } from '../../common/plans/subscription-entitlement.service';
import { EmailService } from '../../common/services/email.service';
import { PrismaService } from '../../prisma/prisma.service';
import {
  InviteEmployeeOptions,
  getInvitationsHelper,
  hashInvitationToken,
  inviteEmployeeHelper,
  resendInvitationHelper,
  revokeInvitationHelper,
} from './employees-invitation.helper';

export { hashInvitationToken };
export type { InviteEmployeeOptions };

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
      const searchTrimmed = search?.trim() || '';

      const where: Prisma.UserWhereInput = {
        memberships: { some: { tenantId } },
      };

      if (searchTrimmed) {
        where.OR = [
          { name: { contains: searchTrimmed, mode: 'insensitive' } },
          { email: { contains: searchTrimmed, mode: 'insensitive' } },
          { phone: { contains: searchTrimmed, mode: 'insensitive' } },
          {
            memberships: {
              some: {
                tenantId,
                OR: [
                  {
                    designation: {
                      contains: searchTrimmed,
                      mode: 'insensitive',
                    },
                  },
                  {
                    role: {
                      name: { contains: searchTrimmed, mode: 'insensitive' },
                    },
                  },
                  {
                    department: {
                      name: { contains: searchTrimmed, mode: 'insensitive' },
                    },
                  },
                ],
              },
            },
          },
        ];
      }

      const [users, total] = await Promise.all([
        tx.user.findMany({
          where,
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
          where,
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

  async inviteEmployee(
    tenantId: string,
    email: string,
    roleName: string,
    name?: string,
    options?: InviteEmployeeOptions | string,
  ) {
    return inviteEmployeeHelper({
      prisma: this.prisma,
      configService: this.configService,
      entitlementService: this.entitlementService,
      emailService: this.emailService,
      tenantId,
      email,
      roleName,
      name,
      options,
    });
  }

  async getInvitations(tenantId: string) {
    return getInvitationsHelper(this.prisma, tenantId);
  }

  async revokeInvitation(
    tenantId: string,
    invitationId: string,
    actorUserId?: string,
  ) {
    return revokeInvitationHelper(
      this.prisma,
      tenantId,
      invitationId,
      actorUserId,
    );
  }

  async resendInvitation(
    tenantId: string,
    invitationId: string,
    actorUserId?: string,
  ) {
    return resendInvitationHelper({
      prisma: this.prisma,
      configService: this.configService,
      emailService: this.emailService,
      tenantId,
      invitationId,
      actorUserId,
    });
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
