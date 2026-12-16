import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpException,
  HttpStatus,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { getErrorMessage } from '../common/types/error.types';
import type {
  AuthenticatedRequest,
  PublicRequest,
  TenantRequest,
} from '../common/types/request.types';
import {
  assertAuthenticatedRequest,
  assertTenantRequest,
  getRequestIp,
  getRequestUserAgent,
} from '../common/types/request.types';
import {
  RATE_LIMITS,
  checkRateLimit,
  incrementRateLimit,
} from '../common/utils/rate-limit.util';
import { AalGuard } from './aal.guard';
import { AuthService } from './auth.service';
import { SessionsService } from './sessions.service';
import {
  SupabaseAuthGuard,
  invalidateSessionCacheAsync,
  invalidateTokenUserCacheAsync,
} from './supabase.guard';
import { TenantGuard, invalidateUserTenantCacheAsync } from './tenant.guard';
import { invalidateGetMeCacheAsync } from './auth-profile-cache.util';

interface MultipartFilePart {
  type: string;
  fieldname: string;
  filename?: string;
  value?: unknown;
  toBuffer: () => Promise<Buffer>;
}

type MultipartAuthenticatedRequest = AuthenticatedRequest & {
  isMultipart?: () => boolean;
  file?: () => Promise<
    { toBuffer: () => Promise<Buffer>; filename?: string } | undefined
  >;
  parts?: () => AsyncIterable<MultipartFilePart>;
};

interface UpdateMeBody {
  name?: string;
  phone?: string | null;
  avatar?: string | null;
}

interface UploadAvatarBody {
  fileData?: string;
  fileName?: string;
}

interface EmailRateLimitBody {
  email?: string;
}

interface OnboardingBody {
  companyName?: string;
  logoData?: string;
  logoFilename?: string;
}

interface AcceptInvitationBody {
  token?: string;
  invitationId?: string;
}

interface DeleteAccountBody {
  confirm1?: string;
  confirm2?: string;
}

function getMetadataString(
  metadata: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const val = metadata?.[key];
  return typeof val === 'string' && val.length > 0 ? val : undefined;
}

