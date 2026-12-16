import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  Optional,
  forwardRef,
} from '@nestjs/common';
import { createClient } from '@supabase/supabase-js';
import { getErrorMessage } from '../common/types/error.types';
import { SubscriptionEntitlementService } from '../common/plans/subscription-entitlement.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  acceptInvitationHelper,
  getPendingInvitationsForEmailHelper,
  previewInvitationByTokenHelper,
} from './auth-invitation.helper';
import { registerWorkspaceHelper } from './auth-registration.helper';
import {
  handlePasswordChangedHelper,
  handlePasswordResetHelper,
} from './auth-security-events.helper';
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
import type { AuthenticatedUser } from './supabase-guard-cache.util';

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

  private async resolveSuperAdminOwnMembership(userId: string) {
    try {
      if (typeof this.prisma.withTenantContext === 'function') {
        return await this.prisma.withTenantContext({ userId }, async (tx) => {
          if (typeof tx.tenantUser?.findFirst !== 'function') {
            return null;
          }
          return tx.tenantUser.findFirst({
            where: { userId, status: 'ACTIVE' },
            include: {
              role: { include: { permissions: true } },
              tenant: true,
            },
          });
        });
      }
      if (typeof this.prisma.tenantUser?.findFirst === 'function') {
        return await this.prisma.tenantUser.findFirst({
          where: { userId, status: 'ACTIVE' },
          include: {
            role: { include: { permissions: true } },
            tenant: true,
          },
        });
      }
      return null;
    } catch (err: unknown) {
      this.logger.warn(
        `Failed to resolve Super Admin own-company membership: ${err instanceof Error ? err.message : 'unknown error'}`,
      );
      return null;
    }
  }

  async getMe(
    userId: string,
    tenantId?: string,
    email?: string,
    userHint?: Partial<AuthenticatedUser>,
  ) {
    const cached = await getCachedUserProfileAsync(userId, tenantId);
    if (cached) {
      return cached;
    }

    const preFetchVersions = await getUserAndTenantVersions(userId, tenantId);

    // 0. Fast-path: If userHint from SupabaseAuthGuard is already DB-verified Super Admin, resolve own-company membership and build profile
    const hintCandidate = userHint?.dbUser || userHint;
    if (hintCandidate && hintCandidate.isSuperAdmin) {
      const ownMembership = await this.resolveSuperAdminOwnMembership(
        hintCandidate.id || userId,
      );
      const result = buildSuperAdminProfile(
        {
          ...hintCandidate,
          id: hintCandidate.id || userId,
        },
        ownMembership,
      );
      await setCachedUserProfileAsync(
        userId,
        tenantId,
        result,
        preFetchVersions,
      );
      return result;
    }

    // Fast-path: check if user is Super Admin via lean query to avoid expensive joins for non-super-admins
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
      const ownMembership = await this.resolveSuperAdminOwnMembership(
        leanUser.id || userId,
      );
      const result = buildSuperAdminProfile(leanUser, ownMembership);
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
    if (user && user.isSuperAdmin) {
      if (user.status !== 'ACTIVE') {
        throw new ForbiddenException(
          'Your platform administrator account is suspended.',
        );
      }
      const result = buildSuperAdminProfile(
        user,
        user.memberships?.[0] ?? null,
      );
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
        (m) => m.tenantId === tenantId,
      );
      if (!requestedMembership) {
        throw new ForbiddenException('Invalid or unauthorized tenant');
      }
    }

    const membership = tenantId
      ? user.memberships.find((m) => m.tenantId === tenantId)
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
    await setCachedUserProfileAsync(userId, tenantId, result, preFetchVersions);
    return result;
  }

  async updateMe(
    userId: string,
    data: { name?: string; phone?: string | null; avatar?: string | null },
  ) {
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
      } catch (err: unknown) {
        this.logger.warn(
          `[MEDIA QUEUE] Failed to enqueue avatar media job; falling back to synchronous processing: ${getErrorMessage(err)}`,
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
    return registerWorkspaceHelper({
      prisma: this.prisma,
      brandingService: this.brandingService,
      logger: this.logger,
      data,
      reqInfo,
    });
  }

  async getPendingInvitationsForEmail(email: string) {
    return getPendingInvitationsForEmailHelper(this.prisma, email);
  }

  async previewInvitationByToken(
    rawToken: string,
    authenticatedEmail?: string,
  ) {
    return previewInvitationByTokenHelper(
      this.prisma,
      rawToken,
      authenticatedEmail,
    );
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
    return acceptInvitationHelper(this.prisma, this.entitlementService, params);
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
          async (tx) => {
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
          async (tx) => {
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
          const supabaseAdmin = createClient(supabaseUrl, supabaseKey, {
            auth: { autoRefreshToken: false, persistSession: false },
          });
          await supabaseAdmin.auth.admin.deleteUser(userId);
        }
      } catch (authErr: unknown) {
        this.logger.warn(
          `Supabase Auth admin deleteUser warning for userId: ${userId}: ${getErrorMessage(authErr)}`,
        );
      }

      // Invalidate memory & distributed caches
      await invalidateGetMeCacheAsync(userId);
      try {
        await invalidateUserTenantCacheAsync(userId);
      } catch {
        // Ignore cache invalidation errors after committed deletion
      }

      this.logger.log(
        `Account deletion transaction committed successfully for tenantId: ${tenantId}, userId: ${userId}`,
      );

      return {
        success: true,
        message:
          'Your account and workspace data have been permanently deleted.',
      };
    } catch (error: unknown) {
      this.logger.error(
        `Account deletion transaction failed for tenantId: ${tenantId}, userId: ${userId}: ${getErrorMessage(error)}`,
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
    return handlePasswordChangedHelper({
      prisma: this.prisma,
      logger: this.logger,
      userId,
      currentSessionId,
      reqIp,
      userAgent,
    });
  }

  async handlePasswordReset(
    userId: string,
    currentSessionId?: string,
    reqIp?: string,
    userAgent?: string,
  ) {
    return handlePasswordResetHelper({
      prisma: this.prisma,
      logger: this.logger,
      userId,
      currentSessionId,
      reqIp,
      userAgent,
    });
  }
}
