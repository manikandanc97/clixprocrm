import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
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
import {
  CreateInvoiceDto,
  SendInvoiceEmailDto,
  UpdateInvoiceDto,
} from '../dto/enterprise-invoice.dto';
import { InvoicesService } from '../services/invoices.service';

@Controller('crm/invoices')
@UseGuards(SupabaseAuthGuard, TenantGuard, RolesGuard, AuthorizationGuard)
export class InvoicesController {
  constructor(private readonly invoicesService: InvoicesService) {}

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
  async getInvoices(
    @Req() req: TenantRequest,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('customerId') customerId?: string,
    @Query('companyId') companyId?: string,
    @Query('dealId') dealId?: string,
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
  ) {
    assertTenantRequest(req);
    const { page: p, limit: l } = parsePaginationParams({ page, limit }, 20);
    const data = await this.invoicesService.getInvoices(
      req.tenantId,
      p,
      l,
      {
        search,
        status,
        customerId,
        companyId,
        dealId,
        dateFrom,
        dateTo,
      },
      this.buildUserContext(req),
    );
    return { success: true, ...data };
  }

  @Post()
  @Roles('ADMIN', 'MANAGER', 'SALES')
  @RequirePermission('crm:invoices:create')
  async createInvoice(
    @Req() req: TenantRequest,
    @Body() body: CreateInvoiceDto,
  ) {
    assertTenantRequest(req);
    const invoice = await this.invoicesService.createInvoice(
      req.tenantId,
      req.user.sub || req.user.id || '',
      body,
      this.buildUserContext(req),
    );
    return { success: true, data: invoice };
  }

  @Get(':id')
  @Roles('ADMIN', 'MANAGER', 'SALES', 'EMPLOYEE')
  @RequirePermission('crm:invoices:view', undefined, { skipRecordCheck: true })
  async getInvoiceById(@Req() req: TenantRequest, @Param('id') id: string) {
    assertTenantRequest(req);
    const invoice = await this.invoicesService.getInvoiceById(
      req.tenantId,
      id,
      this.buildUserContext(req),
    );
    if (!invoice) return { success: false, message: 'Invoice not found' };
    return { success: true, data: invoice };
  }

  @Get(':id/pdf')
  @Roles('ADMIN', 'MANAGER', 'SALES', 'EMPLOYEE')
  @RequirePermission('crm:invoices:view', undefined, { skipRecordCheck: true })
  async getInvoicePdf(
    @Req() req: TenantRequest,
    @Param('id') id: string,
    @Res() res: FastifyReply,
  ) {
    assertTenantRequest(req);
    const html = await this.invoicesService.generateInvoicePdf(
      req.tenantId,
      id,
      this.buildUserContext(req),
    );
    res.header('Content-Type', 'text/html');
    return res.send(html);
  }

  @Post(':id/send')
  @Roles('ADMIN', 'MANAGER', 'SALES')
  @RequirePermission('crm:invoices:view', undefined, { skipRecordCheck: true })
  async sendInvoice(
    @Req() req: TenantRequest,
    @Param('id') id: string,
    @Body() body: SendInvoiceEmailDto,
  ) {
    assertTenantRequest(req);
    const result = await this.invoicesService.sendInvoice(
      req.tenantId,
      id,
      req.user.sub || req.user.id || '',
      body,
      this.buildUserContext(req),
    );
    return result;
  }

  @Patch(':id')
  @Roles('ADMIN', 'MANAGER', 'SALES')
  @RequirePermission('crm:invoices:edit', undefined, { skipRecordCheck: true })
  async updateInvoice(
    @Req() req: TenantRequest,
    @Param('id') id: string,
    @Body() body: UpdateInvoiceDto & { status?: string },
  ) {
    assertTenantRequest(req);
    const userId = req.user.sub || req.user.id || '';
    if (body.status && Object.keys(body).length === 1) {
      const updated = await this.invoicesService.updateInvoiceStatus(
        req.tenantId,
        id,
        body.status,
        userId,
        this.buildUserContext(req),
      );
      return { success: true, data: updated };
    }
    const invoice = await this.invoicesService.updateInvoice(
      req.tenantId,
      id,
      userId,
      body,
      this.buildUserContext(req),
    );
    return { success: true, data: invoice };
  }

  @Delete(':id')
  @Roles('ADMIN', 'MANAGER')
  @RequirePermission('crm:invoices:delete', undefined, {
    skipRecordCheck: true,
  })
  async deleteInvoice(@Req() req: TenantRequest, @Param('id') id: string) {
    assertTenantRequest(req);
    await this.invoicesService.deleteInvoice(
      req.tenantId,
      id,
      req.user.sub || req.user.id || '',
      this.buildUserContext(req),
    );
    return { success: true, data: { id } };
  }
}
