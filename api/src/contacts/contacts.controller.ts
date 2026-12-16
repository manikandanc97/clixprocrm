import {
  Body,
  Controller,
  Get,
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
import { ContactsService } from './contacts.service';
import { CreateContactDto } from './dto/create-contact.dto';

import { RequirePlanLimit } from '../common/plans/plan-feature.decorator';
import { PlanLimitGuard } from '../common/plans/plan-feature.guard';

@Controller('crm/customers')
@UseGuards(SupabaseAuthGuard, TenantGuard, RolesGuard)
export class ContactsController {
  constructor(private readonly contactsService: ContactsService) {}

  @Get()
  @Roles('ADMIN', 'MANAGER', 'SALES')
  async getCustomers(
    @Req() req: TenantRequest,
    @Query() query: PaginationQueryDto,
  ) {
    assertTenantRequest(req);
    const data = await this.contactsService.getCustomers(req.tenantId, query);
    return { success: true, data };
  }

  @Post()
  @Roles('ADMIN', 'MANAGER', 'SALES')
  @UseGuards(PlanLimitGuard)
  @RequirePlanLimit('maxContacts')
  async createCustomer(
    @Req() req: TenantRequest,
    @Body() body: CreateContactDto,
  ) {
    assertTenantRequest(req);
    const data = await this.contactsService.createCustomer(
      req.tenantId,
      body,
      req.user.sub || req.user.id,
    );
    return { success: true, data };
  }
}
