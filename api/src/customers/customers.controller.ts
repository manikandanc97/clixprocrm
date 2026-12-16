import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { SupabaseAuthGuard } from '../auth/supabase.guard';
import {
  assertAuthenticatedRequest,
  type AuthenticatedRequest,
} from '../common/types/request.types';
import { parsePaginationParams } from '../common/utils/pagination.util';
import { CustomersService } from './customers.service';

@UseGuards(SupabaseAuthGuard, RolesGuard)
@Controller('customers')
export class CustomersController {
  constructor(private readonly customersService: CustomersService) {}

  @Get()
  @Roles('ADMIN', 'MANAGER', 'SALES')
  async getCustomers(
    @Req() req: AuthenticatedRequest,
    @Query('page') page: string,
    @Query('limit') limit: string,
    @Query('search') search: string,
  ) {
    assertAuthenticatedRequest(req);
    const tenantId = req.tenantId || '';
    const { page: pageNum, limit: limitNum } = parsePaginationParams(
      { page, limit },
      10,
    );

    return this.customersService.getCustomers(
      tenantId,
      pageNum,
      limitNum,
      search,
    );
  }

  @Post()
  @Roles('ADMIN', 'MANAGER', 'SALES')
  async createCustomer(
    @Req() req: AuthenticatedRequest,
    @Body() body: Parameters<CustomersService['createCustomer']>[2],
  ) {
    assertAuthenticatedRequest(req);
    const tenantId = req.tenantId || '';
    const userId = req.user.sub || req.user.id;

    return this.customersService.createCustomer(tenantId, userId, body);
  }

  @Put(':id')
  @Roles('ADMIN', 'MANAGER', 'SALES')
  async updateCustomer(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Body() body: Parameters<CustomersService['updateCustomer']>[2],
  ) {
    assertAuthenticatedRequest(req);
    const tenantId = req.tenantId || '';
    return this.customersService.updateCustomer(tenantId, id, body);
  }

  @Delete(':id')
  @Roles('ADMIN', 'MANAGER')
  async deleteCustomer(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
  ) {
    assertAuthenticatedRequest(req);
    const tenantId = req.tenantId || '';
    return this.customersService.deleteCustomer(tenantId, id);
  }

  @Post('bulk-delete')
  @Roles('ADMIN', 'MANAGER')
  async bulkDeleteCustomers(
    @Req() req: AuthenticatedRequest,
    @Body() body: { ids: string[] },
  ) {
    assertAuthenticatedRequest(req);
    const tenantId = req.tenantId || '';
    return this.customersService.bulkDeleteCustomers(tenantId, body.ids);
  }
}
