# Phase 12.1: Backend Type Safety Foundation

**Date:** 2026-12-16  
**Scope:** Shared backend infrastructure, Prisma transaction helpers, request/authentication context types, error narrowing utilities, and common utilities (`api/src/common/`, `api/src/prisma/`, `api/src/auth/` guards).

---

## 1. Initial Typing Architecture

Before Phase 12.1, the backend (`api/`) compiled cleanly under `tsc --noEmit` (`noImplicitAny: true`, `strictNullChecks: true`), but `@typescript-eslint/recommendedTypeChecked` reported **7,469 errors** and **757 warnings** across 369 TypeScript files (4,878 production errors / 523 production warnings; 2,591 test errors / 234 test warnings).

Key architectural characteristics observed in the baseline:
- **Existing partial types:** `AuthenticatedUser` and `DbAuthUserSnapshot` existed in `api/src/auth/supabase-guard-cache.util.ts`, `GuardHttpRequest` existed in `api/src/auth/supabase-guard-token.helper.ts`, and `UserAuthContext` existed in `api/src/auth/authorization/authorization-types.ts`.
- **Missing shared request boundary:** No shared Fastify request interface existed in `api/src/common/`, causing guards (`TenantGuard`, `SuperAdminGuard`, `RolesGuard`, `PermissionsGuard`, `AalGuard`, `AuthorizationGuard`, `PlanFeatureGuard`, `PlanLimitGuard`) and controllers to call `context.switchToHttp().getRequest()` untyped (returning `any`) or accept `req: any`.
- **Transaction helpers:** `PrismaService.withTenantContext` and `withCurrentTenantContext` already used `Prisma.TransactionClient`, but `PrismaService.createSealedAuditLog`, `AuditLoggerService.log`, `account-deletion.helper.ts`, and `getCachedTenantCurrency` used `any`.

---

## 2. Shared Root Causes

1. **Untyped HTTP request boundaries (`90` `req: any` / `request: any` occurrences in prod + untyped `getRequest()` calls):** Propagated `any` into every guard, middleware, and controller method.
2. **Untyped `RequestTenantContext.userRole?: any`:** Propagated `any` through `TenantContextService.getUserRole()` and guard role checks.
3. **Untyped transaction parameters (`tx: any`, `customTx?: any`, `prisma: any`):** Disabled Prisma's generated delegate types inside `createSealedAuditLog`, `AuditLoggerService.log`, `account-deletion.helper.ts`, and `tenant-cache.util.ts`.
4. **Untyped error catches (`catch (err: any)` — 28 occurrences in prod):** Triggered `@typescript-eslint/no-unsafe-member-access` across error logging and recovery paths.
5. **Untyped JSON/cache/utility containers (`Record<string, any>`, `Map<string, LocalCacheEntry<any>>`, `FastifyRequest | any`):** Triggered `no-unsafe-assignment`, `no-unsafe-return`, and `no-unsafe-member-access` in shared utilities.

---

## 3. Implemented Type Definitions

All shared type definitions were added under `api/src/common/types/` without introducing a competing type system (reusing `AuthenticatedUser`, `DbAuthUserSnapshot`, `DataScope`, and `Prisma.TransactionClient`):

