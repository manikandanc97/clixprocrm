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
  UseGuards,
} from '@nestjs/common';
import { UserAuthContext } from '../../auth/authorization/authorization-types';
import { RequirePermission } from '../../auth/authorization/authorization.decorator';
import { AuthorizationGuard } from '../../auth/authorization/authorization.guard';
import { Roles } from '../../auth/roles.decorator';
import { RolesGuard } from '../../auth/roles.guard';
import { SupabaseAuthGuard } from '../../auth/supabase.guard';
import { TenantGuard } from '../../auth/tenant.guard';
import { parsePaginationParams } from '../../common/utils/pagination.util';
import { CreateQuotationDto } from '../dto/create-quotation.dto';
import {
  UpdateQuotationDto,
  UpdateQuotationStatusDto,
} from '../dto/update-quotation.dto';
import { QuotationsService } from '../services/quotations.service';

@Controller('crm/quotations')
@UseGuards(SupabaseAuthGuard, TenantGuard, RolesGuard, AuthorizationGuard)
export class QuotationsController {
  constructor(private readonly quotationsService: QuotationsService) {}

  private buildUserContext(req: any): UserAuthContext {
    return {
      userId: req.user?.id || req.user?.sub,
      tenantId: req.tenantId,
      isSuperAdmin: !!req.isSuperAdmin,
      isOrgOwner: !!req.isOrgOwner,
      roleName: req.userRole?.name,
      roles: req.userRole ? [req.userRole] : [],
      branchId: req.branchId || null,
      ipAddress: req.ip,
      userAgent: req.headers?.['user-agent'],
    };
  }

  @Get()
  @Roles('ADMIN', 'MANAGER', 'SALES', 'EMPLOYEE')
  @RequirePermission('crm:quotations:view')
  async getQuotations(
    @Req() req: any,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('search') search?: string,
  ) {
    const { page: p, limit: l } = parsePaginationParams({ page, limit }, 10);
    const quotations = await this.quotationsService.getQuotations(
      req.tenantId,
      p,
      l,
      search || '',
      this.buildUserContext(req),
    );
    return { success: true, data: quotations };
  }

  @Get(':id')
  @Roles('ADMIN', 'MANAGER', 'SALES', 'EMPLOYEE')
  @RequirePermission('crm:quotations:view', undefined, {
    skipRecordCheck: true,
  })
  async getQuotationById(@Req() req: any, @Param('id') id: string) {
    const quotation = await this.quotationsService.getQuotationById(
      req.tenantId,
      id,
      this.buildUserContext(req),
    );
    return { success: true, data: quotation };
  }

  @Post()
  @Roles('ADMIN', 'MANAGER', 'SALES')
  @RequirePermission('crm:quotations:create')
  async createQuotation(@Req() req: any, @Body() body: CreateQuotationDto) {
    const quotation = await this.quotationsService.createQuotation(
      req.tenantId,
      body,
      this.buildUserContext(req),
    );
    return { success: true, data: quotation };
  }

  @Patch(':id')
  @Roles('ADMIN', 'MANAGER', 'SALES')
  @RequirePermission('crm:quotations:edit', undefined, {
    skipRecordCheck: true,
  })
  async updateQuotation(
    @Req() req: any,
    @Param('id') id: string,
    @Body() body: UpdateQuotationDto,
  ) {
    const quotation = await this.quotationsService.updateQuotation(
      req.tenantId,
      id,
      body,
      this.buildUserContext(req),
    );
    return { success: true, data: quotation };
  }

  @Patch(':id/status')
  @Roles('ADMIN', 'MANAGER', 'SALES')
  @RequirePermission('crm:quotations:edit', undefined, {
    skipRecordCheck: true,
  })
  async updateQuotationStatus(
    @Req() req: any,
    @Param('id') id: string,
    @Body() body: UpdateQuotationStatusDto,
  ) {
    const quotation = await this.quotationsService.updateQuotationStatus(
      req.tenantId,
      id,
      body,
      this.buildUserContext(req),
    );
    return { success: true, data: quotation };
  }

  @Delete(':id')
  @Roles('ADMIN', 'MANAGER', 'SALES')
  @RequirePermission('crm:quotations:delete', undefined, {
    skipRecordCheck: true,
  })
  async deleteQuotation(@Req() req: any, @Param('id') id: string) {
    await this.quotationsService.deleteQuotation(
      req.tenantId,
      id,
      this.buildUserContext(req),
    );
    return { success: true, data: { id } };
  }
}
