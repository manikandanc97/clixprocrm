# ClixPro CRM — Super Admin Own-Company CRM Architecture & Tenant Isolation

## 1. Previous Incorrect Switching Architecture & Root Causes

In the previous implementation:
1. **Frontend (`TenantSwitchDialog.tsx`)**: Clicking "Switch to Tenant CRM" opened a modal that called `fetchPlatformOrganizations({ limit: 100 })` and displayed all active and suspended customer organizations (e.g., Cosuniq, Construction, think). Selecting any organization stored its ID in `sessionStorage` (`clixpro_active_tenant`) and navigated to `/dashboard`.
2. **API Client (`web/shared/lib/api/client.ts`)**: Attached `X-Tenant-Id` from `sessionStorage` to all non-`/super-admin` requests, and `TENANT_CONTEXT_CHANGED_EVENT` did not abort/invalidate in-flight requests from the previous application mode.
3. **Backend (`api/src/auth/tenant.guard.ts`)**: When `userRecord.isSuperAdmin === true`, `TenantGuard` bypassed `userRecord.memberships` completely, accepted any active `X-Tenant-Id` via `tx.tenant.findFirst({ where: { id: requestedTenantId } })`, and set `request.isSuperAdmin = true`, `request.isOrgOwner = true`, and `tenantContext.setContext({ isSuperAdmin: true, ... })`.
4. **RLS & Authorization Propagation**: Because `TenantContextService` had `isSuperAdmin: true`, `PrismaService.withCurrentTenantContext()` executed `set_config('app.is_super_admin', 'true', true)` (unrestricted PostgreSQL RLS bypass) on ordinary tenant CRM queries, and `AuthorizationService.can()`, `RolesGuard`, `PermissionsGuard`, and `PlanFeatureGuard` bypassed tenant-scoped authorization.
5. **Profile Endpoint (`api/src/auth/auth.service.ts`)**: `getMe()` returned `buildSuperAdminProfile()` with `tenantId: null` without resolving or exposing the Super Admin's authoritative own-company workspace.

## 2. Correct Platform vs. Tenant Authorization Model

ClixPro maintains two strictly separated authorization contexts under the same authenticated Google/Supabase session:

### A. Super Admin Platform Mode (`/super-admin/*`, `SuperAdminGuard`)
- Verified `User.isSuperAdmin === true` and `User.status === 'ACTIVE'`.
- Strict AAL2 enforcement (`user.aal === 'aal2'`).
- Sets `isSuperAdmin: true` in `TenantContextService` for authorized platform administration endpoints (`platform-*.controller.ts`).
- Does **not** grant access to customer CRM business records through tenant CRM endpoints.

### B. Own-Company CRM Mode (`/dashboard/*`, `TenantGuard`)
- Verified authenticated identity (`SupabaseAuthGuard`) + strict AAL2 enforcement for Super Admin (`user.aal === 'aal2'`).
- Resolves the Super Admin's **single authorized own-company workspace** strictly from the database `TenantUser` table (`userId = authenticatedUser.id`, `status = 'ACTIVE'`).
- Rejects any `X-Tenant-Id` header that does not match `ownCompanyMembership.tenantId` (`403 Forbidden`).
- Rejects access if no active `TenantUser` membership exists (`403 Forbidden`, `code: 'OWN_COMPANY_NOT_CONFIGURED'`) or if the own-company `Tenant` is `SUSPENDED` (`403 Forbidden`, `code: 'OWN_COMPANY_SUSPENDED'`). Never falls back to another active organization.
- **No Platform Bypass in Tenant Mode**: `TenantGuard` sets `request.isSuperAdmin = false` and `tenantContext.setContext({ isSuperAdmin: false, tenantId: ownCompanyMembership.tenantId, ... })`.

## 3. Own-Company Workspace Resolution Strategy

- Ownership is resolved exclusively via the authoritative `User -> TenantUser -> Tenant` database relationship (`TenantUser.userId = authenticatedUser.id`, `status = 'ACTIVE'`), which is already constrained at the PostgreSQL level by `unique_active_tenant_user_per_user`.
- Never inferred from organization name, slug, email domain, plan, creation order, first active tenant, `X-Tenant-Id`, hardcoded UUID, or `sessionStorage`.
- `AuthService.getMe()` exposes `user.ownCompanyWorkspace` (populated from `TenantUser`) so the frontend can navigate directly without querying `/super-admin/organizations`.

