import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { DealStage, Prisma } from '@prisma/client';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { SupabaseAuthGuard } from '../auth/supabase.guard';
import { TenantGuard } from '../auth/tenant.guard';
import {
  assertTenantRequest,
  type TenantRequest,
} from '../common/types/request.types';
import { PrismaService } from '../prisma/prisma.service';
import { UpdateDealDto } from './dto/update-deal.dto';
import { DealsService } from './services/deals.service';
import { PipelineService } from './services/pipeline.service';

@Controller('crm/pipeline')
@UseGuards(SupabaseAuthGuard, TenantGuard, RolesGuard)
export class PipelineController {
  constructor(
    private readonly pipelineService: PipelineService,
    private readonly dealsService: DealsService,
    private readonly prisma: PrismaService,
  ) {}

  @Get()
  @Roles('ADMIN', 'MANAGER', 'SALES')
  async getPipeline(@Req() req: TenantRequest) {
    assertTenantRequest(req);
    const data = await this.pipelineService.getPipeline(req.tenantId);
    return { success: true, data };
  }

  @Patch(':id')
  @Roles('ADMIN', 'MANAGER', 'SALES')
  async updateDealStage(
    @Req() req: TenantRequest,
    @Param('id') id: string,
    @Body() body: UpdateDealDto,
  ) {
    assertTenantRequest(req);
    const data = await this.dealsService.updateDeal(
      req.tenantId,
      id,
      req.user.sub || req.user.id || '',
      body,
    );
    return { success: true, data };
  }

  @Post('migrate-leads')
  @Roles('ADMIN', 'MANAGER', 'SALES')
  async migrateLeadsToDeals(@Req() req: TenantRequest) {
    assertTenantRequest(req);
    const tenantId = req.tenantId;
    let createdCount = 0;
    let totalLeads = 0;
    let cursor: string | undefined = undefined;

    while (true) {
      const queryArgs: Prisma.LeadFindManyArgs = {
        where: { tenantId },
        take: 100,
        orderBy: { id: 'asc' },
      };
      if (cursor) {
        queryArgs.skip = 1;
        queryArgs.cursor = { id: cursor };
      }

      const leads = await this.prisma.lead.findMany(queryArgs);

      if (leads.length === 0) break;
      totalLeads += leads.length;
      cursor = leads[leads.length - 1].id;

      const leadIds = leads.map((l) => l.id);

      const existingDeals = await this.prisma.deal.findMany({
        where: { tenantId, leadId: { in: leadIds } },
        select: { leadId: true },
      });

      const existingDealLeadIds = new Set(existingDeals.map((d) => d.leadId));

      const dealsToCreate = leads
        .filter((lead) => !existingDealLeadIds.has(lead.id))
        .map((lead) => ({
          tenantId,
          name: `${lead.name} - Deal`,
          companyId: lead.companyId,
          customerId: lead.customerId,
          leadId: lead.id,
          value: lead.value,
          ownerId: lead.assignedToId || lead.createdById,
          stage: DealStage.NEW,
        }));

      if (dealsToCreate.length > 0) {
        await this.prisma.deal.createMany({
          data: dealsToCreate,
          skipDuplicates: true,
        });
        createdCount += dealsToCreate.length;
      }
    }

    return { success: true, createdCount, totalLeads };
  }
}
