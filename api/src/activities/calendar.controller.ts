import {
  Body,
  Controller,
  Get,
  HttpException,
  HttpStatus,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { SupabaseAuthGuard } from '../auth/supabase.guard';
import { TenantGuard } from '../auth/tenant.guard';
import type { TenantRequest } from '../common/types/request.types';
import { CalendarService } from './services/calendar.service';
import { MeetingsService } from './services/meetings.service';

@Controller('crm/calendar')
@UseGuards(SupabaseAuthGuard, TenantGuard, RolesGuard)
export class CalendarController {
  constructor(
    private readonly calendarService: CalendarService,
    private readonly meetingsService: MeetingsService,
  ) {}

  @Get()
  @Roles('ADMIN', 'MANAGER', 'SALES', 'EMPLOYEE')
  async getCalendarEvents(
    @Req() req: TenantRequest,
    @Query('start') start: string,
    @Query('end') end: string,
  ) {
    if (!start || !end) {
      throw new HttpException(
        'Missing start or end date',
        HttpStatus.BAD_REQUEST,
      );
    }
    const data = await this.calendarService.getCalendarEvents(
      req.tenantId,
      req.user,
      start,
      end,
    );
    return data;
  }

  @Post()
  @Roles('ADMIN', 'MANAGER', 'SALES', 'EMPLOYEE')
  async createCalendarEvent(
    @Req() req: TenantRequest,
    @Body()
    body: {
      title?: string;
      description?: string;
      startTime?: string;
      endTime?: string;
      type?: string;
      isAllDay?: boolean;
      assignedToId?: string;
      relatedLeadId?: string | null;
      location?: string;
      isOnline?: boolean;
    },
  ) {
    const { title, startTime, endTime } = body;
    if (!title || !startTime || !endTime) {
      throw new HttpException(
        'Missing required fields',
        HttpStatus.BAD_REQUEST,
      );
    }

    const userId = req.user.sub || req.user.id || '';

    // Reuse MeetingsService for meeting creation per the requirement
    const meetingData = {
      title,
      description: body.description,
      startTime,
      endTime,
      type: body.type || 'MEETING',
      isAllDay: body.isAllDay || false,
      assignedToId: body.assignedToId || userId,
      leadId: body.relatedLeadId ?? undefined,
      location: body.location,
      isOnline: body.isOnline || false,
      status: 'SCHEDULED',
    };

    const data = await this.meetingsService.createMeeting(
      req.tenantId,
      userId,
      meetingData,
    );
    return data;
  }
}
