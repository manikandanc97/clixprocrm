import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { SubscriptionEntitlementService } from '../common/plans/subscription-entitlement.service';
import { PrismaService } from '../prisma/prisma.service';
import { invalidateGetMeCacheAsync } from './auth-profile-cache.util';
import { invalidateUserTenantCacheAsync } from './tenant.guard';

export async function getPendingInvitationsForEmailHelper(
  prisma: PrismaService,
  email: string,
) {
  const normalizedEmail = (email || '').toLowerCase().trim();
  if (!normalizedEmail) return [];

  return prisma.withTenantContext({ isSuperAdmin: true }, async (tx) => {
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

    return invitations.map((inv) => ({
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

export async function previewInvitationByTokenHelper(
  prisma: PrismaService,
  rawToken: string,
  authenticatedEmail?: string,
) {
  const trimmed = (rawToken || '').trim();
  if (!trimmed) {
    throw new BadRequestException('Invitation token is required');
  }
  const tokenHash = crypto.createHash('sha256').update(trimmed).digest('hex');

  return prisma.withTenantContext({ isSuperAdmin: true }, async (tx) => {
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

export async function acceptInvitationHelper(
  prisma: PrismaService,
  entitlementService: SubscriptionEntitlementService | undefined,
  params: {
    userId: string;
    email: string;
    name?: string;
    token?: string;
    invitationId?: string;
    ip?: string;
    userAgent?: string;
  },
) {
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
    const result = await prisma.withTenantContext(
      { isSuperAdmin: true },
      async (tx) => {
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

        if (entitlementService) {
          await entitlementService.assertWithinLimit(
            invitation.tenantId,
            'maxUsers',
            1,
          );
        }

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
                name:
                  invitation.name ||
                  emailUser.name ||
                  params.name ||
                  'Employee',
              },
              include: { memberships: { where: { status: 'ACTIVE' } } },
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
              include: { memberships: { where: { status: 'ACTIVE' } } },
            });
          }
        }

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
  } catch (error: unknown) {
    const errObj = error as { code?: string; message?: string };
    if (
      errObj?.code === 'P2002' ||
      String(errObj?.message || '').includes(
        'unique_active_tenant_user_per_user',
      )
    ) {
      throw new ConflictException(
        'You already belong to an active company workspace.',
      );
    }
    throw error;
  }
}
