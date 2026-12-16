import {
  ExecutionContext,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';
import { getSessionTimeoutConfig } from '../common/utils/session-config.util';
import type { AuthenticatedRequest } from '../common/types/request.types';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { SessionsController } from './sessions.controller';
import { SessionsService } from './sessions.service';
import {
  SupabaseAuthGuard,
  invalidateSessionCache,
  invalidateTokenUserCache,
  setSupabaseClient,
} from './supabase.guard';

interface MockSessionRow {
  id: string;
  userId?: string;
  sessionId?: string;
  createdAt?: Date;
  lastActiveAt?: Date;
  expiresAt?: Date | null;
  revokedAt?: Date | null;
  [key: string]: unknown;
}

describe('Active Session & Device Security Tests (Phase 1, Phase 2, Phase 3)', () => {
  type AuthArgs = ConstructorParameters<typeof AuthService>;
  let sessionsService: SessionsService;
  let sessionsController: SessionsController;
  let supabaseAuthGuard: SupabaseAuthGuard;
  let authService: AuthService;
  let authController: AuthController;
  let mockPrisma: {
    userSession: {
      findMany: jest.Mock;
      findFirst: jest.Mock;
      findUnique: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
      create: jest.Mock;
    };
    auditLog: { create: jest.Mock };
    user: { update: jest.Mock; findUnique: jest.Mock };
    platformConfig: { findUnique: jest.Mock };
    platformSecurityState: { findUnique: jest.Mock };
  };
  let mockBrandingService: Record<string, unknown>;
  let mockSessions: MockSessionRow[];

  function createMockContext(
    token: string,
    userAgent = 'Chrome',
  ): ExecutionContext {
    const request: Record<string, unknown> = {
      headers: {
        authorization: `Bearer ${token}`,
        'user-agent': userAgent,
      },
      ip: '127.0.0.1',
    };
    return {
      switchToHttp: () => ({
        getRequest: () => request,
      }),
    } as unknown as ExecutionContext;
  }

  function createValidTestJwt(payloadObj: Record<string, unknown>): string {
    const header = Buffer.from(
      JSON.stringify({ alg: 'HS256', typ: 'JWT' }),
    ).toString('base64');
    const iss = process.env.SUPABASE_URL
      ? `${process.env.SUPABASE_URL.replace(/\/+$/, '')}/auth/v1`
      : undefined;
    const enrichedPayload = {
      ...(iss ? { iss, aud: 'authenticated' } : {}),
      exp: Math.floor(Date.now() / 1000) + 3600,
      ...payloadObj,
    };
    const payload = Buffer.from(JSON.stringify(enrichedPayload)).toString(
      'base64',
    );
    const signature = 'test_signature_bytes_123';
    return `${header}.${payload}.${signature}`;
  }

  beforeEach(() => {
    mockSessions = [
      {
        id: 'sess-1',
        userId: 'usr-alice',
        sessionId: 'supabase-sess-alice-1',
        refreshTokenHash: 'hash-12345',
        deviceType: 'desktop',
        browser: 'Google Chrome',
        operatingSystem: 'Windows',
        ipAddress: '192.168.1.10',
        userAgent:
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0',
        createdAt: new Date(Date.now() - 3600000), // 1 hour ago
        lastActiveAt: new Date(Date.now() - 60000), // 1 min ago
        expiresAt: null,
        revokedAt: null,
      },
      {
        id: 'sess-2',
        userId: 'usr-alice',
        sessionId: 'supabase-sess-alice-2',
        refreshTokenHash: 'hash-67890',
        deviceType: 'mobile',
        browser: 'Apple Safari',
        operatingSystem: 'iOS',
        ipAddress: '192.168.1.20',
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)',
        createdAt: new Date(Date.now() - 7200000), // 2 hours ago
        lastActiveAt: new Date(Date.now() - 1800000), // 30 min ago
        expiresAt: null,
        revokedAt: null,
      },
      {
        id: 'sess-bob-1',
        userId: 'usr-bob',
        sessionId: 'supabase-sess-bob-1',
        refreshTokenHash: 'hash-bob-secret',
        deviceType: 'desktop',
        browser: 'Mozilla Firefox',
        operatingSystem: 'macOS',
        ipAddress: '10.0.0.5',
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:109.0)',
        createdAt: new Date(Date.now() - 1000000),
        lastActiveAt: new Date(Date.now() - 50000),
        expiresAt: null,
        revokedAt: null,
      },
    ];

    mockPrisma = {
      userSession: {
        findMany: jest.fn(
          ({
            where,
          }: {
            where: {
              userId?: string;
              sessionId?: string | { not?: string };
              revokedAt?: null;
              lastActiveAt?: { lte?: Date };
            };
          }) => {
            return Promise.resolve(
              mockSessions.filter((s) => {
                if (where.userId && s.userId !== where.userId) return false;
                if (
                  typeof where.sessionId === 'object' &&
                  where.sessionId.not &&
                  s.sessionId === where.sessionId.not
                )
                  return false;
                if (where.revokedAt === null && s.revokedAt !== null)
                  return false;
                return true;
              }),
            );
          },
        ),
        findFirst: jest.fn(
          ({
            where,
          }: {
            where: { id?: string; userId?: string; sessionId?: string };
          }) => {
            return Promise.resolve(
              mockSessions.find((s) => {
                if (where.id && s.id !== where.id) return false;
                if (where.userId && s.userId !== where.userId) return false;
                if (where.sessionId && s.sessionId !== where.sessionId)
                  return false;
                return true;
              }) || null,
            );
          },
        ),
        findUnique: jest.fn(
          ({ where }: { where: { sessionId?: string; id?: string } }) => {
            return Promise.resolve(
              mockSessions.find(
                (s) => s.sessionId === where.sessionId || s.id === where.id,
              ) || null,
            );
          },
        ),
        update: jest.fn(
          ({
            where,
            data,
          }: {
            where: { id?: string; sessionId?: string };
            data: Partial<MockSessionRow>;
          }) => {
            const session = mockSessions.find(
              (s) => s.id === where.id || s.sessionId === where.sessionId,
            );
            if (!session) return Promise.reject(new Error('Record not found'));
            Object.assign(session, data);
            return Promise.resolve(session);
          },
        ),
        updateMany: jest.fn(
          ({
            where,
            data,
          }: {
            where: {
              userId?: string;
              sessionId?: string | { not?: string };
              revokedAt?: null;
              lastActiveAt?: { lte?: Date };
            };
            data: Partial<MockSessionRow>;
          }) => {
            let count = 0;
            for (const s of mockSessions) {
              if (where.userId && s.userId !== where.userId) continue;
              if (
                typeof where.sessionId === 'string' &&
                s.sessionId !== where.sessionId
              )
                continue;
              if (
                typeof where.sessionId === 'object' &&
                where.sessionId.not &&
                s.sessionId === where.sessionId.not
              )
                continue;
              if (where.revokedAt === null && s.revokedAt !== null) continue;
              if (
                where.lastActiveAt?.lte &&
                s.lastActiveAt &&
                s.lastActiveAt > where.lastActiveAt.lte
              )
                continue;
              Object.assign(s, data);
              count++;
            }
            return Promise.resolve({ count });
          },
        ),
        create: jest.fn(({ data }: { data: Omit<MockSessionRow, 'id'> }) => {
          const newSess: MockSessionRow = {
            id: `sess-${Date.now()}`,
            ...data,
            createdAt: new Date(),
            revokedAt: null,
          };
          mockSessions.push(newSess);
          return Promise.resolve(newSess);
        }),
      },
      auditLog: {
        create: jest.fn().mockResolvedValue({ id: 'audit-1' }),
      },
      user: {
        update: jest.fn().mockResolvedValue({}),
        findUnique: jest.fn().mockResolvedValue(null),
      },
      platformConfig: {
        findUnique: jest.fn().mockResolvedValue(null),
      },
      platformSecurityState: {
        findUnique: jest.fn().mockResolvedValue(null),
      },
    };

    mockBrandingService = {};

    const mockSupabaseClient = {
      auth: {
        getClaims: jest.fn((token: string) => {
          try {
            const parts = token.split('.');
            if (parts.length >= 2) {
              const claims = JSON.parse(
                Buffer.from(parts[1], 'base64').toString('utf-8'),
              ) as Record<string, unknown>;
              return Promise.resolve({ data: { claims }, error: null });
            }
          } catch {
            // Invalid token
          }
          return Promise.resolve({
            data: null,
            error: new Error('Invalid token'),
          });
        }),
        getUser: jest.fn((token: string) => {
          try {
            const parts = token.split('.');
            if (parts.length >= 2) {
              const payload = JSON.parse(
                Buffer.from(parts[1], 'base64').toString('utf-8'),
              ) as { sub?: string; email?: string };
              return Promise.resolve({
                data: {
                  user: {
                    id: payload.sub || 'usr-alice',
                    email: payload.email || 'alice@example.com',
                    user_metadata: {},
                    app_metadata: {},
                    role: 'authenticated',
                    aud: 'authenticated',
                  },
                },
                error: null,
              });
            }
          } catch {
            // Invalid token
          }
          return Promise.resolve({
            data: null,
            error: new Error('Invalid token'),
          });
        }),
      },
    };
    setSupabaseClient(mockSupabaseClient);

    const prismaService = mockPrisma as unknown as PrismaService;
    sessionsService = new SessionsService(prismaService);
    sessionsController = new SessionsController(sessionsService);
    authService = new AuthService(
      prismaService,
      mockBrandingService as unknown as AuthArgs[1],
    );
    authController = new AuthController(authService, sessionsService);
    supabaseAuthGuard = new SupabaseAuthGuard(prismaService);

    invalidateSessionCache();
    invalidateTokenUserCache();
  });

  describe('1. User Session Listing & Data Sanitization', () => {
    it("should return ONLY the authenticated user's sessions and NEVER expose token hashes", async () => {
      const result = await sessionsService.listUserSessions(
        'usr-alice',
        'supabase-sess-alice-1',
      );

      expect(result).toHaveLength(2);
      expect(result.every((s) => s.id !== 'sess-bob-1')).toBe(true);

      // Verify no sensitive token material exists
      for (const sess of result) {
        expect(
          (sess as unknown as Record<string, unknown>).refreshTokenHash,
        ).toBeUndefined();
        expect(
          (sess as unknown as Record<string, unknown>).sessionId,
        ).toBeUndefined();
        expect(sess.browser).toBeDefined();
        expect(sess.operatingSystem).toBeDefined();
        expect(sess.deviceType).toBeDefined();
      }

      // Verify current session identification
      const current = result.find((s) => s.id === 'sess-1');
      expect(current?.isCurrent).toBe(true);
      const other = result.find((s) => s.id === 'sess-2');
      expect(other?.isCurrent).toBe(false);
    });

    it('should return session list through controller with active counts', async () => {
      const mockReq = {
        user: {
          id: 'usr-alice',
          app_metadata: {},
          user_metadata: {},
          aud: 'authenticated',
          created_at: '',
        },
        sessionId: 'supabase-sess-alice-1',
        headers: { 'user-agent': 'Chrome' },
      } as AuthenticatedRequest;

      const res = await sessionsController.getSessions(mockReq);
      expect(res.success).toBe(true);
      expect(res.data.count).toBe(2);
      expect(res.data.activeCount).toBe(2);
      expect(res.data.sessions[0].isCurrent).toBe(true);
    });
  });

  describe('2. Per-Session Revocation & IDOR Protection', () => {
    it('should allow user to revoke their own remote session', async () => {
      const result = await sessionsService.revokeSession(
        'usr-alice',
        'sess-2',
        'supabase-sess-alice-1',
        '192.168.1.10',
        'Chrome',
      );

      expect(result.success).toBe(true);
      expect(result.isCurrent).toBe(false);

      const target = mockSessions.find((s) => s.id === 'sess-2');
      expect(target?.revokedAt).not.toBeNull();
      expect(mockPrisma.auditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            action: 'SESSION_REVOKED_REMOTE',
            userId: 'usr-alice',
          }) as unknown,
        }),
      );
    });

    it("should PREVENT IDOR: Alice CANNOT revoke Bob's session", async () => {
      await expect(
        sessionsService.revokeSession(
          'usr-alice',
          'sess-bob-1',
          'supabase-sess-alice-1',
        ),
      ).rejects.toThrow(NotFoundException);

      const bobSession = mockSessions.find((s) => s.id === 'sess-bob-1');
      expect(bobSession?.revokedAt).toBeNull();
    });

    it('should PREVENT IDOR: Super Admin cannot use session endpoints to bypass user ownership', async () => {
      await expect(
        sessionsService.revokeSession(
          'usr-admin-super',
          'sess-alice-1',
          'supabase-sess-super',
        ),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('3. Revoke All Other Sessions', () => {
    it('should revoke all other sessions while keeping the current session active', async () => {
      const result = await sessionsService.revokeAllOtherSessions(
        'usr-alice',
        'supabase-sess-alice-1',
        '192.168.1.10',
        'Chrome',
      );

      expect(result.success).toBe(true);
      expect(result.revokedCount).toBe(1);

      const currentSess = mockSessions.find((s) => s.id === 'sess-1');
      expect(currentSess?.revokedAt).toBeNull();

      const otherSess = mockSessions.find((s) => s.id === 'sess-2');
      expect(otherSess?.revokedAt).not.toBeNull();

      expect(mockPrisma.auditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            action: 'ALL_OTHER_SESSIONS_REVOKED',
            userId: 'usr-alice',
          }) as unknown,
        }),
      );
    });
  });

  describe('4. Server-Side Guard Session Revocation Enforcement', () => {
    it('should REJECT API access when the session identifier is marked revoked', async () => {
      const token = createValidTestJwt({
        sub: 'usr-alice',
        email: 'alice@example.com',
        session_id: 'supabase-sess-alice-2',
      });

      // Mark session 2 as revoked
      const target = mockSessions.find(
        (s) => s.sessionId === 'supabase-sess-alice-2',
      );
      if (target) target.revokedAt = new Date();

      invalidateSessionCache('supabase-sess-alice-2');

      const context = createMockContext(token);

      await expect(supabaseAuthGuard.canActivate(context)).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('should REJECT API access when session is invalidated via fast cache', async () => {
      const token = createValidTestJwt({
        sub: 'usr-alice',
        email: 'alice@example.com',
        session_id: 'supabase-sess-revoked-fast',
      });

      invalidateSessionCache('supabase-sess-revoked-fast');

      const context = createMockContext(token);

      await expect(supabaseAuthGuard.canActivate(context)).rejects.toThrow(
        UnauthorizedException,
      );
    });
  });

  describe('5. Password Change Session Invalidation (Phase 2)', () => {
    it('should invalidate all remote sessions on password change while preserving current session', async () => {
      const result = await authService.handlePasswordChanged(
        'usr-alice',
        'supabase-sess-alice-1',
        '192.168.1.10',
        'Chrome',
      );

      expect(result.success).toBe(true);
      expect(result.revokedCount).toBe(1);

      // Alice's remote session 2 must be revoked
      const sess2 = mockSessions.find((s) => s.id === 'sess-2');
      expect(sess2?.revokedAt).not.toBeNull();

      // Alice's current session 1 must remain active
      const sess1 = mockSessions.find((s) => s.id === 'sess-1');
      expect(sess1?.revokedAt).toBeNull();

      // Bob's session must NOT be affected
      const sessBob = mockSessions.find((s) => s.id === 'sess-bob-1');
      expect(sessBob?.revokedAt).toBeNull();

      // Audit log must be created
      expect(mockPrisma.auditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            action: 'PASSWORD_CHANGED',
            userId: 'usr-alice',
            details: expect.objectContaining({
              remoteSessionsRevoked: 1,
              currentSessionPreserved: true,
            }) as unknown,
          }) as unknown,
        }),
      );
    });

    it('should trigger password change through controller and log audit event', async () => {
      const mockReq = {
        user: {
          id: 'usr-alice',
          app_metadata: {},
          user_metadata: {},
          aud: 'authenticated',
          created_at: '',
        },
        sessionId: 'supabase-sess-alice-1',
        headers: { 'user-agent': 'Chrome' },
        ip: '192.168.1.10',
      } as AuthenticatedRequest;

      const res = await authController.changePassword(mockReq);
      expect(res.success).toBe(true);
      expect(res.data.revokedCount).toBe(1);
    });
  });

  describe('6. Password Reset Session Invalidation (Phase 2)', () => {
    it('should invalidate all previous sessions when password is reset via recovery', async () => {
      const result = await authService.handlePasswordReset(
        'usr-alice',
        'recovery-session-new',
        '192.168.1.50',
        'Safari',
      );

      expect(result.success).toBe(true);
      expect(result.revokedCount).toBe(2);

      // All prior sessions of Alice must be marked revoked
      const sess1 = mockSessions.find((s) => s.id === 'sess-1');
      const sess2 = mockSessions.find((s) => s.id === 'sess-2');
      expect(sess1?.revokedAt).not.toBeNull();
      expect(sess2?.revokedAt).not.toBeNull();

      // Bob's session remains untouched
      const sessBob = mockSessions.find((s) => s.id === 'sess-bob-1');
      expect(sessBob?.revokedAt).toBeNull();

      expect(mockPrisma.auditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            action: 'PASSWORD_RESET_COMPLETED',
            userId: 'usr-alice',
          }) as unknown,
        }),
      );
    });

    it('should trigger password-reset-completed endpoint in controller', async () => {
      const mockReq = {
        user: {
          id: 'usr-alice',
          app_metadata: {},
          user_metadata: {},
          aud: 'authenticated',
          created_at: '',
        },
        sessionId: 'recovery-session-new',
        headers: { 'user-agent': 'Safari' },
        ip: '192.168.1.50',
      } as AuthenticatedRequest;

      const res = await authController.passwordResetCompleted(mockReq);
      expect(res.success).toBe(true);
      expect(res.data.revokedCount).toBe(2);
    });
  });

  describe('7. Idle & Absolute Session Timeout Enforcement (Phase 3)', () => {
    it('should validate session timeout configuration and use enterprise defaults', () => {
      const config = getSessionTimeoutConfig();
      expect(config.idleTimeoutMs).toBe(30 * 60 * 1000); // 30 mins
      expect(config.absoluteTimeoutMs).toBe(24 * 60 * 60 * 1000); // 24 hours
      expect(config.lastActiveThrottleMs).toBe(60 * 1000); // 60s
    });

    it('should ALLOW request when session is active and within both idle and absolute limits', async () => {
      const token = createValidTestJwt({
        sub: 'usr-alice',
        email: 'alice@example.com',
        session_id: 'supabase-sess-alice-1',
      });

      const context = createMockContext(token);
      const allowed = await supabaseAuthGuard.canActivate(context);
      expect(allowed).toBe(true);
    });

    it('reuses authoritative auth records only within the same HTTP request', async () => {
      const token = createValidTestJwt({
        sub: 'usr-alice',
        email: 'alice@example.com',
        session_id: 'supabase-sess-alice-1',
      });
      const context = createMockContext(token);

      await supabaseAuthGuard.canActivate(context);
      const firstCounts = {
        user: mockPrisma.user.findUnique.mock.calls.length,
        session: mockPrisma.userSession.findUnique.mock.calls.length,
        config: mockPrisma.platformConfig.findUnique.mock.calls.length,
        security: mockPrisma.platformSecurityState.findUnique.mock.calls.length,
      };
      await supabaseAuthGuard.canActivate(context);

      expect(mockPrisma.user.findUnique).toHaveBeenCalledTimes(
        firstCounts.user,
      );
      expect(mockPrisma.userSession.findUnique).toHaveBeenCalledTimes(
        firstCounts.session,
      );
      expect(mockPrisma.platformConfig.findUnique).toHaveBeenCalledTimes(
        firstCounts.config,
      );
      expect(mockPrisma.platformSecurityState.findUnique).toHaveBeenCalledTimes(
        firstCounts.security,
      );
    });

    it('should REJECT and mark session revoked when IDLE timeout is exceeded (>30 min inactive)', async () => {
      const token = createValidTestJwt({
        sub: 'usr-alice',
        email: 'alice@example.com',
        session_id: 'supabase-sess-alice-idle-expired',
      });

      // Insert an idle-expired session (lastActiveAt 45 mins ago)
      mockSessions.push({
        id: 'sess-idle',
        userId: 'usr-alice',
        sessionId: 'supabase-sess-alice-idle-expired',
        createdAt: new Date(Date.now() - 3600000), // 1 hour ago
        lastActiveAt: new Date(Date.now() - 45 * 60 * 1000), // 45 min ago (> 30 min)
        revokedAt: null,
      });

      const context = createMockContext(token);

      await expect(supabaseAuthGuard.canActivate(context)).rejects.toThrow(
        UnauthorizedException,
      );

      // Verify session was marked revoked in DB
      const session = mockSessions.find(
        (s) => s.sessionId === 'supabase-sess-alice-idle-expired',
      );
      expect(session?.revokedAt).not.toBeNull();

      // Verify audit log for idle timeout was created
      expect(mockPrisma.auditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            action: 'SESSION_EXPIRED_IDLE',
            userId: 'usr-alice',
          }) as unknown,
        }),
      );
    });

    it('should REJECT and mark session revoked when ABSOLUTE timeout is exceeded (>24 hours duration)', async () => {
      const token = createValidTestJwt({
        sub: 'usr-alice',
        email: 'alice@example.com',
        session_id: 'supabase-sess-alice-absolute-expired',
      });

      // Insert an absolute-expired session (createdAt 25 hours ago, active 2 mins ago)
      mockSessions.push({
        id: 'sess-abs',
        userId: 'usr-alice',
        sessionId: 'supabase-sess-alice-absolute-expired',
        createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000), // 25 hours ago (> 24 hours)
        lastActiveAt: new Date(Date.now() - 2 * 60 * 1000), // 2 min ago (active!)
        revokedAt: null,
      });

      const context = createMockContext(token);

      await expect(supabaseAuthGuard.canActivate(context)).rejects.toThrow(
        UnauthorizedException,
      );

      // Verify session was marked revoked in DB
      const session = mockSessions.find(
        (s) => s.sessionId === 'supabase-sess-alice-absolute-expired',
      );
      expect(session?.revokedAt).not.toBeNull();

      // Verify audit log for absolute timeout was created
      expect(mockPrisma.auditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            action: 'SESSION_EXPIRED_ABSOLUTE',
            userId: 'usr-alice',
          }) as unknown,
        }),
      );
    });

    it('should NOT allow activity to extend absolute timeout lifetime', async () => {
      const token = createValidTestJwt({
        sub: 'usr-alice',
        email: 'alice@example.com',
        session_id: 'supabase-sess-alice-abs-2',
      });

      const absSess = {
        id: 'sess-abs-2',
        userId: 'usr-alice',
        sessionId: 'supabase-sess-alice-abs-2',
        createdAt: new Date(Date.now() - 24.5 * 60 * 60 * 1000), // 24.5 hours ago
        lastActiveAt: new Date(Date.now() - 10000), // active 10 seconds ago
        revokedAt: null,
      };
      mockSessions.push(absSess);

      const context = createMockContext(token);
      await expect(supabaseAuthGuard.canActivate(context)).rejects.toThrow(
        UnauthorizedException,
      );
      expect(absSess.revokedAt).not.toBeNull();
    });

    it('should allow active persistent session (Remember Me = ON) to remain valid beyond 24 hours', async () => {
      const token = createValidTestJwt({
        sub: 'usr-alice',
        email: 'alice@example.com',
        session_id: 'supabase-sess-alice-persistent-1',
      });

      // Session created 5 days ago with rememberMe: true
      const persistentSession = {
        id: 'sess-persist-1',
        userId: 'usr-alice',
        sessionId: 'supabase-sess-alice-persistent-1',
        createdAt: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000), // 5 days ago
        lastActiveAt: new Date(Date.now() - 10 * 60 * 1000), // 10 min ago
        expiresAt: new Date(Date.now() + 25 * 24 * 60 * 60 * 1000), // 25 days remaining
        revokedAt: null,
        rememberMe: true,
      };
      mockSessions.push(persistentSession);

      const context = createMockContext(token);
      const canActivate = await supabaseAuthGuard.canActivate(context);
      expect(canActivate).toBe(true);
      expect(persistentSession.revokedAt).toBeNull();
    });

    it('should reject persistent session when expired past 30 days (Remember Me = ON)', async () => {
      const token = createValidTestJwt({
        sub: 'usr-alice',
        email: 'alice@example.com',
        session_id: 'supabase-sess-alice-persistent-expired',
      });

      // Session created 31 days ago with rememberMe: true
      const expiredPersistentSession = {
        id: 'sess-persist-exp',
        userId: 'usr-alice',
        sessionId: 'supabase-sess-alice-persistent-expired',
        createdAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000), // 31 days ago
        lastActiveAt: new Date(Date.now() - 5 * 60 * 1000),
        expiresAt: new Date(Date.now() - 1 * 24 * 60 * 60 * 1000), // expired 1 day ago
        revokedAt: null,
        rememberMe: true,
      };
      mockSessions.push(expiredPersistentSession);

      const context = createMockContext(token);
      await expect(supabaseAuthGuard.canActivate(context)).rejects.toThrow(
        UnauthorizedException,
      );
      expect(expiredPersistentSession.revokedAt).not.toBeNull();
    });

    it('coalesces concurrent last-active writes with a database-side throttle predicate', async () => {
      const sessionId = 'supabase-sess-concurrent-activity';
      const token = createValidTestJwt({
        sub: 'usr-alice',
        email: 'alice@example.com',
        session_id: sessionId,
      });
      mockSessions.push({
        id: 'sess-concurrent-activity',
        userId: 'usr-alice',
        sessionId,
        createdAt: new Date(Date.now() - 10 * 60 * 1000),
        lastActiveAt: new Date(Date.now() - 2 * 60 * 1000),
        revokedAt: null,
      });
      mockPrisma.userSession.updateMany.mockClear();

      await Promise.all([
        supabaseAuthGuard.canActivate(createMockContext(token)),
        supabaseAuthGuard.canActivate(createMockContext(token)),
      ]);

      const activityResults = await Promise.all(
        mockPrisma.userSession.updateMany.mock.results.map(
          (result) => result.value as Promise<{ count: number }>,
        ),
      );
      expect(
        activityResults.reduce((sum, result) => sum + result.count, 0),
      ).toBe(1);
      expect(mockPrisma.userSession.updateMany).toHaveBeenCalledTimes(1);
      const activityCalls = mockPrisma.userSession.updateMany.mock
        .calls as Array<
        [
          {
            where: {
              sessionId?: string;
              revokedAt?: null;
              lastActiveAt?: { lte?: Date };
            };
          },
        ]
      >;
      const activityWhere = activityCalls.find(
        ([call]) => call.where.sessionId === sessionId,
      )?.[0].where;
      expect(activityWhere?.sessionId).toBe(sessionId);
      expect(activityWhere?.revokedAt).toBeNull();
      expect(activityWhere?.lastActiveAt?.lte).toBeInstanceOf(Date);
    });

    it('should revoke active database session on logout and block subsequent requests', async () => {
      const token = createValidTestJwt({
        sub: 'usr-alice',
        email: 'alice@example.com',
        session_id: 'supabase-sess-alice-logout-test',
      });

      const logoutSess = {
        id: 'sess-logout-target',
        userId: 'usr-alice',
        sessionId: 'supabase-sess-alice-logout-test',
        createdAt: new Date(),
        lastActiveAt: new Date(),
        expiresAt: null,
        revokedAt: null,
        rememberMe: true,
      };
      mockSessions.push(logoutSess);

      // 1. Initial request succeeds
      const context = createMockContext(token);
      expect(await supabaseAuthGuard.canActivate(context)).toBe(true);

      // 2. Perform logout
      const req = {
        user: {
          id: 'usr-alice',
          sub: 'usr-alice',
          sessionId: 'supabase-sess-alice-logout-test',
        },
        sessionId: 'supabase-sess-alice-logout-test',
        headers: { 'user-agent': 'Chrome' },
        ip: '127.0.0.1',
      } as unknown as AuthenticatedRequest;
      const logoutResult = await authController.logout(req);
      expect(logoutResult.success).toBe(true);
      expect(logoutSess.revokedAt).not.toBeNull();

      // 3. Subsequent request with the same token is rejected
      await expect(supabaseAuthGuard.canActivate(context)).rejects.toThrow(
        UnauthorizedException,
      );
    });
  });
});
