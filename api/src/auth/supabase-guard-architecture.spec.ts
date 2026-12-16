import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import * as supabaseGuardExports from './supabase.guard';
import {
  evaluatePlatformRestrictions,
  isPasswordResetAllowedPath,
} from './supabase-guard-session.helper';
import {
  enforceGoogleOnlyPolicy,
  extractBearerOrCookieToken,
} from './supabase-guard-token.helper';

describe('Phase 9: SupabaseAuthGuard Architecture & Characterization', () => {
  it('preserves all public exports on supabase.guard.ts', () => {
    expect(typeof supabaseGuardExports.SupabaseAuthGuard).toBe('function');
    expect(typeof supabaseGuardExports.deriveSessionId).toBe('function');
    expect(typeof supabaseGuardExports.invalidatePlatformConfigCache).toBe(
      'function',
    );
    expect(typeof supabaseGuardExports.invalidatePlatformConfigCacheAsync).toBe(
      'function',
    );
    expect(typeof supabaseGuardExports.invalidateSessionCache).toBe(
      'function',
    );
    expect(typeof supabaseGuardExports.invalidateSessionCacheAsync).toBe(
      'function',
    );
    expect(typeof supabaseGuardExports.invalidateTokenUserCache).toBe(
      'function',
    );
    expect(typeof supabaseGuardExports.invalidateTokenUserCacheAsync).toBe(
      'function',
    );
    expect(typeof supabaseGuardExports.setSupabaseClient).toBe('function');
  });

  it('extracts Bearer token and SSR cookie token accurately', () => {
    expect(
      extractBearerOrCookieToken({
        headers: { authorization: 'Bearer tok-123' },
      }),
    ).toBe('tok-123');

    const encodedCookie = encodeURIComponent(JSON.stringify(['cookie-tok-456']));
    expect(
      extractBearerOrCookieToken({
        headers: { cookie: `sb-abc123-auth-token=${encodedCookie}` },
      }),
    ).toBe('cookie-tok-456');

    expect(extractBearerOrCookieToken({ headers: {} })).toBe('');
  });

  it('enforces emergencyMode (Super Admin + AAL2) and maintenanceMode restrictions', () => {
    expect(() =>
      evaluatePlatformRestrictions(
        { emergencyMode: true },
        null,
        { isSuperAdmin: true, aal: 'aal1' },
        '/api/crm/leads',
      ),
    ).toThrow(ForbiddenException);

    expect(() =>
      evaluatePlatformRestrictions(
        { emergencyMode: true },
        null,
        { isSuperAdmin: true, aal: 'aal2' },
        '/api/super-admin/dashboard',
      ),
    ).not.toThrow();

    expect(() =>
      evaluatePlatformRestrictions(
        null,
        { maintenanceMode: true },
        { isSuperAdmin: false, aal: 'aal1' },
        '/api/crm/leads',
      ),
    ).toThrow(ForbiddenException);

    expect(() =>
      evaluatePlatformRestrictions(
        null,
        { maintenanceMode: true },
        { isSuperAdmin: false, aal: 'aal1' },
        '/api/auth/me',
      ),
    ).not.toThrow();
  });

  it('identifies allowed paths during forced password reset', () => {
    expect(isPasswordResetAllowedPath('/api/auth/me')).toBe(true);
    expect(isPasswordResetAllowedPath('/api/auth/password')).toBe(true);
    expect(isPasswordResetAllowedPath('/api/crm/invoices')).toBe(false);
  });

  it('enforces Google-only policy when NODE_ENV is not test', () => {
    const prevEnv = process.env.NODE_ENV;
    const prevEnforce = process.env.ENFORCE_GOOGLE_ONLY_AUTH;
    try {
      process.env.NODE_ENV = 'production';
      process.env.ENFORCE_GOOGLE_ONLY_AUTH = 'true';

      expect(() =>
        enforceGoogleOnlyPolicy(
          {
            id: 'u1',
            app_metadata: { provider: 'email' },
            user_metadata: { email_verified: true },
            amr: ['password'],
            aud: 'authenticated',
            created_at: '',
          },
          'hash-1',
        ),
      ).toThrow(UnauthorizedException);

      expect(() =>
        enforceGoogleOnlyPolicy(
          {
            id: 'u2',
            app_metadata: { provider: 'google' },
            user_metadata: { email_verified: true },
            amr: ['oauth'],
            aud: 'authenticated',
            created_at: '',
          },
          'hash-2',
        ),
      ).not.toThrow();
    } finally {
      process.env.NODE_ENV = prevEnv;
      process.env.ENFORCE_GOOGLE_ONLY_AUTH = prevEnforce;
    }
  });
});
