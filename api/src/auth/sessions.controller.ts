import {
  Controller,
  Delete,
  Get,
  HttpException,
  HttpStatus,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { AuthenticatedRequest } from '../common/types/request.types';
import {
  assertAuthenticatedRequest,
  getRequestIp,
  getRequestUserAgent,
} from '../common/types/request.types';
import {
  checkRateLimit,
  incrementRateLimit,
  RATE_LIMITS,
} from '../common/utils/rate-limit.util';
import { SessionsService } from './sessions.service';
import { SupabaseAuthGuard } from './supabase.guard';

@Controller('auth/sessions')
@UseGuards(SupabaseAuthGuard)
export class SessionsController {
  constructor(private readonly sessionsService: SessionsService) {}

  @Get()
  async getSessions(@Req() req: AuthenticatedRequest) {
    assertAuthenticatedRequest(req);
    const userId = req.user.id || req.user.sub || '';
    const ip = getRequestIp(req) || '127.0.0.1';
    const identifier = `auth:sessions:list:${userId}:${ip}`;

    const rateLimit = await checkRateLimit(
      identifier,
      RATE_LIMITS.SESSIONS_LIST,
    );
    if (!rateLimit.allowed) {
      const waitSec = Math.ceil(
        Math.max(0, rateLimit.resetTime - Date.now()) / 1000,
      );
      throw new HttpException(
        {
          success: false,
          error: 'Too Many Requests',
          message: `Too many session requests. Please wait ${waitSec} seconds before trying again.`,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    await incrementRateLimit(identifier, RATE_LIMITS.SESSIONS_LIST);

    const currentSessionId = req.sessionId || req.user.sessionId;
    const sessions = await this.sessionsService.listUserSessions(
      userId,
      currentSessionId,
    );

    return {
      success: true,
      data: {
        sessions,
        count: sessions.length,
        activeCount: sessions.filter((s) => !s.isRevoked).length,
      },
    };
  }

  @Delete(':id')
  async revokeSession(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
  ) {
    assertAuthenticatedRequest(req);
    const userId = req.user.id || req.user.sub || '';
    const ip = getRequestIp(req);
    const userAgent = getRequestUserAgent(req);
    const identifier = `auth:sessions:revoke:${userId}:${ip || '127.0.0.1'}`;

    const rateLimit = await checkRateLimit(
      identifier,
      RATE_LIMITS.SESSION_REVOKE,
    );
    if (!rateLimit.allowed) {
      const waitSec = Math.ceil(
        Math.max(0, rateLimit.resetTime - Date.now()) / 1000,
      );
      throw new HttpException(
        {
          success: false,
          error: 'Too Many Requests',
          message: `Too many session revocation attempts. Please wait ${waitSec} seconds before trying again.`,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    await incrementRateLimit(identifier, RATE_LIMITS.SESSION_REVOKE);

    const currentSessionId = req.sessionId || req.user.sessionId;
    const result = await this.sessionsService.revokeSession(
      userId,
      id,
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

  @Post('revoke-all-other')
  async revokeAllOtherSessions(@Req() req: AuthenticatedRequest) {
    assertAuthenticatedRequest(req);
    const userId = req.user.id || req.user.sub || '';
    const ip = getRequestIp(req);
    const userAgent = getRequestUserAgent(req);
    const identifier = `auth:sessions:revoke-all:${userId}:${ip || '127.0.0.1'}`;

    const rateLimit = await checkRateLimit(
      identifier,
      RATE_LIMITS.SESSION_REVOKE_ALL,
    );
    if (!rateLimit.allowed) {
      const waitSec = Math.ceil(
        Math.max(0, rateLimit.resetTime - Date.now()) / 1000,
      );
      throw new HttpException(
        {
          success: false,
          error: 'Too Many Requests',
          message: `Too many revoke-all attempts. Please wait ${waitSec} seconds before trying again.`,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    await incrementRateLimit(identifier, RATE_LIMITS.SESSION_REVOKE_ALL);

    const currentSessionId = req.sessionId || req.user.sessionId;
    const result = await this.sessionsService.revokeAllOtherSessions(
      userId,
      currentSessionId || '',
      ip,
      userAgent,
    );

    return {
      success: true,
      data: result,
      message: result.message,
    };
  }
}
