import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { FastifyRequest } from 'fastify';
import type { DataScope } from '../../auth/authorization/authorization-types';
import type {
  AuthenticatedUser,
  DbAuthUserSnapshot,
} from '../../auth/supabase-guard-cache.util';

export interface UserRolePermissionContext {
  module: string;
  action?: string | null;
  scope?: DataScope | (string & {});
  hasAccess: boolean;
}

export interface UserRoleContext {
  id?: string;
  name: string;
  isSystem?: boolean;
  isActive?: boolean;
  permissions?: UserRolePermissionContext[];
}

export type PublicRequest = FastifyRequest;

export interface RequestWithContext extends FastifyRequest {
  user?: AuthenticatedUser;
  tenantId?: string;
  sessionId?: string;
  isSuperAdmin?: boolean;
  isOrgOwner?: boolean;
  isOrgAdmin?: boolean;
  branchId?: string | null;
  userRole?: UserRoleContext | null;
  _verifiedDbUser?: DbAuthUserSnapshot;
  _tenantGuardUserRecord?: unknown;
}

export interface AuthenticatedRequest extends RequestWithContext {
  user: AuthenticatedUser;
}

export interface TenantRequest extends AuthenticatedRequest {
  tenantId: string;
}

export interface SuperAdminRequest extends AuthenticatedRequest {
  isSuperAdmin: true;
}

export function assertAuthenticatedRequest(
  req: RequestWithContext,
): asserts req is AuthenticatedRequest {
  if (!req.user || !req.user.id) {
    throw new UnauthorizedException('User not authenticated');
  }
}

export function assertTenantRequest(
  req: RequestWithContext,
): asserts req is TenantRequest {
  assertAuthenticatedRequest(req);
  if (!req.tenantId) {
    throw new ForbiddenException('Tenant context is required');
  }
}

export function getRequestIp(
  req: Pick<FastifyRequest, 'ip'> & {
    headers?: FastifyRequest['headers'];
  },
): string | undefined {
  if (req.ip) {
    return req.ip;
  }
  const forwarded = req.headers?.['x-forwarded-for'];
  if (typeof forwarded === 'string') {
    return forwarded.split(',')[0]?.trim() || undefined;
  }
  if (Array.isArray(forwarded) && typeof forwarded[0] === 'string') {
    return forwarded[0].split(',')[0]?.trim() || undefined;
  }
  return undefined;
}

export function getRequestUserAgent(req: {
  headers?: FastifyRequest['headers'];
}): string | undefined {
  const ua = req.headers?.['user-agent'];
  return typeof ua === 'string' ? ua : undefined;
}
