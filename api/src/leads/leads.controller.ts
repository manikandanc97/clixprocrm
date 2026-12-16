import {
  Body,
  Controller,
  Delete,
  Get,
  HttpException,
  HttpStatus,
  Optional,
  Param,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { CreateMeetingDto } from '../activities/dto/create-meeting.dto';
import { MeetingsService } from '../activities/services/meetings.service';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { SupabaseAuthGuard } from '../auth/supabase.guard';
import { TenantGuard } from '../auth/tenant.guard';
import { PaginationQueryDto } from '../common/dto/pagination-query.dto';
import {
  checkRateLimit,
  getClientIp,
  incrementRateLimit,
  RATE_LIMITS,
} from '../common/utils/rate-limit.util';
import { ImportQueueProducer } from '../queue/producers/import-queue.producer';
import { BulkImportDto } from './dto/bulk-import.dto';
import { ConvertLeadDto } from './dto/convert-lead.dto';
import { CreateLeadDto } from './dto/create-lead.dto';
import { UpdateLeadDto } from './dto/update-lead.dto';
import { LeadsImportService } from './services/leads.import.service';
import { LeadsService } from './services/leads.service';

import { RequirePlanLimit } from '../common/plans/plan-feature.decorator';
import { PlanLimitGuard } from '../common/plans/plan-feature.guard';
import { getErrorMessage } from '../common/types/error.types';
import {
  assertTenantRequest,
  type TenantRequest,
} from '../common/types/request.types';

interface LeadAttachmentBody {
  fileData?: string;
  fileName?: string;
  fileType?: string;
  fileUrl?: string;
  fileSize?: number;
  url?: string;
}

type LeadRequestWithExtras = TenantRequest & {
  res?: { setHeader?: (name: string, value: string) => void };
  isMultipart?: () => boolean;
  file?: () => Promise<
    | { toBuffer: () => Promise<Buffer>; filename?: string; mimetype?: string }
    | undefined
  >;
};

@Controller('crm/leads')
@UseGuards(SupabaseAuthGuard, TenantGuard, RolesGuard)
export class LeadsController {
  constructor(
    private readonly leadsService: LeadsService,
    private readonly leadsImportService: LeadsImportService,
    private readonly meetingsService: MeetingsService,
    @Optional() private readonly importQueueProducer?: ImportQueueProducer,
  ) {}

  @Get()
  async getLeads(
    @Req() req: TenantRequest,
    @Query() query: PaginationQueryDto & { stage?: string; status?: string },
  ) {
    assertTenantRequest(req);
    const data = await this.leadsService.getLeads(req.tenantId, query);
    return { success: true, data };
  }

  @Post()
  @Roles('ADMIN', 'MANAGER', 'SALES')
  @UseGuards(PlanLimitGuard)
  @RequirePlanLimit('maxLeads')
  async createLead(@Req() req: TenantRequest, @Body() body: CreateLeadDto) {
    assertTenantRequest(req);
    const data = await this.leadsService.createLead(
      req.tenantId,
      req.user.sub || req.user.id || '',
      body,
    );
    return { success: true, data };
  }

  @Post('bulk')
  @Roles('ADMIN', 'MANAGER', 'SALES')
  async bulkDeleteLeads(
    @Req() req: LeadRequestWithExtras,
    @Body() body: { ids?: string[] },
  ) {
    assertTenantRequest(req);
    const ip = getClientIp(req);
    const identifier = `bulk_delete_${ip}`;
    const rateLimit = await checkRateLimit(identifier, RATE_LIMITS.BULK_DELETE);
    if (!rateLimit.allowed) {
      const retryAfterSeconds = Math.ceil(
        (rateLimit.resetTime - Date.now()) / 1000,
      );
      req.res?.setHeader?.('Retry-After', retryAfterSeconds.toString());
      throw new HttpException(
        {
          success: false,
          error: {
            code: 'TOO_MANY_REQUESTS',
            message: 'Too many requests. Please try again later.',
          },
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    await incrementRateLimit(identifier, RATE_LIMITS.BULK_DELETE);

    if (!body?.ids || !Array.isArray(body.ids)) {
      throw new HttpException(
        { success: false, message: 'Invalid request. Expected array of ids.' },
        HttpStatus.BAD_REQUEST,
      );
    }

    await this.leadsService.bulkDeleteLeads(
      req.tenantId,
      req.user.sub || req.user.id || '',
      body.ids,
    );
    return { success: true, data: { count: body.ids.length } };
  }

  @Get(':id')
  async getLeadById(@Req() req: TenantRequest, @Param('id') id: string) {
    assertTenantRequest(req);
    const data = await this.leadsService.getLeadById(req.tenantId, id);
    return { success: true, data };
  }

  @Put(':id')
  @Roles('ADMIN', 'MANAGER', 'SALES')
  async updateLead(
    @Req() req: TenantRequest,
    @Param('id') id: string,
    @Body() body: UpdateLeadDto,
  ) {
    assertTenantRequest(req);
    const data = await this.leadsService.updateLead(
      req.tenantId,
      req.user.sub || req.user.id || '',
      id,
      body,
    );
    return { success: true, data };
  }

  @Delete(':id')
  @Roles('ADMIN', 'MANAGER', 'SALES')
  async deleteLead(@Req() req: LeadRequestWithExtras, @Param('id') id: string) {
    assertTenantRequest(req);
    const ip = getClientIp(req);
    const identifier = `delete_${ip}`;
    const rateLimit = await checkRateLimit(identifier, RATE_LIMITS.DELETE);
    if (!rateLimit.allowed) {
      const retryAfterSeconds = Math.ceil(
        (rateLimit.resetTime - Date.now()) / 1000,
      );
      req.res?.setHeader?.('Retry-After', retryAfterSeconds.toString());
      throw new HttpException(
        {
          success: false,
          error: {
            code: 'TOO_MANY_REQUESTS',
            message: 'Too many requests. Please try again later.',
          },
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    await incrementRateLimit(identifier, RATE_LIMITS.DELETE);

    await this.leadsService.deleteLead(
      req.tenantId,
      req.user.sub || req.user.id || '',
      id,
    );
    return { success: true, data: { id } };
  }

  @Get(':id/attachments')
  async getLeadAttachments(@Req() req: TenantRequest, @Param('id') id: string) {
    assertTenantRequest(req);
    const data = await this.leadsService.getLeadAttachments(req.tenantId, id);
    return { success: true, data };
  }

  @Post(':id/attachments')
  @Roles('ADMIN', 'MANAGER', 'SALES')
  async createLeadAttachment(
    @Req() req: LeadRequestWithExtras,
    @Param('id') id: string,
    @Body() body: LeadAttachmentBody,
  ) {
    assertTenantRequest(req);
    const ip = getClientIp(req);
    const identifier = `upload_${ip}`;
    const rateLimit = await checkRateLimit(identifier, RATE_LIMITS.FILE_UPLOAD);
    if (!rateLimit.allowed) {
      const retryAfterSeconds = Math.ceil(
        (rateLimit.resetTime - Date.now()) / 1000,
      );
      req.res?.setHeader?.('Retry-After', retryAfterSeconds.toString());
      throw new HttpException(
        {
          success: false,
          error: {
            code: 'TOO_MANY_REQUESTS',
            message: 'Too many requests. Please try again later.',
          },
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    await incrementRateLimit(identifier, RATE_LIMITS.FILE_UPLOAD);

    const userId = req.user.sub || req.user.id || '';

    // 1. If base64 file data is passed in JSON payload
    if (body?.fileData) {
      const base64Data = body.fileData.includes(';base64,')
        ? body.fileData.split(';base64,')[1]
        : body.fileData;
      const fileBuffer = Buffer.from(base64Data, 'base64');
      const filename = body.fileName || 'attachment';
      const fileType = body.fileType || 'application/octet-stream';

      const data = await this.leadsService.uploadAndCreateLeadAttachment(
        req.tenantId,
        id,
        userId,
        fileBuffer,
        filename,
        fileType,
      );
      return { success: true, data };
    }

    // 2. If multipart/form-data upload
    if (typeof req.isMultipart === 'function' && req.isMultipart()) {
      try {
        const file = await req.file?.();
        if (file) {
          const fileBuffer = await file.toBuffer();
          const filename = file.filename || 'attachment';
          const fileType = file.mimetype || 'application/octet-stream';

          const data = await this.leadsService.uploadAndCreateLeadAttachment(
            req.tenantId,
            id,
            userId,
            fileBuffer,
            filename,
            fileType,
          );
          return { success: true, data };
        }
      } catch (err: unknown) {
        throw new HttpException(
          {
            success: false,
            error: {
              code: 'BAD_REQUEST',
              message: `Failed to process multipart upload: ${getErrorMessage(err)}`,
            },
          },
          HttpStatus.BAD_REQUEST,
        );
      }
    }

    // 3. Fallback: Pre-uploaded or URL-provided metadata
    const data = await this.leadsService.createLeadAttachment(
      req.tenantId,
      id,
      userId,
      {
        fileName: body?.fileName || 'attachment',
        fileUrl: body?.fileUrl || body?.url || '',
        fileSize: body?.fileSize ?? 0,
        fileType: body?.fileType || 'application/octet-stream',
      },
    );
    return { success: true, data };
  }

  @Delete(':id/attachments/:attachmentId')
  @Roles('ADMIN', 'MANAGER', 'SALES')
  async deleteLeadAttachment(
    @Req() req: TenantRequest,
    @Param('id') id: string,
    @Param('attachmentId') attachmentId: string,
  ) {
    assertTenantRequest(req);
    const data = await this.leadsService.deleteLeadAttachment(
      req.tenantId,
      id,
      attachmentId,
    );
    return { success: true, data };
  }

  @Get(':id/notes')
  async getLeadNotes(@Req() req: TenantRequest, @Param('id') id: string) {
    assertTenantRequest(req);
    const data = await this.leadsService.getLeadNotes(req.tenantId, id);
    return { success: true, data };
  }

  @Post(':id/notes')
  @Roles('ADMIN', 'MANAGER', 'SALES')
  async createLeadNote(
    @Req() req: TenantRequest,
    @Param('id') id: string,
    @Body() body: { content: string },
  ) {
    assertTenantRequest(req);
    const data = await this.leadsService.createLeadNote(
      req.tenantId,
      id,
      req.user.sub || req.user.id || '',
      body,
    );
    return { success: true, data };
  }

  @Get(':id/timeline')
  async getLeadTimeline(@Req() req: TenantRequest, @Param('id') id: string) {
    assertTenantRequest(req);
    const data = await this.leadsService.getLeadTimeline(req.tenantId, id);
    return { success: true, data };
  }

  @Post(':id/timeline')
  @Roles('ADMIN', 'MANAGER', 'SALES')
  async createTimelineEvent(
    @Req() req: TenantRequest,
    @Param('id') id: string,
    @Body() body: { action: string; description: string },
  ) {
    assertTenantRequest(req);
    const data = await this.leadsService.createTimelineEvent(
      req.tenantId,
      id,
      body.action,
      body.description,
      req.user.sub || req.user.id || '',
    );
    return { success: true, data };
  }

  @Get(':id/meetings')
  async getLeadMeetings(@Req() req: TenantRequest, @Param('id') id: string) {
    assertTenantRequest(req);
    const data: unknown = await this.meetingsService.getLeadMeetings(
      req.tenantId,
      id,
    );
    return { success: true, data };
  }

  @Post(':id/meetings')
  @Roles('ADMIN', 'MANAGER', 'SALES')
  async createLeadMeeting(
    @Req() req: TenantRequest,
    @Param('id') id: string,
    @Body() body: CreateMeetingDto,
  ) {
    assertTenantRequest(req);
    const meetingData: CreateMeetingDto = {
      ...body,
      leadId: id,
    };
    const data: unknown = await this.meetingsService.createMeeting(
      req.tenantId,
      req.user.sub || req.user.id || '',
      meetingData,
    );
    return { success: true, data };
  }

  @Post(':id/convert')
  @Roles('ADMIN', 'MANAGER', 'SALES')
  async convertLead(
    @Req() req: TenantRequest,
    @Param('id') id: string,
    @Body() body: ConvertLeadDto,
  ) {
    assertTenantRequest(req);
    const data = await this.leadsService.convertLead(
      req.tenantId,
      req.user.sub || req.user.id || '',
      id,
      body,
    );
    return { success: true, message: 'Lead converted successfully', data };
  }

  @Post('import')
  @Roles('ADMIN', 'MANAGER', 'SALES')
  async importLeads(
    @Req() req: LeadRequestWithExtras,
    @Body() body: BulkImportDto,
  ) {
    assertTenantRequest(req);
    const ip = getClientIp(req);
    const identifier = `import_${ip}`;

    const rateLimit = await checkRateLimit(identifier, RATE_LIMITS.IMPORT);
    if (!rateLimit.allowed) {
      const retryAfterSeconds = Math.ceil(
        (rateLimit.resetTime - Date.now()) / 1000,
      );
      req.res?.setHeader?.('Retry-After', retryAfterSeconds.toString());
      throw new HttpException(
        {
          success: false,
          error: {
            code: 'TOO_MANY_REQUESTS',
            message: 'Too many requests. Please try again later.',
          },
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    await incrementRateLimit(identifier, RATE_LIMITS.IMPORT);

    if (!body.leads || body.leads.length === 0) {
      throw new HttpException(
        { success: false, message: 'No leads provided' },
        HttpStatus.BAD_REQUEST,
      );
    }

    const userId = req.user.sub || req.user.id || '';

    if (this.importQueueProducer?.isQueueAvailable()) {
      const enqueueResult = await this.importQueueProducer.enqueueLeadsImport({
        tenantId: req.tenantId,
        userId,
        leads: body.leads,
        duplicateStrategy: body.duplicateStrategy,
      });

      if (enqueueResult.enqueued) {
        return {
          success: true,
          data: {
            jobId: enqueueResult.jobId,
            status: 'queued',
            count: body.leads.length,
            message: 'Leads import job enqueued successfully',
          },
        };
      }
    }

    // Direct execution fallback if queue is unavailable
    const data = await this.leadsImportService.bulkImportLeads(
      req.tenantId,
      userId,
      body.leads,
      body.duplicateStrategy,
    );

    return { success: true, data };
  }
}
