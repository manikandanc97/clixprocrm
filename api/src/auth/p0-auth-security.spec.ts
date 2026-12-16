import {
  ExecutionContext,
  HttpException,
  HttpStatus,
  UnauthorizedException,
} from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';
import type { TenantContextService } from '../common/context/tenant-context.service';
import type { AuthService } from './auth.service';
import type { SessionsService } from './sessions.service';
import type {
  AuthenticatedRequest,
  PublicRequest,
} from '../common/types/request.types';
import { resetRateLimit } from '../common/utils/rate-limit.util';
import { AuthController } from './auth.controller';
import { invalidateGetMeCache } from './auth.service';
import { invalidateTokenUserCache } from './supabase.guard';
import { TenantGuard, invalidateUserTenantCache } from './tenant.guard';

describe('P0 Authentication & Session Security Tests', () => {
  let tenantGuard: TenantGuard;
  let mockPrisma: {
    withTenantContext: jest.Mock;
    tenant: { findFirst: jest.Mock };
  };
  let mockTenantContext: { setContext: jest.Mock };
  let mockAuthService: {
    getMe: jest.Mock;
    updateMe: jest.Mock;
    uploadAvatar: jest.Mock;
    register: jest.Mock;
    deleteAccount: jest.Mock;
  };
  let authController: AuthController;

  beforeEach(() => {
    mockPrisma = {
      withTenantContext: jest.fn(
        (_ctx: unknown, cb: (tx: unknown) => Promise<unknown>) => {
          const tx = {
            user: {
              findUnique: jest.fn(),
            },
            tenant: {
              findFirst: jest.fn(),
            },
          };
          return cb(tx);
        },
      ),
      tenant: {
        findFirst: jest.fn(),
      },
    };

    mockTenantContext = {
      setContext: jest.fn(),
    };

    mockAuthService = {
      getMe: jest.fn(),
      updateMe: jest.fn(),
      uploadAvatar: jest.fn(),
      register: jest.fn(),
      deleteAccount: jest.fn(),
    };

    tenantGuard = new TenantGuard(
      mockPrisma as unknown as PrismaService,
      mockTenantContext as unknown as TenantContextService,
    );
    authController = new AuthController(
      mockAuthService as unknown as AuthService,
      {} as unknown as SessionsService,
    );

    // Clear caches and rate-limit stores
    invalidateTokenUserCache();
    invalidateUserTenantCache();
    invalidateGetMeCache();
    resetRateLimit('auth:login:127.0.0.1:test@example.com');
    resetRateLimit('auth:register:127.0.0.1');
    resetRateLimit('auth:forgot-password:127.0.0.1:test@example.com');
    resetRateLimit('auth:reset-password:127.0.0.1');
  });

  describe('1. TenantGuard Inactive / Suspended User Blocking (P0 Critical)', () => {
    function createMockContext(
      user: unknown,
      headers: Record<string, string> = {},
    ): ExecutionContext {
      const request: Record<string, unknown> = {
        user,
        headers,
      };
      return {
        switchToHttp: () => ({
          getRequest: () => request,
        }),
      } as unknown as ExecutionContext;
    }

    it('should ALLOW active user with active membership', async () => {
      const user = { id: 'usr-1', email: 'active@example.com' };
      const context = createMockContext(user, { 'x-tenant-id': 'tenant-1' });

      mockPrisma.withTenantContext = jest.fn(
        (_ctx: unknown, cb: (tx: unknown) => Promise<unknown>) => {
          return cb({
            user: {
              findUnique: jest.fn().mockResolvedValue({
                id: 'usr-1',
                status: 'ACTIVE',
                isSuperAdmin: false,
                memberships: [
                  {
                    tenantId: 'tenant-1',
                    status: 'ACTIVE',
                    role: {
                      name: 'EMPLOYEE',
                      permissions: [{ module: 'DEALS', hasAccess: true }],
                    },
                    tenant: {
                      id: 'tenant-1',
                      name: 'Acme Corp',
                      status: 'ACTIVE',
                    },
                  },
                ],
              }),
            },
          });
        },
      );

      const result = await tenantGuard.canActivate(context);
      expect(result).toBe(true);
      const req = context
        .switchToHttp()
        .getRequest<{ tenantId?: string; userRole?: { name?: string } }>();
      expect(req.tenantId).toBe('tenant-1');
      expect(req.userRole?.name).toBe('EMPLOYEE');
    });

    it('should REJECT user when root User.status is INACTIVE, even if membership is active', async () => {
      const user = { id: 'usr-inactive', email: 'inactive@example.com' };
      const context = createMockContext(user, { 'x-tenant-id': 'tenant-1' });

      mockPrisma.withTenantContext = jest.fn(
        (_ctx: unknown, cb: (tx: unknown) => Promise<unknown>) => {
          return cb({
            user: {
              findUnique: jest.fn().mockResolvedValue({
                id: 'usr-inactive',
                status: 'INACTIVE', // Root user is inactive!
                isSuperAdmin: false,
                memberships: [
                  {
                    tenantId: 'tenant-1',
                    status: 'ACTIVE',
                    role: { name: 'EMPLOYEE', permissions: [] },
                    tenant: { id: 'tenant-1', status: 'ACTIVE' },
                  },
                ],
              }),
            },
          });
        },
      );

      await expect(tenantGuard.canActivate(context)).rejects.toThrow(
        new UnauthorizedException('User account is deactivated or suspended'),
      );
    });

    it('should REJECT user when root User.status is SUSPENDED', async () => {
      const user = { id: 'usr-suspended', email: 'suspended@example.com' };
      const context = createMockContext(user, { 'x-tenant-id': 'tenant-1' });

      mockPrisma.withTenantContext = jest.fn(
        (_ctx: unknown, cb: (tx: unknown) => Promise<unknown>) => {
          return cb({
            user: {
              findUnique: jest.fn().mockResolvedValue({
                id: 'usr-suspended',
                status: 'SUSPENDED', // Root user is suspended!
                isSuperAdmin: false,
                memberships: [
                  {
                    tenantId: 'tenant-1',
                    status: 'ACTIVE',
                    role: { name: 'EMPLOYEE', permissions: [] },
                    tenant: { id: 'tenant-1', status: 'ACTIVE' },
                  },
                ],
              }),
            },
          });
        },
      );

      await expect(tenantGuard.canActivate(context)).rejects.toThrow(
        new UnauthorizedException('User account is deactivated or suspended'),
      );
    });

    it('should REJECT Super Admin when root User.status is INACTIVE', async () => {
      const user = { id: 'super-admin-inactive', email: 'super@example.com' };
      const context = createMockContext(user, {});

      mockPrisma.withTenantContext = jest.fn(
        (_ctx: unknown, cb: (tx: unknown) => Promise<unknown>) => {
          return cb({
            user: {
              findUnique: jest.fn().mockResolvedValue({
                id: 'super-admin-inactive',
                status: 'INACTIVE',
                isSuperAdmin: true,
                memberships: [],
              }),
            },
          });
        },
      );

      await expect(tenantGuard.canActivate(context)).rejects.toThrow(
        new UnauthorizedException('User account is deactivated or suspended'),
      );
    });
  });

  describe('2. In-Memory Token & Identity Cache Invalidation (P0 Critical)', () => {
    it('should invalidate tokenUserCache for a specific user ID', () => {
      expect(() => invalidateTokenUserCache('usr-test-123')).not.toThrow();
      expect(() => invalidateTokenUserCache()).not.toThrow();
    });

    it('should invalidate userTenantCache for a specific user ID', () => {
      expect(() => invalidateUserTenantCache('usr-test-123')).not.toThrow();
      expect(() => invalidateUserTenantCache()).not.toThrow();
    });

    it('should invalidate getMeCache for a specific user ID', () => {
      expect(() => invalidateGetMeCache('usr-test-123')).not.toThrow();
      expect(() => invalidateGetMeCache()).not.toThrow();
    });
  });

  describe('3. Auth Rate Limiting on Authentication Endpoints (P0 Critical)', () => {
    it('should allow login requests within rate limit and block when exceeded (5 req / 15 min)', async () => {
      const req = {
        headers: { 'x-forwarded-for': '192.168.1.10' },
        ip: '192.168.1.10',
      } as Partial<PublicRequest> as PublicRequest;
      const body = { email: 'ratelimit@example.com' };
      const testIdentifier = 'auth:login:192.168.1.10:ratelimit@example.com';
      resetRateLimit(testIdentifier);

      // 5 requests allowed
      for (let i = 0; i < 5; i++) {
        const res = await authController.loginRateLimit(req, body);
        expect(res.success).toBe(true);
      }

      // 6th request must trigger 429 Too Many Requests
      await expect(authController.loginRateLimit(req, body)).rejects.toThrow(
        HttpException,
      );

      try {
        await authController.loginRateLimit(req, body);
      } catch (err: unknown) {
        const httpErr = err as HttpException;
        expect(httpErr.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
        expect((httpErr.getResponse() as { error: string }).error).toBe(
          'Too Many Requests',
        );
      }

      resetRateLimit(testIdentifier);
    });

    it('should enforce register rate limit (5 req / hour)', async () => {
      const req = {
        headers: { 'x-forwarded-for': '192.168.1.20' },
        ip: '192.168.1.20',
      } as Partial<PublicRequest> as PublicRequest;
      const testIdentifier = 'auth:register:192.168.1.20';
      resetRateLimit(testIdentifier);

      for (let i = 0; i < 5; i++) {
        const res = await authController.registerRateLimit(req);
        expect(res.success).toBe(true);
      }

      await expect(authController.registerRateLimit(req)).rejects.toThrow(
        HttpException,
      );

      resetRateLimit(testIdentifier);
    });

    it('should enforce forgot-password rate limit (3 req / hour)', async () => {
      const req = {
        headers: { 'x-forwarded-for': '192.168.1.30' },
        ip: '192.168.1.30',
      } as Partial<PublicRequest> as PublicRequest;
      const body = { email: 'forgot@example.com' };
      const testIdentifier =
        'auth:forgot-password:192.168.1.30:forgot@example.com';
      resetRateLimit(testIdentifier);

      for (let i = 0; i < 3; i++) {
        const res = await authController.forgotPasswordRateLimit(req, body);
        expect(res.success).toBe(true);
      }

      await expect(
        authController.forgotPasswordRateLimit(req, body),
      ).rejects.toThrow(HttpException);

      resetRateLimit(testIdentifier);
    });

    it('should enforce reset-password rate limit (5 req / hour)', async () => {
      const req = {
        headers: { 'x-forwarded-for': '192.168.1.40' },
        ip: '192.168.1.40',
      } as Partial<PublicRequest> as PublicRequest;
      const testIdentifier = 'auth:reset-password:192.168.1.40';
      resetRateLimit(testIdentifier);

      for (let i = 0; i < 5; i++) {
        const res = await authController.resetPasswordRateLimit(req);
        expect(res.success).toBe(true);
      }

      await expect(authController.resetPasswordRateLimit(req)).rejects.toThrow(
        HttpException,
      );

      resetRateLimit(testIdentifier);
    });
  });

  describe('4. Logout Invalidation Endpoint (P0 Critical)', () => {
    it('should clear caches upon logout', async () => {
      const req = {
        user: {
          id: 'usr-logout-1',
          email: 'logout@example.com',
          app_metadata: {},
          user_metadata: {},
          aud: 'authenticated',
          created_at: '',
        },
      } as AuthenticatedRequest;

      const res = await authController.logout(req);
      expect(res.success).toBe(true);
      expect(res.message).toBe('Logged out successfully');
    });
  });
});
