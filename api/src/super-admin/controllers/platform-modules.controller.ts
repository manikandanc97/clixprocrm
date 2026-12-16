import {
  Body,
  Controller,
  Delete,
  Get,
  HttpException,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { SupabaseAuthGuard } from '../../auth/supabase.guard';
import { SuperAdminGuard } from '../../auth/super-admin.guard';
import {
  type AuthenticatedRequest,
  assertAuthenticatedRequest,
  type SuperAdminRequest,
} from '../../common/types/request.types';
import {
  CreatePlatformModuleDto,
  PlatformModulesService,
  UpdatePlatformModuleDto,
} from '../services/platform-modules.service';

@Controller(['super-admin/modules', 'super_admin/modules'])
export class PlatformModulesController {
  constructor(private readonly modulesService: PlatformModulesService) {}

  /**
   * Dynamic TENANT CRM navigation menu endpoint.
   * Returns only TENANT_CRM scope items — safe for authenticated tenant users.
   * Used by: usePlatformNavigation() hook → tenant workspace sidebar.
   */
  @Get('navigation')
  @UseGuards(SupabaseAuthGuard)
  async getNavigation(@Req() req: AuthenticatedRequest) {
    const user = req.user;
    const permissionKeys = req.userRole?.permissions
      ?.filter((p) => p.hasAccess)
      .map((p) => (p.action ? `${p.module}:${p.action}` : p.module));
    const modules = await this.modulesService.getNavigationMenu({
      isSuperAdmin: user?.isSuperAdmin === true,
      role: typeof user?.role === 'string' ? user.role : undefined,
      permissions: permissionKeys,
    });
    return {
      success: true,
      data: modules,
    };
  }

  /**
   * Dynamic SUPER ADMIN navigation menu endpoint.
   * Returns only SUPER_ADMIN scope items — for the platform admin sidebar.
   * Requires SuperAdminGuard since this exposes admin nav structure.
   * Used by: useSuperAdminNavigation() hook → super admin sidebar.
   */
  @Get('super-admin-navigation')
  @UseGuards(SupabaseAuthGuard, SuperAdminGuard)
  async getSuperAdminNavigation() {
    const modules = await this.modulesService.getSuperAdminNavigationMenu();
    return {
      success: true,
      data: modules,
    };
  }

  /**
   * Super Admin full module management endpoints.
   * Strictly guarded by SuperAdminGuard.
   */
  @Get()
  @UseGuards(SupabaseAuthGuard, SuperAdminGuard)
  async listModules(
    @Query('search') search?: string,
    @Query('group') group?: string,
    @Query('navigationScope') navigationScope?: string,
    @Query('isEnabled') isEnabled?: string,
    @Query('isVisible') isVisible?: string,
  ) {
    const data = await this.modulesService.listModules({
      search,
      group,
      navigationScope: navigationScope || 'TENANT_CRM',
      isEnabled: isEnabled !== undefined ? isEnabled === 'true' : undefined,
      isVisible: isVisible !== undefined ? isVisible === 'true' : undefined,
    });
    return {
      success: true,
      data,
    };
  }

  @Get(':id')
  @UseGuards(SupabaseAuthGuard, SuperAdminGuard)
  async getModule(@Param('id') id: string) {
    const data = await this.modulesService.getModuleById(id);
    return {
      success: true,
      data,
    };
  }

  @Post()
  @UseGuards(SupabaseAuthGuard, SuperAdminGuard)
  async createModule(
    @Req() req: SuperAdminRequest,
    @Body() body: CreatePlatformModuleDto,
  ) {
    if (!body.label || !body.route) {
      throw new HttpException(
        { success: false, message: 'Module label and route are required' },
        HttpStatus.BAD_REQUEST,
      );
    }

    assertAuthenticatedRequest(req);
    const actorId = req.user.id || req.user.sub || '';
    const data = await this.modulesService.createModule(body, actorId);
    return {
      success: true,
      data,
      message: 'Platform module created successfully',
    };
  }

  @Patch('reorder')
  @UseGuards(SupabaseAuthGuard, SuperAdminGuard)
  async reorderModules(
    @Req() req: SuperAdminRequest,
    @Body() body: { items: Array<{ id: string; sortOrder: number }> },
  ) {
    assertAuthenticatedRequest(req);
    const actorId = req.user.id || req.user.sub || '';
    const result = await this.modulesService.reorderModules(
      body.items,
      actorId,
    );
    return result;
  }

  @Put(':id')
  @UseGuards(SupabaseAuthGuard, SuperAdminGuard)
  async updateModule(
    @Req() req: SuperAdminRequest,
    @Param('id') id: string,
    @Body() body: UpdatePlatformModuleDto,
  ) {
    assertAuthenticatedRequest(req);
    const actorId = req.user.id || req.user.sub || '';
    const data = await this.modulesService.updateModule(id, body, actorId);
    return {
      success: true,
      data,
      message: 'Platform module updated successfully',
    };
  }

  @Patch(':id/toggle')
  @UseGuards(SupabaseAuthGuard, SuperAdminGuard)
  async toggleStatus(
    @Req() req: SuperAdminRequest,
    @Param('id') id: string,
    @Body() body: { isEnabled?: boolean; isVisible?: boolean },
  ) {
    assertAuthenticatedRequest(req);
    const actorId = req.user.id || req.user.sub || '';
    const data = await this.modulesService.toggleModuleStatus(
      id,
      body,
      actorId,
    );
    return {
      success: true,
      data,
      message: 'Module status updated successfully',
    };
  }

  @Delete(':id')
  @UseGuards(SupabaseAuthGuard, SuperAdminGuard)
  async deleteModule(@Req() req: SuperAdminRequest, @Param('id') id: string) {
    assertAuthenticatedRequest(req);
    const actorId = req.user.id || req.user.sub || '';
    const result = await this.modulesService.deleteModule(id, actorId);
    return result;
  }
}
