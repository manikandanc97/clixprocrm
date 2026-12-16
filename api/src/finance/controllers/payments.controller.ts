import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { RequirePermission } from '../../auth/authorization/authorization.decorator';
import { AuthorizationGuard } from '../../auth/authorization/authorization.guard';
import { UserAuthContext } from '../../auth/authorization/authorization-types';
import { Roles } from '../../auth/roles.decorator';
import { RolesGuard } from '../../auth/roles.guard';
import { SupabaseAuthGuard } from '../../auth/supabase.guard';
import { TenantGuard } from '../../auth/tenant.guard';
import {
  assertTenantRequest,
  getRequestIp,
  getRequestUserAgent,
  type TenantRequest,
} from '../../common/types/request.types';
import { parsePaginationParams } from '../../common/utils/pagination.util';
import { RecordPaymentDto } from '../dto/enterprise-invoice.dto';
import { PaymentsService } from '../services/payments.service';

@Controller('crm/payments')
@UseGuards(SupabaseAuthGuard, TenantGuard, RolesGuard, AuthorizationGuard)
export class PaymentsController {
  constructor(private readonly paymentsService: PaymentsService) {}

  private buildUserContext(req: TenantRequest): UserAuthContext {
    return {
      userId: req.user.id || req.user.sub || '',
      tenantId: req.tenantId,
      isSuperAdmin: !!req.isSuperAdmin,
      isOrgOwner: !!req.isOrgOwner,
      roleName: req.userRole?.name,
      roles: req.userRole
        ? [
            {
              id: req.userRole.id ?? '',
              name: req.userRole.name ?? '',
              isSystem: req.userRole.isSystem ?? false,
              isActive: req.userRole.isActive ?? true,
              permissions: req.userRole.permissions,
            },
          ]
        : [],
      branchId: req.branchId || null,
      ipAddress: getRequestIp(req),
      userAgent: getRequestUserAgent(req),
    };
  }

  @Get()
  @Roles('ADMIN', 'MANAGER', 'SALES', 'EMPLOYEE')
  @RequirePermission('crm:invoices:view')
  async getPayments(
    @Req() req: TenantRequest,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('invoiceId') invoiceId?: string,
    @Query('status') status?: string,
  ) {
    assertTenantRequest(req);
    const { page: p, limit: l } = parsePaginationParams({ page, limit }, 20);
    const data = await this.paymentsService.getPayments(
      req.tenantId,
      p,
      l,
      invoiceId,
      status,
      this.buildUserContext(req),
    );
    return { success: true, ...data };
  }

  @Post('invoice/:invoiceId')
  @Roles('ADMIN', 'MANAGER', 'SALES')
  @RequirePermission('crm:invoices:edit', undefined, { skipRecordCheck: true })
  async recordPayment(
    @Req() req: TenantRequest,
    @Param('invoiceId') invoiceId: string,
    @Body() body: RecordPaymentDto,
  ) {
    assertTenantRequest(req);
    const result = await this.paymentsService.recordPayment(
      req.tenantId,
      req.user.sub || req.user.id || '',
      invoiceId,
      body,
      this.buildUserContext(req),
    );
    return { success: true, data: result };
  }

  @Delete(':id')
  @Roles('ADMIN', 'MANAGER')
  @RequirePermission('crm:invoices:edit', undefined, { skipRecordCheck: true })
  async deletePayment(@Req() req: TenantRequest, @Param('id') id: string) {
    assertTenantRequest(req);
    const result = await this.paymentsService.deletePayment(
      req.tenantId,
      id,
      req.user.sub || req.user.id || '',
      this.buildUserContext(req),
    );
    return { success: true, data: result };
  }
}