@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly sessionsService: SessionsService,
  ) {}

  @UseGuards(SupabaseAuthGuard)
  @Get('security/activity')
  async getSecurityActivity(
    @Req() req: AuthenticatedRequest,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    assertAuthenticatedRequest(req);
    const userId = req.user.id || req.user.sub || '';
    const ip = getRequestIp(req) || '127.0.0.1';
    const identifier = `auth:security:activity:${userId}:${ip}`;

    const rateLimit = await checkRateLimit(
      identifier,
      RATE_LIMITS.SECURITY_ACTIVITY,
    );
    if (!rateLimit.allowed) {
      const waitSec = Math.ceil(
        Math.max(0, rateLimit.resetTime - Date.now()) / 1000,
      );
      throw new HttpException(
        {
          success: false,
          error: 'Too Many Requests',
          message: `Too many security activity requests. Please wait ${waitSec} seconds before trying again.`,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    await incrementRateLimit(identifier, RATE_LIMITS.SECURITY_ACTIVITY);

    const currentSessionId = req.sessionId || req.user?.sessionId;
    const result = await this.sessionsService.getSecurityActivity(
      userId,
      currentSessionId,
      page ? parseInt(page, 10) : 1,
      limit ? parseInt(limit, 10) : 20,
    );

    return {
      success: true,
      data: result,
    };
  }

  @UseGuards(SupabaseAuthGuard)
  @Get('me')
  async getMe(@Req() req: AuthenticatedRequest) {
    assertAuthenticatedRequest(req);
    const userId = req.user.id || req.user.sub || '';
    const result = await this.authService.getMe(
      userId,
      req.tenantId,
      req.user.email,
      req.user,
    );
    return { success: true, data: result };
  }

  @UseGuards(SupabaseAuthGuard)
  @Patch('me')
  async updateMe(@Req() req: AuthenticatedRequest, @Body() body: UpdateMeBody) {
    assertAuthenticatedRequest(req);
    const userId = req.user.id || req.user.sub || '';
    const result = await this.authService.updateMe(userId, body);
    return { success: true, data: result };
  }

  @UseGuards(SupabaseAuthGuard)
  @Post('avatar')
  async uploadAvatar(
    @Req() req: MultipartAuthenticatedRequest,
    @Body() body: UploadAvatarBody,
  ) {
    assertAuthenticatedRequest(req);
    let fileBuffer: Buffer | null = null;
    let filename = 'avatar.png';

    // 1. Check if sent as base64 in body (JSON)
    if (body?.fileData) {
      const base64Data = body.fileData.includes(';base64,')
        ? body.fileData.split(';base64,')[1]
        : body.fileData;
      fileBuffer = Buffer.from(base64Data, 'base64');
      filename = body.fileName || filename;
    }

    // 2. Check if multipart/form-data
    if (
      !fileBuffer &&
      typeof req.isMultipart === 'function' &&
      req.isMultipart() &&
      typeof req.file === 'function'
    ) {
      try {
        const file = await req.file();
        if (file) {
          fileBuffer = await file.toBuffer();
          filename = file.filename || filename;
        }
      } catch (err: unknown) {
        throw new BadRequestException(
          `Failed to read multipart upload: ${getErrorMessage(err)}`,
        );
      }
    }

    if (!fileBuffer || fileBuffer.length === 0) {
      throw new BadRequestException('No image file was provided');
    }

    const userId = req.user.id || req.user.sub || '';
    const tenantId = req.tenantId || 'system';
    const result = await this.authService.uploadAvatar(
      userId,
      fileBuffer,
      filename,
      tenantId,
    );

    return { success: true, data: result };
  }

  private assertPasswordEndpointsAllowed() {
    if (
      process.env.ENFORCE_GOOGLE_ONLY_AUTH === 'true' ||
      process.env.NODE_ENV !== 'test'
    ) {
      throw new ForbiddenException(
        'Password-based authentication is disabled. Please sign in with Google.',
      );
    }
  }

  @Post('login')
  async loginRateLimit(
    @Req() req: PublicRequest,
    @Body() body: EmailRateLimitBody,
  ) {
    this.assertPasswordEndpointsAllowed();
    const ip = getRequestIp(req) || '127.0.0.1';
    const email = (body?.email || '').trim().toLowerCase();
    const identifier = `auth:login:${ip}:${email || 'unknown'}`;

    const rateLimit = await checkRateLimit(identifier, RATE_LIMITS.LOGIN);
    if (!rateLimit.allowed) {
      const waitSec = Math.ceil(
        Math.max(0, rateLimit.resetTime - Date.now()) / 1000,
      );
      throw new HttpException(
        {
          success: false,
          error: 'Too Many Requests',
          message: `Too many login attempts. Please wait ${waitSec} seconds before trying again.`,
          retryAfter: waitSec,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    await incrementRateLimit(identifier, RATE_LIMITS.LOGIN);

    return { success: true, message: 'Login rate limit check passed' };
  }

  @Post('register')
  async registerRateLimit(@Req() req: PublicRequest) {
    this.assertPasswordEndpointsAllowed();
    const ip = getRequestIp(req) || '127.0.0.1';
    const identifier = `auth:register:${ip}`;

    const rateLimit = await checkRateLimit(identifier, RATE_LIMITS.REGISTER);
    if (!rateLimit.allowed) {
      const waitSec = Math.ceil(
        Math.max(0, rateLimit.resetTime - Date.now()) / 1000,
      );
      throw new HttpException(
        {
          success: false,
          error: 'Too Many Requests',
          message: `Too many registration attempts. Please wait ${waitSec} seconds before trying again.`,
          retryAfter: waitSec,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    await incrementRateLimit(identifier, RATE_LIMITS.REGISTER);

    return { success: true, message: 'Register rate limit check passed' };
  }

  @Post('forgot-password')
  async forgotPasswordRateLimit(
    @Req() req: PublicRequest,
    @Body() body: EmailRateLimitBody,
  ) {
    this.assertPasswordEndpointsAllowed();
    const ip = getRequestIp(req) || '127.0.0.1';
    const email = (body?.email || '').trim().toLowerCase();
    const identifier = `auth:forgot-password:${ip}:${email || 'unknown'}`;

    const rateLimit = await checkRateLimit(
      identifier,
      RATE_LIMITS.FORGOT_PASSWORD,
    );
    if (!rateLimit.allowed) {
      const waitSec = Math.ceil(
        Math.max(0, rateLimit.resetTime - Date.now()) / 1000,
      );
      throw new HttpException(
        {
          success: false,
          error: 'Too Many Requests',
          message: `Too many password reset requests. Please wait ${waitSec} seconds before trying again.`,
          retryAfter: waitSec,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    await incrementRateLimit(identifier, RATE_LIMITS.FORGOT_PASSWORD);

    return { success: true, message: 'Password reset rate limit check passed' };
  }

  @Post('reset-password')
  async resetPasswordRateLimit(@Req() req: PublicRequest) {
    this.assertPasswordEndpointsAllowed();
    const ip = getRequestIp(req) || '127.0.0.1';
    const identifier = `auth:reset-password:${ip}`;

    const rateLimit = await checkRateLimit(
      identifier,
      RATE_LIMITS.RESET_PASSWORD,
    );
    if (!rateLimit.allowed) {
      const waitSec = Math.ceil(
        Math.max(0, rateLimit.resetTime - Date.now()) / 1000,
      );
      throw new HttpException(
        {
          success: false,
          error: 'Too Many Requests',
          message: `Too many password update attempts. Please wait ${waitSec} seconds before trying again.`,
          retryAfter: waitSec,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    await incrementRateLimit(identifier, RATE_LIMITS.RESET_PASSWORD);

    return {
      success: true,
      message: 'Password update rate limit check passed',
    };
  }

  @UseGuards(SupabaseAuthGuard)
  @Post('change-password')
  async changePassword(@Req() req: AuthenticatedRequest) {
    this.assertPasswordEndpointsAllowed();
    assertAuthenticatedRequest(req);
    const userId = req.user.id || req.user.sub || '';
    const ip = getRequestIp(req);
    const userAgent = getRequestUserAgent(req);
    const identifier = `auth:change-password:${userId}:${ip || '127.0.0.1'}`;

    const rateLimit = await checkRateLimit(
      identifier,
      RATE_LIMITS.CHANGE_PASSWORD,
    );
    if (!rateLimit.allowed) {
      const waitSec = Math.ceil(
        Math.max(0, rateLimit.resetTime - Date.now()) / 1000,
      );
      throw new HttpException(
        {
          success: false,
          error: 'Too Many Requests',
          message: `Too many password change attempts. Please wait ${waitSec} seconds before trying again.`,
          retryAfter: waitSec,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    await incrementRateLimit(identifier, RATE_LIMITS.CHANGE_PASSWORD);

    const currentSessionId = req.sessionId || req.user.sessionId;
    const result = await this.authService.handlePasswordChanged(
      userId,
      currentSessionId,
      ip,
      userAgent,
    );

    return {
      success: true,
      data: result,
      message: result.message,
    };
  }

  @UseGuards(SupabaseAuthGuard)
  @Post('password-reset-completed')
  async passwordResetCompleted(@Req() req: AuthenticatedRequest) {
    this.assertPasswordEndpointsAllowed();
    assertAuthenticatedRequest(req);
    const userId = req.user.id || req.user.sub || '';
    const ip = getRequestIp(req);
    const userAgent = getRequestUserAgent(req);

    const currentSessionId = req.sessionId || req.user.sessionId;
    const result = await this.authService.handlePasswordReset(
      userId,
      currentSessionId,
      ip,
      userAgent,
    );

    return {
      success: true,
      data: result,
      message: result.message,
    };
  }

  @UseGuards(SupabaseAuthGuard)
  @Post('logout')
  async logout(@Req() req: AuthenticatedRequest) {
    const userId = req?.user?.id || req?.user?.sub;
    const currentSessionId = req?.sessionId || req?.user?.sessionId;
    const ip = req?.headers ? getRequestIp(req) : '127.0.0.1';
    const userAgent = req?.headers ? getRequestUserAgent(req) : undefined;

    if (userId) {
      await Promise.all([
        invalidateTokenUserCacheAsync(userId),
        invalidateUserTenantCacheAsync(userId),
        invalidateGetMeCacheAsync(userId),
      ]);
    }
    if (currentSessionId && userId && this.sessionsService) {
      await invalidateSessionCacheAsync(currentSessionId, userId);
      await this.sessionsService
        .revokeSessionBySessionId(userId, currentSessionId, ip, userAgent)
        .catch(() => {});
    }
    return { success: true, message: 'Logged out successfully' };
  }

  @UseGuards(SupabaseAuthGuard)
  @Post('onboarding')
  async onboarding(
    @Req() req: MultipartAuthenticatedRequest,
    @Body() body: OnboardingBody,
  ) {
    assertAuthenticatedRequest(req);
    const ip = getRequestIp(req);
    const userId = req.user.id || req.user.sub || '';
    const identifier = `auth:onboarding:${ip || '127.0.0.1'}:${userId}`;

    const rateLimit = await checkRateLimit(identifier, RATE_LIMITS.REGISTER);
    if (!rateLimit.allowed) {
      const waitSec = Math.ceil(
        Math.max(0, rateLimit.resetTime - Date.now()) / 1000,
      );
      throw new HttpException(
        {
          success: false,
          error: 'Too Many Requests',
          message: `Too many onboarding attempts. Please wait ${waitSec} seconds before trying again.`,
          retryAfter: waitSec,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    await incrementRateLimit(identifier, RATE_LIMITS.REGISTER);

    let companyName = body?.companyName || '';
    let logoFile: { buffer: Buffer; filename?: string } | null = null;

    // 1. Check if multipart/form-data
    if (
      typeof req.isMultipart === 'function' &&
      req.isMultipart() &&
      typeof req.parts === 'function'
    ) {
      try {
        const parts = req.parts();
        for await (const part of parts) {
          if (part.type === 'file' && part.fieldname === 'logo') {
            const buffer = await part.toBuffer();
            if (buffer && buffer.length > 0) {
              logoFile = {
                buffer,
                filename: part.filename || 'logo.png',
              };
            }
          } else if (
            part.type === 'field' &&
            part.fieldname === 'companyName' &&
            typeof part.value === 'string'
          ) {
            companyName = part.value;
          }
        }
      } catch {
        // Fall back to body if parts fail
      }
    }

    // 2. Check if sent as base64 in JSON body
    if (!logoFile && body?.logoData) {
      const base64Data = body.logoData.includes(';base64,')
        ? body.logoData.split(';base64,')[1]
        : body.logoData;
      logoFile = {
        buffer: Buffer.from(base64Data, 'base64'),
        filename: body.logoFilename || 'logo.png',
      };
    }

    const name =
      getMetadataString(req.user.user_metadata, 'name') ||
      getMetadataString(req.user.user_metadata, 'full_name') ||
      req.user.email?.split('@')[0] ||
      'User';
    const email = req.user.email || '';
    const userAgent = getRequestUserAgent(req);

    const result = await this.authService.register(
      { userId, name, email, companyName, logoFile },
      { ip, userAgent },
    );
    return { success: true, data: result, message: 'Onboarding successful' };
  }

  @UseGuards(SupabaseAuthGuard)
  @Get('invitations/pending')
  async getPendingInvitations(@Req() req: AuthenticatedRequest) {
    assertAuthenticatedRequest(req);
    const email = req.user.email || '';
    const invitations =
      await this.authService.getPendingInvitationsForEmail(email);
    return { success: true, data: { invitations } };
  }

  @UseGuards(SupabaseAuthGuard)
  @Get('invitations/preview')
  async previewInvitation(
    @Req() req: AuthenticatedRequest,
    @Query('token') token: string,
  ) {
    assertAuthenticatedRequest(req);
    const invitation = await this.authService.previewInvitationByToken(
      token,
      req.user.email,
    );
    return { success: true, data: { invitation } };
  }

  @UseGuards(SupabaseAuthGuard)
  @Post('invitations/accept')
  async acceptInvitation(
    @Req() req: AuthenticatedRequest,
    @Body() body: AcceptInvitationBody,
  ) {
    assertAuthenticatedRequest(req);
    const userId = req.user.id || req.user.sub || '';
    const email = req.user.email || '';
    const name =
      getMetadataString(req.user.user_metadata, 'name') ||
      getMetadataString(req.user.user_metadata, 'full_name') ||
      email.split('@')[0];
    const ip = getRequestIp(req);
    const userAgent = getRequestUserAgent(req);

    const result = await this.authService.acceptInvitation({
      userId,
      email,
      name,
      token: body?.token,
      invitationId: body?.invitationId,
      ip,
      userAgent,
    });
    return {
      success: true,
      data: result,
      message: 'Invitation accepted successfully',
    };
  }

  @UseGuards(SupabaseAuthGuard, TenantGuard, AalGuard)
  @Delete('account')
  async deleteAccount(
    @Req() req: TenantRequest,
    @Body() body: DeleteAccountBody,
  ) {
    assertTenantRequest(req);
    const userId = req.user.id || req.user.sub || '';
    const tenantId = req.tenantId;
    const result = await this.authService.deleteAccount(
      userId,
      tenantId,
      body || {},
    );
    return result;
  }
}