## 4. Frontend Switching Lifecycle & Cache Isolation

- **Direct Switch (`switchToOwnCompanyCrm`)**:
  1. Checks `user.ownCompanyWorkspace`:
     - Missing -> shows "Own-Company CRM Setup Required" dialog/screen.
     - `SUSPENDED` -> shows "Own-Company Workspace Access Denied" dialog/screen.
     - `ACTIVE` -> cancels active React Query queries (`queryClient.cancelQueries()`), updates `setActiveTenantContext`, clears React Query cache (`queryClient.clear()`), resets `useCRMStore`, and navigates directly to `/dashboard`.
- **Return to Super Admin (`returnToSuperAdmin`)**:
  - Cancels active queries, clears `sessionStorage` context (`clearActiveTenantContext()`), clears React Query cache, resets `useCRMStore`, and navigates to `/super-admin`.
- **In-Flight Request & Stale Response Isolation (`web/shared/lib/api/client.ts`)**:
  - `registerTenantContextListener` triggers `invalidateTenantInFlightRequests()` whenever the tenant/application context changes, incrementing `authSessionEpoch`, clearing `inFlightGetRequests`, and aborting active `AbortController`s.
  - Both `client.get` and the Axios response interceptor reject any response whose `_requestEpoch !== authSessionEpoch`, preventing stale responses from repopulating current-context caches.
- **Direct URL Navigation & Refresh**:
  - `ProtectedRoute` validates `user.ownCompanyWorkspace` from `/auth/me` on `/dashboard/*` and automatically syncs `sessionStorage` to the authoritative `ownCompanyWorkspace.tenantId` while rendering `<AuthLoadingScreen />` until synced.

## 5. RLS and DataScope Handling

- Because `TenantGuard` sets `isSuperAdmin: false` in `TenantContextService`, `PrismaService.withCurrentTenantContext()` executes:
  - `set_config('app.current_tenant_id', ownCompanyMembership.tenantId, true)`
  - `set_config('app.is_super_admin', 'false', true)`
  - `set_config('app.current_user_id', user.id, true)`
- `AuthorizationService.can()`, `AuthorizationGuard`, `RolesGuard`, `PermissionsGuard`, `PlanFeatureGuard`, `SearchController`, `InvoicesController`, `PaymentsController`, `QuotationsController`, `EmailAccountsController`, and `AiController` all evaluate strictly against the own-company `tenantId`, `isOrgOwner`, `userRole`, and `DataScope`.

## 6. Proposed Database Provisioning Changes (Awaiting User Approval)

No production database records, schemas, or memberships were modified in this task. Because prior reports indicate the original `clixpro` tenant was suspended and the Super Admin's regular `TenantUser` membership was deactivated, one of the following approved SQL/Prisma actions is required in the target database before the Super Admin (`manibct1817@gmail.com`) can enter their own-company CRM:

- **Option A (Recommended if `clixpro` is the historical own-company workspace)**:
  Reactivate the verified `clixpro` `Tenant` (`status = 'ACTIVE'`) and restore/activate the Super Admin's single `ACTIVE` `TenantUser` membership (`isOrgOwner = true`, `ADMIN` role) on that tenant.
- **Option B (If an existing dedicated workspace such as `ClixPro Platform Workspace` is the intended own-company CRM)**:
  Verify the target `Tenant.id` and attach/activate the Super Admin's single `ACTIVE` `TenantUser` membership (`isOrgOwner = true`, `ADMIN` role) on that tenant.
- **Option C (If no suitable own-company tenant exists)**:
  Provision one dedicated `Tenant` + `ADMIN` `Role` + `TenantUser` membership (`isOrgOwner = true`, `status = 'ACTIVE'`) idempotently for `manibct1817@gmail.com`.

## 7. Remaining Live Verification Requirements

- Actual PostgreSQL RLS policy enforcement (`app.is_super_admin = 'false'` and `app.current_tenant_id`) against a live isolated PostgreSQL/Supabase instance remains deferred until an approved database environment is available and the Super Admin's own-company `TenantUser` membership is restored/provisioned.
- End-to-end Google OAuth + AAL2 MFA login in a live browser against the target environment after provisioning.
