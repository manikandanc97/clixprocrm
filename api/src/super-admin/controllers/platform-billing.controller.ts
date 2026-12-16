import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { SupabaseAuthGuard } from '../../auth/supabase.guard';
import { SuperAdminGuard } from '../../auth/super-admin.guard';
import {
  assertAuthenticatedRequest,
  type SuperAdminRequest,
} from '../../common/types/request.types';
import { parsePaginationParams } from '../../common/utils/pagination.util';
import {
  CreatePlatformSubscriptionDto,
  ProcessPlatformRefundDto,
  UpdatePlatformBillingConfigDto,
} from '../dto/platform-billing.dto';
import { PlatformBillingService } from '../services/platform-billing.service';

@Controller(['super-admin/billing', 'super_admin/billing'])
@UseGuards(SupabaseAuthGuard, SuperAdminGuard)
export class PlatformBillingController {
  constructor(private readonly billingService: PlatformBillingService) {}

  @Get('overview')
  async getOverview() {
    const data = await this.billingService.getOverview();
    return { success: true, data };
  }

  @Get('subscriptions')
  async getSubscriptions(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('search') search?: string,
    @Query('planId') planId?: string,
    @Query('status') status?: string,
  ) {
    const { page: p, limit: l } = parsePaginationParams({ page, limit }, 20);
    const data = await this.billingService.getSubscriptions(p, l, {
      search,
      planId,
      status,
    });
    return { success: true, ...data };
  }

  @Post('subscriptions')
  async createSubscription(
    @Req() req: SuperAdminRequest,
    @Body() body: CreatePlatformSubscriptionDto,
  ) {
    assertAuthenticatedRequest(req);
    const actorId = req.user.id || req.user.sub || 'SUPER_ADMIN';
    const result = await this.billingService.createOrUpdateSubscription(
      actorId,
      body,
    );
    return { success: true, data: result };
  }

  @Get('invoices')
  async getInvoices(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('paymentStatus') paymentStatus?: string,
    @Query('tenantId') tenantId?: string,
  ) {
    const { page: p, limit: l } = parsePaginationParams({ page, limit }, 20);
    const data = await this.billingService.getPlatformInvoices(p, l, {
      search,
      status,
      paymentStatus,
      tenantId,
    });
    return { success: true, ...data };
  }

  @Get('invoices/:id')
  async getInvoiceById(@Param('id') id: string) {
    const invoice = await this.billingService.getPlatformInvoiceById(id);
    return { success: true, data: invoice };
  }

  @Post('invoices/:id/refund')
  async processRefund(
    @Req() req: SuperAdminRequest,
    @Param('id') id: string,
    @Body() body: ProcessPlatformRefundDto,
  ) {
    assertAuthenticatedRequest(req);
    const actorId = req.user.id || req.user.sub || 'SUPER_ADMIN';
    const refund = await this.billingService.processPlatformRefund(
      id,
      actorId,
      body,
    );
    return { success: true, data: refund };
  }

  @Get('settings')
  async getSettings() {
    const config = await this.billingService.getBillingConfig();
    return { success: true, data: config };
  }

  @Put('settings')
  async updateSettings(
    @Req() req: SuperAdminRequest,
    @Body() body: UpdatePlatformBillingConfigDto,
  ) {
    assertAuthenticatedRequest(req);
    const actorId = req.user.id || req.user.sub || 'SUPER_ADMIN';
    const config = await this.billingService.updateBillingConfig(actorId, body);
    return { success: true, data: config };
  }
}
