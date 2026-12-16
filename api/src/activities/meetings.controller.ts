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
import { TenantGuard } from '../auth/tenant.guard';
import type { TenantRequest } from '../common/types/request.types';
import { CreateMeetingDto } from './dto/create-meeting.dto';
import { UpdateMeetingDto } from './dto/update-meeting.dto';
import { MeetingsService } from './services/meetings.service';

@Controller('crm/meetings')
@UseGuards(SupabaseAuthGuard, TenantGuard, RolesGuard)
export class MeetingsController {
  constructor(private readonly meetingsService: MeetingsService) {}

  @Get()
  @Roles('ADMIN', 'MANAGER', 'SALES', 'EMPLOYEE')
  async getMeetings(
    @Req() req: TenantRequest,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
  ) {
    const data = await this.meetingsService.getMeetings(
      req.tenantId,
      req.user,
      startDate,
      endDate,
    );
    return { success: true, data };
  }

  @Post()
  @Roles('ADMIN', 'MANAGER', 'SALES', 'EMPLOYEE')
  async createMeeting(
    @Req() req: TenantRequest,
    @Body() body: CreateMeetingDto,
  ) {
    const data = await this.meetingsService.createMeeting(
      req.tenantId,
      req.user,
      body,
    );
    return { success: true, data };
  }

  @Put(':id')
  @Roles('ADMIN', 'MANAGER', 'SALES', 'EMPLOYEE')
  async updateMeeting(
    @Req() req: TenantRequest,
    @Param('id') id: string,
    @Body() body: UpdateMeetingDto,
  ) {
    const data = await this.meetingsService.updateMeeting(
      req.tenantId,
      req.user,
      id,
      body,
    );
    return { success: true, data };
  }

  @Delete(':id')
  @Roles('ADMIN', 'MANAGER', 'SALES', 'EMPLOYEE')
  async deleteMeeting(@Req() req: TenantRequest, @Param('id') id: string) {
    await this.meetingsService.deleteMeeting(req.tenantId, req.user, id);
    return {
      success: true,
      message: 'Meeting deleted or cancelled successfully',
    };
  }
}
