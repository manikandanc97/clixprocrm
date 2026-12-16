import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpException,
  HttpStatus,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type {
  AuthenticatedRequest,
  TenantRequest,
} from '../common/types/request.types';
import {
  assertAuthenticatedRequest,
  assertTenantRequest,
  getRequestIp,
  getRequestUserAgent,
} from '../common/types/request.types';
import {
  checkRateLimit,
  incrementRateLimit,
  RATE_LIMITS,
} from '../common/utils/rate-limit.util';
import { AalGuard } from './aal.guard';
import { MfaService } from './mfa.service';
import { Roles } from './roles.decorator';
import { RolesGuard } from './roles.guard';
import { SupabaseAuthGuard } from './supabase.guard';
import { TenantGuard } from './tenant.guard';

interface VerifyRecoveryCodeBody {
  code?: string;
}

interface DisableMfaBody {
  factorId?: string;
}

interface RecordMfaAuditEventBody {
  event?: 'MFA_ENROLLED' | 'MFA_VERIFIED' | 'MFA_CHALLENGE_FAILED';
  details?: Record<string, unknown>;
}

interface UpdateMfaPolicyBody {
  mfaPolicy?: 'OPTIONAL' | 'REQUIRED';
}

function getHeaderTenantId(req: AuthenticatedRequest): string | undefined {
  const header = req.headers?.['x-tenant-id'];
  if (typeof header === 'string' && header.trim()) {
    return header.trim();
  }
  return req.tenantId;
}

@Controller()
export class MfaController {
  constructor(private readonly mfaService: MfaService) {}

  @UseGuards(SupabaseAuthGuard)
  @Get('auth/mfa/status')
  async getStatus(@Req() req: AuthenticatedRequest) {
    assertAuthenticatedRequest(req);
    const userId = req.user.id || req.user.sub || '';
    const tenantId = getHeaderTenantId(req);
    const result = await this.mfaService.getMfaStatus(userId, tenantId);
    return {
      success: true,
      data: {
        ...result,
        currentAal: req.user.aal || 'aal1',
      },
    };
  }

  @UseGuards(SupabaseAuthGuard)
  @Post('auth/mfa/recovery-codes')
  async generateRecoveryCodes(@Req() req: AuthenticatedRequest) {
    assertAuthenticatedRequest(req);
    const userId = req.user.id || req.user.sub || '';
    const ip = getRequestIp(req);
    const userAgent = getRequestUserAgent(req);

    const result = await this.mfaService.generateRecoveryCodes(
      userId,
      userId,
      ip,
      userAgent,
    );

    return {
      success: true,
      data: result,
    };
  }

  @UseGuards(SupabaseAuthGuard)
  @Post('auth/mfa/recovery-verify')
  async verifyRecoveryCode(
    @Req() req: AuthenticatedRequest,
    @Body() body: VerifyRecoveryCodeBody,
  ) {
    assertAuthenticatedRequest(req);
    const ip = getRequestIp(req);
    const userId = req.user.id || req.user.sub || '';
    const identifier = `auth:mfa:recovery:${ip || '127.0.0.1'}:${userId}`;

    const rateLimit = await checkRateLimit(
      identifier,
      RATE_LIMITS.MFA_RECOVERY,
    );
    if (!rateLimit.allowed) {
      const waitSec = Math.ceil(
        Math.max(0, rateLimit.resetTime - Date.now()) / 1000,
      );
      throw new HttpException(
        {
          success: false,
          error: 'Too Many Requests',
          message: `Too many recovery attempts. Please wait ${waitSec} seconds before trying again.`,
          retryAfter: waitSec,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    await incrementRateLimit(identifier, RATE_LIMITS.MFA_RECOVERY);

    const userAgent = getRequestUserAgent(req);
    const result = await this.mfaService.verifyAndConsumeRecoveryCode(
      userId,
      body?.code || '',
      ip,
      userAgent,
    );

    return {
      success: true,
      data: result,
    };
  }

  @UseGuards(SupabaseAuthGuard, AalGuard)
  @Post('auth/mfa/disable')
  async disableMfa(
    @Req() req: AuthenticatedRequest,
    @Body() body: DisableMfaBody,
  ) {
    assertAuthenticatedRequest(req);
    const userId = req.user.id || req.user.sub || '';
    const tenantId = getHeaderTenantId(req);
    const ip = getRequestIp(req);
    const userAgent = getRequestUserAgent(req);

    const result = await this.mfaService.disableMfa(
      userId,
      tenantId,
      body?.factorId,
      ip,
      userAgent,
    );

    return {
      success: true,
      data: result,
    };
  }

  @UseGuards(SupabaseAuthGuard)
  @Post('auth/mfa/audit-event')
  async recordAuditEvent(
    @Req() req: AuthenticatedRequest,
    @Body() body: RecordMfaAuditEventBody,
  ) {
    assertAuthenticatedRequest(req);
    const userId = req.user.id || req.user.sub || '';
    const tenantId = getHeaderTenantId(req);
    const ip = getRequestIp(req);
    const userAgent = getRequestUserAgent(req);

    if (!body?.event) {
      throw new BadRequestException('Event name is required');
    }

    const aal = req.user.aal || 'aal1';

    const result = await this.mfaService.recordAuditEvent(
      userId,
      body.event,
      body.details || {},
      tenantId,
      ip,
      userAgent,
      aal,
    );

    return {
      success: true,
      data: result,
    };
  }

  @UseGuards(SupabaseAuthGuard, TenantGuard, RolesGuard, AalGuard)
  @Roles('ADMIN')
  @Patch('crm/settings/mfa-policy')
  async updateMfaPolicy(
    @Req() req: TenantRequest,
    @Body() body: UpdateMfaPolicyBody,
  ) {
    assertTenantRequest(req);
    const actorUserId = req.user.id || req.user.sub || '';
    const tenantId = req.tenantId;
    const policy = body?.mfaPolicy;

    if (!policy || !['OPTIONAL', 'REQUIRED'].includes(policy)) {
      throw new BadRequestException(
        'Valid mfaPolicy ("OPTIONAL" or "REQUIRED") is required',
      );
    }

    const ip = getRequestIp(req);
    const userAgent = getRequestUserAgent(req);

    const result = await this.mfaService.updateTenantMfaPolicy(
      tenantId,
      actorUserId,
      policy,
      ip,
      userAgent,
    );

    return {
      success: true,
      data: result,
    };
  }
}
