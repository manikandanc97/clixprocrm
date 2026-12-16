# ClixPro CRM — Runtime Stabilization Report

**Date:** 2026-12-16

---

## 1. Admin-to-CRM Workspace Switching Stabilization

### Root Cause & Verification
1. **Stale Running Frontend Server:** Port `3000` is running `node.exe` (`PID 11532`, started `16-12-2026 10.17.03 AM`, `web/node_modules/next/dist/server/lib/start-server.js`). Port `4000` is running `node --enable-source-maps D:\Projects\project\clixprocrm\api\dist\main` (`PID 8696`, started `16-12-2026 1.23.55 PM`).
2. **Automatic Single-Shot `refreshUser()` Recovery:**
   - **`web/features/auth/components/auth-provider.tsx`**: `refreshUser()` returns `Promise<AuthUser | null>`, checks `isLoggingOut.current` before and after `getSession()` / `fetchCurrentUser()`, clears tenant context + React Query + Zustand store when `prevUser.id !== currentUser.id`, and handles `INVITATION_REQUIRED` / `NEEDS_ONBOARDING` cleanly.
   - **`web/features/auth/components/protected-route.tsx`**: Uses `attemptedStaleRefreshRef` (`useRef(false)`) to trigger `refreshUser()` at most once when `isSuperAdmin && user && user.ownCompanyWorkspace === undefined`, preventing infinite refresh loops.
   - **`web/tests/super-admin/super-admin-tenant-switch.spec.ts`**: All 8 switching/isolation Playwright tests pass (`44/44` total isolated Playwright tests passing), verifying valid own-company switching, missing/null metadata, stale profile auto-refresh, concurrent response rejection, suspended workspace handling, and CRM-to-Admin return.

---

## 2. Backend Startup & Seed Safety

- **`api/src/prisma/prisma-seed.service.ts`**: `onModuleInit()` skips seeding unless `process.env.ENABLE_STARTUP_SEED === 'true'`, logging `[SEED] Startup canonical seed skipped (...)` by default.
- **`api/scripts/seed-canonical.ts` & `api/package.json`**: `npm run seed:canonical` explicitly invokes `PrismaSeedService.runCanonicalSeed()` outside normal app startup.
- **Verification:** `src/prisma/prisma-seed.spec.ts` and `src/prisma/prisma-rls.spec.ts` pass; seed command was NOT executed against the shared remote Supabase database.

---

## 3. Redis & BullMQ Stabilization

- **`api/src/queue/queue.module.ts`**:
  - Non-production missing `REDIS_URL` uses `lazyConnect: true`, `enableOfflineQueue: false`, `enableReadyCheck: false`, `retryStrategy: () => null` (zero-retry fail-fast; no localhost retry loop).
  - Production missing `REDIS_URL` throws `[FATAL] REDIS_URL environment variable is mandatory for BullMQ queue operations in production.`.
  - `rediss://` enforces `rejectUnauthorized: process.env.REDIS_TLS_REJECT_UNAUTHORIZED !== 'false'` (TLS certificate verification enabled by default).
  - `retryStrategy` halts reconnect attempts after 10 retries (`return null`).
- **`api/src/queue/queue.constants.ts` & `api/src/queue/producers/*.producer.ts`**: `isBullQueueReady()` checks queue presence and `.client.status`; producers check `isQueueAvailable()` and return `{ enqueued: false }` explicitly rather than silently dropping or reporting success.
- **Verification:** `src/queue/` and `src/common/` unit tests pass with mocked Redis.

---

## 4. Prisma Slow Query Investigation

- **`api/src/prisma/prisma.service.ts`**: Logs `Slow Query [${e.duration}ms]` when `e.duration > 100` (`NODE_ENV !== 'production'` or `PRISMA_LOG_QUERIES === 'true'`).
- **Distinction:** Total query duration measured by Prisma `$on('query')` against a remote Supabase pooler includes network RTT + TLS/pooler overhead + `withTenantContext` transaction initialization (`set_config('app.current_tenant_id', ...)` / `set_config('app.is_super_admin', ...)`) + SQL execution. Warning thresholds were NOT raised to hide slow queries, and transaction-local tenant context, row locks, and financial safeguards remain intact. `EXPLAIN ANALYZE` against live PostgreSQL remains deferred to an isolated PostgreSQL environment.

---

## 5. Safe Local Restart Procedure (ClixPro Processes Only)

1. Identify only ClixPro listeners on ports `3000` and `4000` via `Get-NetTCPConnection -LocalPort 3000,4000 -State Listen` and verify `CommandLine` matches `d:\Projects\project\clixprocrm\web` / `d:\Projects\project\clixprocrm\api`.
2. Stop only those verified PIDs (`Stop-Process -Id <PID>`).
3. Verify `ENABLE_STARTUP_SEED` is unset/`false` and `REDIS_URL` / `DATABASE_URL` point to intended targets (do not attach dev workers to production queues).
4. Start updated builds (`api`: `npm run start:prod`, `web`: `npm run start`).
