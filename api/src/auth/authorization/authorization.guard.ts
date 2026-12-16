import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  RequestWithContext,
  getRequestIp,
  getRequestUserAgent,
} from '../../common/types/request.types';
import { UserAuthContext } from './authorization-types';
import {
  PERMISSION_REQUIREMENT_KEY,
  PermissionRequirementMetadata,
  REQUIRE_OWNER_KEY,
} from './authorization.decorator';
import { AuthorizationService } from './authorization.service';

@Injectable()
export class AuthorizationGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly authService: AuthorizationService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isOwnerRequired = this.reflector.getAllAndOverride<boolean>(
      REQUIRE_OWNER_KEY,
      [context.getHandler(), context.getClass()],
    );

    const permRequirement =
      this.reflector.getAllAndOverride<PermissionRequirementMetadata>(
        PERMISSION_REQUIREMENT_KEY,
        [context.getHandler(), context.getClass()],
      );

    if (!isOwnerRequired && !permRequirement) {
      return true;
    }

    const request = context.switchToHttp().getRequest<RequestWithContext>();
    const user = request.user;
    const tenantId = request.tenantId;

    if (!user) {
      throw new UnauthorizedException('User not authenticated');
    }

    const userContext: UserAuthContext = {
      userId: user.id || user.sub || '',
      tenantId: tenantId,
      isSuperAdmin: !!request.isSuperAdmin,
      isOrgOwner: !!request.isOrgOwner,
      roleName: request.userRole?.name,
      roles: request.userRole
        ? [
            {
              id: request.userRole.id ?? '',
              name: request.userRole.name,
              isSystem: request.userRole.isSystem ?? false,
              isActive: request.userRole.isActive ?? true,
              permissions: request.userRole.permissions,
            },
          ]
        : [],
      branchId: request.branchId || null,
      ipAddress: getRequestIp(request),
      userAgent: getRequestUserAgent(request),
    };

    // 1. Check Owner requirement
    if (isOwnerRequired) {
      if (userContext.isSuperAdmin || userContext.isOrgOwner) {
        return true;
      }
      throw new ForbiddenException(
        'Access denied: This operation strictly requires Organization Owner authorization.',
      );
    }

    // 2. Check Permission requirement
    if (permRequirement) {
      // Build record context if route params have id and service-level record check is not deferred
      const params =
        typeof request.params === 'object' && request.params !== null
          ? (request.params as Record<string, unknown>)
          : undefined;
      const recordId = typeof params?.id === 'string' ? params.id : undefined;
      const recordContext =
        recordId && !permRequirement.skipRecordCheck
          ? { id: recordId, tenantId }
          : undefined;

      const isAllowed = await this.authService.can(
        userContext,
        permRequirement.permission,
        recordContext,
      );

      if (!isAllowed) {
        throw new ForbiddenException(
          `Insufficient permissions: Required '${permRequirement.permission}'`,
        );
      }
    }

    return true;
  }
}
