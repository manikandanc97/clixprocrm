import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Roles } from '../../auth/roles.decorator';
import { RolesGuard } from '../../auth/roles.guard';
import { SupabaseAuthGuard } from '../../auth/supabase.guard';
import { TenantGuard } from '../../auth/tenant.guard';
import { getErrorMessage } from '../../common/types/error.types';
import {
  assertTenantRequest,
  type TenantRequest,
} from '../../common/types/request.types';
import { WorkspaceService } from '../services/workspace.service';

interface UploadLogoBody {
  fileData?: string;
  fileName?: string;
}

type MultipartTenantRequest = TenantRequest & {
  isMultipart?: () => boolean;
  file?: () => Promise<
    { toBuffer: () => Promise<Buffer>; filename?: string } | undefined
  >;
};

@Controller('crm/workspace')
@UseGuards(SupabaseAuthGuard, TenantGuard, RolesGuard)
export class WorkspaceController {
  constructor(private readonly workspaceService: WorkspaceService) {}

  @Get()
  @Roles('ADMIN', 'MANAGER', 'SALES', 'SUPPORT', 'EMPLOYEE', 'USER')
  async getWorkspace(@Req() req: TenantRequest) {
    assertTenantRequest(req);
    const data = await this.workspaceService.getWorkspace(req.tenantId);
    return { success: true, data };
  }

  @Patch()
  @Roles('ADMIN')
  async updateWorkspace(
    @Req() req: TenantRequest,
    @Body() data: Record<string, unknown>,
  ) {
    assertTenantRequest(req);
    const updated = await this.workspaceService.updateWorkspace(
      req.tenantId,
      data,
    );
    return { success: true, data: updated };
  }

  @Post('logo')
  @Roles('ADMIN')
  async uploadLogo(
    @Req() req: MultipartTenantRequest,
    @Body() body: UploadLogoBody,
  ) {
    assertTenantRequest(req);
    let fileBuffer: Buffer | null = null;
    let filename = 'logo.png';

    // 1. Check if sent as base64 in body (JSON)
    if (body?.fileData) {
      const base64Data = body.fileData.includes(';base64,')
        ? body.fileData.split(';base64,')[1]
        : body.fileData;
      fileBuffer = Buffer.from(base64Data, 'base64');
      filename = body.fileName || filename;
    }

    // 2. Check if multipart/form-data
    if (
      !fileBuffer &&
      typeof req.isMultipart === 'function' &&
      req.isMultipart()
    ) {
      try {
        const file = await req.file?.();
        if (file) {
          fileBuffer = await file.toBuffer();
          filename = file.filename || filename;
        }
      } catch (err: unknown) {
        throw new BadRequestException(
          `Failed to read multipart upload: ${getErrorMessage(err)}`,
        );
      }
    }

    if (!fileBuffer || fileBuffer.length === 0) {
      throw new BadRequestException('No image file was provided');
    }

    const result = await this.workspaceService.uploadWorkspaceLogo(
      req.tenantId,
      fileBuffer,
      filename,
      req.user.sub || req.user.id,
    );

    return { success: true, data: result };
  }
}
