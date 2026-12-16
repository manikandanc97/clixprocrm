import {
  Controller,
  Get,
  HttpException,
  HttpStatus,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { SupabaseAuthGuard } from '../../auth/supabase.guard';
import { TenantGuard } from '../../auth/tenant.guard';
import { UserAuthContext } from '../../auth/authorization/authorization-types';
import type { TenantRequest } from '../../common/types/request.types';
import {
  checkRateLimit,
  getClientIp,
  incrementRateLimit,
  RATE_LIMITS,
} from '../../common/utils/rate-limit.util';
import { SearchService } from '../services/search.service';

@Controller('crm/search')
@UseGuards(SupabaseAuthGuard, TenantGuard)
export class SearchController {
  constructor(private readonly searchService: SearchService) {}

  @Get()
  async globalSearch(@Req() req: TenantRequest, @Query('q') q: string) {
    const ip = getClientIp(req);
    const identifier = `search_${ip}`;
    const rateLimit = await checkRateLimit(
      identifier,
      RATE_LIMITS.SEARCH || { maxRequests: 100, windowMs: 60000 },
    );
    if (!rateLimit.allowed) {
      const retryAfterSeconds = Math.ceil(
        (rateLimit.resetTime - Date.now()) / 1000,
      );
      const resWithHeader = (
        req as unknown as {
          res?: { setHeader?: (name: string, value: string) => void };
        }
      ).res;
      resWithHeader?.setHeader?.('Retry-After', retryAfterSeconds.toString());
      throw new HttpException(
        {
          success: false,
          error: { code: 'TOO_MANY_REQUESTS', message: 'Too many requests' },
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    await incrementRateLimit(
      identifier,
      RATE_LIMITS.SEARCH || { maxRequests: 100, windowMs: 60000 },
    );

    const userContext: UserAuthContext = {
      userId: req.user?.id || req.user?.sub || '',
      tenantId: req.tenantId,
      isSuperAdmin: !!req.isSuperAdmin,
      isOrgOwner: !!req.isOrgOwner,
      roleName: req.userRole?.name,
      roles: req.userRole
        ? [
            {
              ...req.userRole,
              id: req.userRole.id ?? '',
              isSystem: req.userRole.isSystem ?? false,
              isActive: req.userRole.isActive ?? true,
            },
          ]
        : [],
      branchId: req.branchId || null,
    };
    const data = await this.searchService.globalSearch(
      req.tenantId,
      userContext,
      q?.trim() || '',
    );
    return { success: true, data };
  }
}