- [prisma.types.ts](file:///d:/Projects/project/clixprocrm/api/src/common/types/prisma.types.ts):
  - `PrismaTransactionClient = Prisma.TransactionClient`
  - `PrismaClientOrTx = PrismaClient | Prisma.TransactionClient`
- [request.types.ts](file:///d:/Projects/project/clixprocrm/api/src/common/types/request.types.ts):
  - `UserRolePermissionContext`, `UserRoleContext`
  - `PublicRequest = FastifyRequest`
  - `RequestWithContext extends FastifyRequest` (optional `user`, `tenantId`, `sessionId`, `isSuperAdmin`, `isOrgOwner`, `isOrgAdmin`, `branchId`, `userRole`, `_verifiedDbUser`, `_tenantGuardUserRecord`)
  - `AuthenticatedRequest`, `TenantRequest`, `SuperAdminRequest`
  - Runtime assertion/extraction helpers: `assertAuthenticatedRequest`, `assertTenantRequest`, `getRequestIp`, `getRequestUserAgent`
- [error.types.ts](file:///d:/Projects/project/clixprocrm/api/src/common/types/error.types.ts):
  - `getErrorMessage`, `getErrorStack`, `getErrorCode`, `getErrorStatus`, `isPrismaKnownRequestError`
- [shared-types.spec.ts](file:///d:/Projects/project/clixprocrm/api/src/common/types/shared-types.spec.ts):
  - 9 unit tests covering runtime error narrowing, auth/tenant request assertions, and IP/UA extraction.

---

## 4. Transaction Typing Strategy

- **`PrismaService` (`api/src/prisma/prisma.service.ts`):**
  - Extended `PrismaClient<Prisma.PrismaClientOptions, 'query' | 'error' | 'warn' | 'info'>` and typed `this.$on('query', (e: Prisma.QueryEvent) => ...)`, eliminating the `@ts-ignore` suppression and `e: any`.
  - Typed `createSealedAuditLog` `customTx?: Prisma.TransactionClient`, `executeWithChainLock(tx: Prisma.TransactionClient)`, `details?: Record<string, unknown> | null`, and `unknown` catch variables.
  - Preserved `null` in `tx.auditLog.create({ data: { details: (sanitizedDetails ?? null) as Prisma.InputJsonValue } })` so both PostgreSQL and in-memory audit chain verification tests receive identical runtime values.
- **`AuditLoggerService` (`api/src/common/audit/audit-logger.service.ts`):**
  - Typed `customTx?: Prisma.TransactionClient`, `tx: Prisma.TransactionClient`, `Promise<AuditLog>`, and `unknown` catch variables.
- **`account-deletion.helper.ts` & `auth.service.ts`:**
  - Typed `tx: Prisma.TransactionClient` in `executeAdminWorkspaceDeletionTransaction` and `executeMemberAccountDeletionTransaction`, and removed redundant `: any` on `withTenantContext` callbacks in `auth.service.ts`.
- **`tenant-cache.util.ts`:**
  - Typed `getCachedTenantCurrency(prisma: PrismaClientOrTx, tenantId: string)`.

---

## 5. Request and Context Typing Strategy

- **AsyncLocalStorage Context (`api/src/common/context/`):**
  - Replaced `userRole?: any` with `UserRoleContext | null` in `RequestTenantContext` and `TenantContextService.getUserRole()`.
  - Typed `TenantContextMiddleware.use(_req: FastifyRequest, _res: FastifyReply, next: () => void)`.
- **Security Guards (`api/src/auth/*.guard.ts`, `api/src/common/plans/plan-feature.guard.ts`):**
  - Typed `context.switchToHttp().getRequest<RequestWithContext>()` across `TenantGuard`, `SuperAdminGuard`, `RolesGuard`, `PermissionsGuard`, `AalGuard`, `AuthorizationGuard`, `PlanFeatureGuard`, and `PlanLimitGuard`.
  - Added explicit `TenantGuardUserRecord` and `TenantGuardMembership` interfaces in `TenantGuard` matching the Prisma `select` projection.
  - Replaced `any` in `PlanLimitGuard` with `Parameters<typeof RequirePlanLimit>[0]`.

---

## 6. Error Narrowing & Common Utility Conventions

- **`GlobalExceptionFilter` (`api/src/common/filters/global-exception.filter.ts`):** Narrowed `exception.getResponse()` object to `{ message?: unknown; error?: unknown }` instead of `as any`; removed unused `isProd`.
- **`LoggingInterceptor` (`api/src/common/interceptors/logging.interceptor.ts`):** Replaced `Observable<any>` with `Observable<unknown>`.
- **`StorageService` (`api/src/common/services/storage.service.ts`) & `ssrf.util.ts`:** Replaced `catch (err: any)` with `catch (err: unknown)` + `getErrorMessage(err)`.
- **`cache.util.ts`, `rate-limit.util.ts`, `xss-sanitizer.util.ts`, `audit-sanitizer.util.ts`:** Replaced `any` maps/parameters/returns with `unknown`, `Pick<FastifyRequest, ...>`, and `Prisma.InputJsonObject`.

---

## 7. Remaining Module-Specific Typing Problems (Deferred to Phase 12.2+)

The following areas remain untouched in Phase 12.1 by design and account for the majority of remaining diagnostics:
- **Controllers using `@Req() req: any`:** `auth.controller.ts` (166 err), `support.controller.ts` (111 err), `leads.controller.ts` (82 err), `tasks.controller.ts` (76 err), `mfa.controller.ts` (50 err), `privacy.controller.ts` (28 err), `sessions.controller.ts` (22 err).
- **Business modules:** `src/super-admin` (979 err), `src/activities` (747 err), `src/ai` (517 err), `src/email` (354 err), `src/finance` (349 err), `src/support` (284 err), `src/leads` (223 err), `src/workspace` (207 err), `src/admin` (178 err).
- **Remaining `src/common` & `src/auth` services:** `audit-archive.service.ts` (89 err), `audit-integrity-monitor.service.ts` (75 err), `razorpay.adapter.ts` (68 err), `subscription-plan-mapper.util.ts` (56 err), `billing-webhook.service.ts` (40 err), `authorization.service.ts` (74 err), `auth-profile-cache.util.ts` (53 err).
- **Test suites (2,541 errors):** Mock Prisma/request factories in `.spec.ts` files (`rls-phase3.spec.ts`, `force-rls-verification.spec.ts`, `rls-phase4.spec.ts`, `inbound-email.service.spec.ts`, `sessions.spec.ts`, etc.).

---

## 8. Before and After ESLint Metrics

| Metric | Baseline (Before) | After Phase 12.1 | Delta |
| --- | ---: | ---: | ---: |
| Files Scanned | 369 | 373 | +4 |
| Total ESLint Errors | 7,469 | 6,938 | **-531 (-7.1%)** |
| Total ESLint Warnings | 757 | 773 | +16 |
| Production Errors | 4,878 | 4,397 | **-481 (-9.9%)** |
| Test-File Errors | 2,591 | 2,541 | **-50** |
| Explicit `any` Usages | 1,309 | 1,268 | **-41** |
| `as any` Assertions | 320 | 319 | -1 |
| `as unknown as` Assertions | 39 | 40 | +1 |
| `eslint-disable` Comments | 0 | 0 | 0 |
| `@ts-ignore` / `@ts-expect-error` | 6 | 5 | **-1** |

All modified shared infrastructure files (`prisma.service.ts`, `tenant-cache.util.ts`, `audit-sanitizer.util.ts`, `cache.util.ts`, `rate-limit.util.ts`, `xss-sanitizer.util.ts`, `ssrf.util.ts`, `storage.service.ts`, `global-exception.filter.ts`, `logging.interceptor.ts`, `tenant-context.*`, `roles.guard.ts`, `permissions.guard.ts`, `aal.guard.ts`, `super-admin.guard.ts`, `authorization.guard.ts`, `plan-feature.guard.ts`, `tenant.guard.ts`, and `src/common/types/*`) now report **0 ESLint errors**.

---

## 9. Regression Validation Results

- **Prisma Schema Validation (`npx prisma validate`):** Passed (exit 0).
- **Backend TypeScript (`cd api && npx tsc --noEmit`):** Passed (exit 0).
- **Backend Production Build (`cd api && npm run build`):** Passed (exit 0).
- **Frontend TypeScript (`cd web && npx tsc --noEmit`):** Passed (exit 0).
- **MCP TypeScript & Build (`cd mcp-server && npm run build`):** Passed (exit 0).
- **Backend Jest Suites (`cd api && npm test`):** **94/94 suites passed, 725/725 tests passed** (716 baseline + 9 new tests in `shared-types.spec.ts`; 0 failed, 0 skipped).
- **MCP Tests (`cd mcp-server && npm test`):** **4/4 suites passed, 56/56 tests passed** (0 failed, 0 skipped).
- **Isolated Playwright Regression (`cd web && PLAYWRIGHT_ISOLATED=1 playwright test ...`):** **36/36 tests passed** in combined execution including isolated Next.js production build (0 failed, 0 skipped).
- **Git Diff Check (`git diff --check`):** Passed (exit 0).
