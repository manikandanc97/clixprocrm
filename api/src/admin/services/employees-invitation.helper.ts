import { HttpException, HttpStatus } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataScope } from '@prisma/client';
import { createHash, randomBytes } from 'crypto';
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

export function buildInviteUrl(
  configService: ConfigService,
  rawToken: string,
): string {
  const baseUrl =
    configService.get<string>('FRONTEND_URL') ||
    configService.get<string>('NEXT_PUBLIC_SITE_URL') ||
    'http://localhost:3000';
  return `${baseUrl.replace(/\/+$/, '')}/invite?token=${encodeURIComponent(rawToken)}`;
}

export async function inviteEmployeeHelper(params: {
  prisma: PrismaService;
  configService: ConfigService;
  entitlementService?: SubscriptionEntitlementService;
  emailService?: EmailService;
  tenantId: string;
  email: string;
  roleName: string;
  name?: string;
  options?: InviteEmployeeOptions | string;
}) {
  const {
    prisma,
    configService,
    entitlementService,
    emailService,
    tenantId,
    email,
    roleName,
    name,
    options,
  } = params;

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

  await entitlementService?.assertWithinLimit(tenantId, 'maxUsers', 1);

  const inviteResult = await prisma.withTenantContext(
    { tenantId },
    async (tx) => {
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

      const otherActiveMembership = await prisma.withTenantContext(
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

      const inviteUrl = buildInviteUrl(configService, rawToken);

      return {
        id: invitation.id,
        name: invitation.name || name || normalizedEmail.split('@')[0],
        email: invitation.email,
        role: roleObj.name,
        designation: invitation.designation,
        departmentId: invitation.departmentId,
        departmentName: invitation.department?.name || null,
        dataScope: invitation.dataScope,
        status: 'PENDING',
        expiresAt: invitation.expiresAt.toISOString(),
        createdAt: invitation.createdAt.toISOString(),
        inviteToken: rawToken,
        inviteUrl,
        companyName: invitation.tenant?.name || 'ClixPro Workspace',
      };
    },
  );

  if (emailService) {
    await emailService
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

export async function getInvitationsHelper(
  prisma: PrismaService,
  tenantId: string,
) {
  return prisma.withTenantContext({ tenantId }, async (tx) => {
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

export async function revokeInvitationHelper(
  prisma: PrismaService,
  tenantId: string,
  invitationId: string,
  actorUserId?: string,
) {
  return prisma.withTenantContext({ tenantId }, async (tx) => {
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

export async function resendInvitationHelper(params: {
  prisma: PrismaService;
  configService: ConfigService;
  emailService?: EmailService;
  tenantId: string;
  invitationId: string;
  actorUserId?: string;
}) {
  const {
    prisma,
    configService,
    emailService,
    tenantId,
    invitationId,
    actorUserId,
  } = params;

  const result = await prisma.withTenantContext({ tenantId }, async (tx) => {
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
      inviteUrl: buildInviteUrl(configService, rawToken),
    };
  });

  if (emailService) {
    await emailService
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
