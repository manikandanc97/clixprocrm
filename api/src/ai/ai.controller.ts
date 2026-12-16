import {
  Body,
  Controller,
  Get,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { SupabaseAuthGuard } from '../auth/supabase.guard';
import { TenantGuard } from '../auth/tenant.guard';
import {
  getErrorMessage,
  getErrorStack,
  getErrorStatus,
} from '../common/types/error.types';
import {
  assertAuthenticatedRequest,
  type AuthenticatedRequest,
} from '../common/types/request.types';
import { AiEntitlementService } from './ai-entitlement.service';
import { AiSecurityService } from './ai-security.service';
import { AiService, type AiChatMessageInput } from './ai.service';

interface AiChatBody {
  model?: string;
  capability?: string;
  messages?: AiChatMessageInput[];
}

@UseGuards(SupabaseAuthGuard, TenantGuard)
@Controller('ai')
export class AiController {
  constructor(
    private readonly aiService: AiService,
    private readonly aiSecurityService: AiSecurityService,
    private readonly aiEntitlementService: AiEntitlementService,
  ) {}

  /**
   * Returns ONLY the AI models and capabilities entitled for the current user's workspace plan.
   */
  @Get('models')
  async getEntitledModels(@Req() req: AuthenticatedRequest) {
    assertAuthenticatedRequest(req);
    const isSuperAdmin = req.isSuperAdmin || false;
    const tenantId = isSuperAdmin ? undefined : req.tenantId;
    const entitlements =
      await this.aiEntitlementService.getEffectiveEntitlements(tenantId);
    return {
      success: true,
      data: entitlements,
    };
  }

  @Post('chat')
  async chat(
    @Body() body: AiChatBody,
    @Res() res: FastifyReply,
    @Req() req: AuthenticatedRequest,
  ) {
    assertAuthenticatedRequest(req);
    const startMs = Date.now();
    const tenantId = req.tenantId || '';
    const userId = req.user.id || req.user.sub || '';
    const userRole = req.userRole;
    const isSuperAdmin = req.isSuperAdmin || false;
    const requestedModel = body?.model;
    const capability = body?.capability || 'chat';

    try {
      const messages = body?.messages || [];

      // 1. Authoritative Backend Model Entitlement Validation
      const validatedModel =
        await this.aiEntitlementService.validateModelAccess(
          isSuperAdmin ? undefined : tenantId,
          requestedModel,
          capability,
        );

      const activeModelKey = validatedModel.modelKey;
      const provider = validatedModel.provider || 'google';

      // 2. Build full RBAC and hierarchy security context
      const securityContext = await this.aiSecurityService.buildSecurityContext(
        userId,
        tenantId,
        userRole,
        isSuperAdmin,
      );

      const streamResult = await this.aiService.generateStream(
        messages,
        activeModelKey,
        securityContext,
        provider,
      );

      // Record successful AI usage
      const latencyMs = Date.now() - startMs;
      await this.aiEntitlementService.recordUsage({
        tenantId: tenantId || 'platform',
        userId: userId || 'anonymous',
        modelKey: activeModelKey,
        provider,
        capability,
        latencyMs,
        status: 'SUCCESS',
      });

      // Pipe UI message stream to response (CORS is handled globally by NestJS middleware)
      const pipePromise = streamResult.pipeUIMessageStreamToResponse(res.raw);
      if (pipePromise && typeof pipePromise.catch === 'function') {
        pipePromise.catch((error: unknown) => {
          console.error('[AI CHAT ERROR] Error during streaming:', error);
          const stack = getErrorStack(error);
          if (stack) console.error('[AI CHAT ERROR] Stack:', stack);
        });
      }
    } catch (e: unknown) {
      const errMsg = getErrorMessage(e);
      const errName = e instanceof Error ? e.name : '';
      const latencyMs = Date.now() - startMs;
      await this.aiEntitlementService.recordUsage({
        tenantId: tenantId || 'platform',
        userId: userId || 'anonymous',
        modelKey: requestedModel || 'unknown',
        capability,
        latencyMs,
        status: 'FAILED',
        errorMessage: errMsg,
      });

      console.error('[AI CHAT ERROR] Controller exception:', errMsg);
      let status =
        getErrorStatus(e) ??
        (errName === 'ForbiddenException'
          ? 403
          : errName === 'ServiceUnavailableException'
            ? 503
            : 500);
      let code = 'AI_PROVIDER_ERROR';

      if (errMsg.includes('AI_SERVICES_UNAVAILABLE')) {
        code = 'AI_SERVICES_UNAVAILABLE';
        status = 503;
      } else if (errMsg.includes('AI_NOT_ENABLED_FOR_PLAN')) {
        code = 'AI_NOT_ENABLED_FOR_PLAN';
        status = 403;
      } else if (errMsg.includes('AI_MODEL_NOT_ENTITLED')) {
        code = 'AI_MODEL_NOT_ENTITLED';
        status = 403;
      } else if (errMsg.includes('AI_USAGE_LIMIT_EXCEEDED')) {
        code = 'AI_USAGE_LIMIT_EXCEEDED';
        status = 429;
      }

      res.status(status).send({
        error: errMsg || 'AI request failed.',
        code,
      });
    }
  }
}
