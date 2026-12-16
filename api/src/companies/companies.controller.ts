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
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { SupabaseAuthGuard } from '../auth/supabase.guard';
import { TenantGuard } from '../auth/tenant.guard';
import { PaginationQueryDto } from '../common/dto/pagination-query.dto';
import {
  assertTenantRequest,
  type TenantRequest,
} from '../common/types/request.types';
import { CompaniesService } from './companies.service';
import { CreateCompanyDto } from './dto/create-company.dto';

@Controller('crm/companies')
@UseGuards(SupabaseAuthGuard, TenantGuard, RolesGuard)
export class CompaniesController {
  constructor(private readonly companiesService: CompaniesService) {}

  @Get()
  @Roles('ADMIN', 'MANAGER', 'SALES')
  async getCompanies(
    @Req() req: TenantRequest,
    @Query() query: PaginationQueryDto,
  ) {
    assertTenantRequest(req);
    const data = await this.companiesService.getCompanies(req.tenantId, query);
    return { success: true, data };
  }

  @Post()
  @Roles('ADMIN', 'MANAGER', 'SALES')
  async createCompany(
    @Req() req: TenantRequest,
    @Body() body: CreateCompanyDto,
  ) {
    assertTenantRequest(req);
    const data = await this.companiesService.createCompany(
      req.tenantId,
      body,
      req.user.sub || req.user.id || '',
    );
    return { success: true, data };
  }

  @Patch(':id')
  @Roles('ADMIN', 'MANAGER', 'SALES')
  async updateCompany(
    @Req() req: TenantRequest,
    @Param('id') id: string,
    @Body() body: Partial<CreateCompanyDto>,
  ) {
    assertTenantRequest(req);
    const data = await this.companiesService.updateCompany(
      req.tenantId,
      id,
      body,
    );
    return { success: true, data };
  }

  @Delete(':id')
  @Roles('ADMIN', 'MANAGER')
  async deleteCompany(@Req() req: TenantRequest, @Param('id') id: string) {
    assertTenantRequest(req);
    const data = await this.companiesService.deleteCompany(req.tenantId, id);
    return { success: true, data };
  }

  @Post('bulk')
  @Roles('ADMIN', 'MANAGER')
  async bulkDeleteCompanies(
    @Req() req: TenantRequest,
    @Body() body: { ids: string[] },
  ) {
    assertTenantRequest(req);
    const data = await this.companiesService.bulkDeleteCompanies(
      req.tenantId,
      body.ids || [],
    );
    return { success: true, data };
  }

  @Post('reassign-industry')
  @Roles('ADMIN', 'MANAGER')
  async reassignIndustry(
    @Req() req: TenantRequest,
    @Body() body: { oldIndustry: string; newIndustry: string },
  ) {
    assertTenantRequest(req);
    const data = await this.companiesService.reassignIndustry(
      req.tenantId,
      body.oldIndustry,
      body.newIndustry,
    );
    return { success: true, data };
  }

  @Post('merge')
  @Roles('ADMIN', 'MANAGER')
  async mergeCompanies(
    @Req() req: TenantRequest,
    @Body() body: { primaryId: string; secondaryId: string },
  ) {
    assertTenantRequest(req);
    const data = await this.companiesService.mergeCompanies(
      req.tenantId,
      body.primaryId,
      body.secondaryId,
    );
    return { success: true, data };
  }
}
