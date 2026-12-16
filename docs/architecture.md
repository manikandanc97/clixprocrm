# ClixPro CRM — System Architecture & Conventions

This document describes the **implemented** architecture of ClixPro CRM across `api/` (NestJS + Fastify + Prisma + PostgreSQL), `web/` (Next.js App Router + React + Tailwind + shadcn/ui), and `mcp-server/`.

---

## 1. Backend Module Responsibilities (`api/src/`)

- **`auth/`**: Authentication, JWT/JWKS verification, session lifecycle, MFA/AAL2 enforcement, single-company membership, and invitation acceptance.
  - `SupabaseAuthGuard` (`supabase.guard.ts`) orchestrates token extraction, cache lookup (`supabase-guard-cache.util.ts`), cryptographic/Supabase token verification + Google-only enforcement (`supabase-guard-token.helper.ts`), and authoritative DB session/security validation (`supabase-guard-session.helper.ts`).
  - `AuthService` (`auth.service.ts`) delegates workspace registration (`auth-registration.helper.ts`), invitation preview/acceptance (`auth-invitation.helper.ts`), and password-change/reset session revocation (`auth-security-events.helper.ts`) to focused helpers.
  - `AuthorizationService` (`auth/authorization/authorization.service.ts`) enforces RBAC permissions, `DataScope` (`ORGANIZATION`, `TEAM`, `BRANCH`, `OWN`), team/hierarchy scoping, and `RecordShare`.
- **`admin/`**: Tenant employee management, invitations, roles, and departments.
  - `EmployeesService` (`admin/services/employees.service.ts`) handles employee queries, role/status updates, and membership release, delegating invitation creation, listing, revocation, and resending to `employees-invitation.helper.ts`.
- **`finance/`**: Invoices, payments, quotations, products, and tenant invoice settings.
  - `InvoicesService` (`finance/services/invoices.service.ts`) delegates monetary math (`invoice-calculation.util.ts`), DTO mapping & overdue predicates (`invoice-stats.util.ts`), list filter/stats queries (`invoice-query.helper.ts`), and cross-tenant relation checks + atomic invoice numbering (`invoice-relations.helper.ts`) to cohesive helpers.
  - `PaymentsService` (`finance/services/payments.service.ts`) handles transactional payment recording, invoice row locking, tenant-scoped advisory locks, and post-commit receipt dispatch.
- **`super-admin/`**: Platform-level administration, billing, plans, modules, support inbox, and security operations.
  - `PlatformBillingService` (`super-admin/services/platform-billing.service.ts`) delegates `getOverview()` and `syncMissingTenantSubscriptions()` to `platform-billing-overview.helper.ts`.
  - **Deferred architectural tradeoff**: `PlatformBillingService.getOverview()` still executes `syncMissingTenantSubscriptions()` synchronously on read (up to 100 tenants) and aggregates platform-wide billing metrics; moving this backfill to a background job or paginated read model requires a separate product/API decision.
- **Core CRM & Async Modules**: `leads/`, `customers/`, `companies/`, `deals/`, `activities/`, `insights/`, `email/`, `support/`, `workspace/`, `queue/`, `ai/`, `notifications/`.

---

## 2. Frontend Feature Boundaries (`web/`)

- **`app/`**: Next.js App Router pages, route groups (`(dashboard)`, `(super-admin)`, `(auth)`), and API proxies.
- **`features/`**: Domain-specific UI, hooks, and components (e.g., `auth/`, `help-center/`, `tasks/`, `leads/`, `invoices/`, `quotations/`, `companies/`, `ai/`).
- **`shared/`**: Cross-feature primitives:
  - `shared/components/sidebar/`: `BaseSidebar.tsx` orchestrates layout/state using `sidebar.types.ts` and `SidebarNavItems.tsx`.
  - `shared/lib/api/client.ts`: Axios client with single-flight token retrieval, `GET` deduplication, and `authSessionEpoch` isolation (preserving in-flight requests across same-user `TOKEN_REFRESHED` events while invalidating on `SIGNED_OUT` or identity changes).
  - `shared/ui/`: Orbit design system primitives built on Radix UI and Tailwind CSS.

---

## 3. Authentication & Tenant Authorization Flow

1. **Authentication (`SupabaseAuthGuard`)**: Extracts Bearer/SSR cookie token -> checks Redis MGET (or bounded local LRU in non-production) -> verifies JWT via `getClaims`/`getUser` or offline JWKS verification during Supabase outages -> enforces Google-only OAuth -> verifies authoritative DB user/tenant/platform state and `UserSession` timeouts -> attaches `request.user` and `request.sessionId`.
2. **Tenant Context (`TenantGuard` & `PrismaService`)**: Resolves authoritative active membership from `X-Tenant-Id` (or single active membership), rejects suspended/locked tenants, requires explicit tenant selection for Super Admins entering CRM routes, and sets transaction-local `app.current_tenant_id`, `app.current_user_id`, and `app.is_super_admin` via `set_config(..., true)` inside `prisma.withTenantContext(...)`.
3. **Authorization (`AuthorizationGuard` & `AuthorizationService`)**: Enforces module permissions, `DataScope` query predicates (`buildScopeWhereClause`), and record-level `authorize` checks.

---

## 4. Financial Transaction Boundaries

- All invoice/payment mutations execute inside a single `prisma.withTenantContext({ tenantId }, async (tx) => ...)` transaction.
- Extracted helpers (`assertRelatedRecordsBelongToTenant`, `allocateInvoiceNumber`) **must** accept `tx: Prisma.TransactionClient` explicitly and **never** open nested independent transactions.
- Monetary arithmetic uses `Prisma.Decimal` and PostgreSQL `NUMERIC` aggregations.
- Sealed financial `AuditLog` writes execute inside the active financial transaction; external side effects (receipt emails) run only after transaction commit.

---

## 5. Conventions & Dependency Direction

- **Dependency Direction**:
  - Backend: `Controllers -> Services -> Helpers/Utils -> PrismaService`. Helpers never import controllers.
  - Frontend: `app/ pages -> features/ components & hooks -> shared/ components, hooks, & api clients`.
- **Server vs. Client Components**: Keep `app/` layouts and public routes free of unnecessary client-only providers (`SettingsProvider` remains scoped to authenticated dashboard routes); preserve `dynamic()` imports for heavy modals/charts.
- **Shared Utilities**: Extract helpers only when behavior is semantically identical, ownership is clear, and security/business context is preserved. Avoid broad barrel files and circular imports.
- **Testing Expectations**:
  - Backend: Jest unit and security/characterization specs (`api/src/**/*.spec.ts`).
  - Frontend: `tsc --noEmit`, isolated Playwright regression specs (`web/tests/auth/google-oauth-*.spec.ts`, `web/tests/import/bulk-import-utils.spec.ts`, `web/tests/regression/phase-*.spec.ts`), and authenticated E2E tests when an isolated auth environment is available.
  - MCP Server: `tsx --test src/**/*.spec.ts`.
