import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  getErrorCode,
  getErrorMessage,
  getErrorStack,
  getErrorStatus,
  isPrismaKnownRequestError,
} from './error.types';
import {
  RequestWithContext,
  assertAuthenticatedRequest,
  assertTenantRequest,
  getRequestIp,
  getRequestUserAgent,
} from './request.types';

describe('Shared Type Safety Helpers', () => {
  describe('error.types', () => {
    it('extracts message from Error, objects, strings, and primitives', () => {
      expect(getErrorMessage(new Error('boom'))).toBe('boom');
      expect(getErrorMessage({ message: 'obj boom' })).toBe('obj boom');
      expect(getErrorMessage('str boom')).toBe('str boom');
      expect(getErrorMessage(42)).toBe('42');
    });

    it('extracts stack only from Error instances', () => {
      const err = new Error('with stack');
      expect(getErrorStack(err)).toContain('with stack');
      expect(getErrorStack({ stack: 'fake' })).toBeUndefined();
    });

    it('extracts string error code when present', () => {
      expect(getErrorCode({ code: 'P2002' })).toBe('P2002');
      expect(getErrorCode({ code: 123 })).toBeUndefined();
      expect(getErrorCode(null)).toBeUndefined();
    });

    it('extracts numeric status or statusCode when present', () => {
      expect(getErrorStatus({ status: 403 })).toBe(403);
      expect(getErrorStatus({ statusCode: 401 })).toBe(401);
      expect(getErrorStatus({ status: '403' })).toBeUndefined();
      expect(getErrorStatus(undefined)).toBeUndefined();
    });

    it('identifies PrismaClientKnownRequestError instances', () => {
      const prismaErr = new Prisma.PrismaClientKnownRequestError('Unique', {
        code: 'P2002',
        clientVersion: '6.19.3',
      });
      expect(isPrismaKnownRequestError(prismaErr)).toBe(true);
      expect(isPrismaKnownRequestError(new Error('other'))).toBe(false);
    });
  });

  describe('request.types', () => {
    it('rejects unauthenticated requests at runtime', () => {
      const req = { headers: {} } as RequestWithContext;
      expect(() => assertAuthenticatedRequest(req)).toThrow(
        UnauthorizedException,
      );
    });

    it('rejects authenticated requests without tenantId when tenant context is required', () => {
      const req = {
        headers: {},
        user: {
          id: 'user-1',
          app_metadata: {},
          user_metadata: {},
          aud: '',
          created_at: '',
        },
      } as RequestWithContext;
      expect(() => assertAuthenticatedRequest(req)).not.toThrow();
      expect(() => assertTenantRequest(req)).toThrow(ForbiddenException);
    });

    it('accepts requests with valid user and tenantId', () => {
      const req = {
        headers: { 'user-agent': 'jest-test' },
        ip: '127.0.0.1',
        user: {
          id: 'user-1',
          app_metadata: {},
          user_metadata: {},
          aud: '',
          created_at: '',
        },
        tenantId: 'tenant-1',
      } as RequestWithContext;
      expect(() => assertTenantRequest(req)).not.toThrow();
      expect(getRequestIp(req)).toBe('127.0.0.1');
      expect(getRequestUserAgent(req)).toBe('jest-test');
    });

    it('extracts IP from x-forwarded-for when req.ip is absent', () => {
      const req = {
        ip: '',
        headers: { 'x-forwarded-for': '203.0.113.10, 10.0.0.1' },
      } as unknown as RequestWithContext;
      expect(getRequestIp(req)).toBe('203.0.113.10');
    });
  });
});
