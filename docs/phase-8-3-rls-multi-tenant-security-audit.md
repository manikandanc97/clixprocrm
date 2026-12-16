# Phase 8.3 — RLS and Multi-Tenant Data Security Audit

Date: 2026-12-16

Scope: source code, Prisma schema, migration history, and isolated mocked tests only. No database migration was created or executed. No live Supabase, Storage, PostgreSQL, or Redis connection was made.

## Finding classification

- **Confirmed defect:** demonstrated directly from a reachable source path and fixed in this phase.
- **Potential risk:** source defense-in-depth is incomplete, but exploitability depends on deployment roles, queue trust, storage policy, or another unverified condition.
- **Unverified assumption:** cannot be established without inspecting the deployed PostgreSQL/Supabase/Redis configuration.

## A. Existing security architecture

- `SupabaseAuthGuard` validates tokens, checks authoritative user/session state, handles distributed revocation/version caches, and rechecks suspension, lock, password-reset, and platform lockdown state. Production fails closed when its database verifier is unavailable.
- `TenantGuard` treats `X-Tenant-Id` as a request only, validates it against active authoritative memberships, rejects malformed headers, rejects suspended tenants, and requires explicit tenant selection for a platform Super Admin entering CRM routes.
- `TenantContextService` uses AsyncLocalStorage for verified request context. `PrismaService.withCurrentTenantContext` fails closed when neither a tenant nor verified Super Admin context exists.
- `PrismaService.withTenantContext` sets `app.current_tenant_id`, `app.current_user_id`, and `app.is_super_admin` with transaction-local `set_config(..., true)`, preventing pooled-connection context persistence.
- `AuthorizationGuard` and `AuthorizationService` enforce registered permissions, DataScope, team membership, reporting hierarchy, branch scope, and unexpired `RecordShare` permissions. Cross-tenant record contexts are always denied.
- `SuperAdminGuard` verifies the authoritative database flag/status and AAL2. Platform controllers use `SupabaseAuthGuard` plus `SuperAdminGuard`; sensitive security controllers also use `AalGuard`.
- Permission, team, hierarchy, membership, token, and session caches are scoped by tenant/user/session and guarded by user/tenant version counters. Production does not silently use the local fallback when distributed caching is required.
- Session operations independently filter by the authenticated `userId`; revocation invalidates both local and distributed authentication state.

## B. Complete model and migration-history RLS matrix

Legend:

- `EF/ALL`: RLS ENABLE + FORCE; one `FOR ALL` policy supplies SELECT/INSERT/UPDATE/DELETE `USING` and `WITH CHECK` coverage.
- `E/ALL`: RLS ENABLE but no FORCE in migration history.
- `None`: no RLS definition found in migration history; this is not by itself proof of exploitable access.

Source totals: **60 Prisma models; 29 ENABLE; 25 FORCE; 4 ENABLE without FORCE**. The four are `SupportTicket`, `SupportTicketMessage`, `SupportTicketAttachment`, and `UserSession`.

| Model | Ownership | Migration-history RLS | Application boundary / assessment |
|---|---|---:|---|
| Tenant | Platform organization registry | None | Platform-admin management; TenantGuard selects an authorized tenant. Potential DB defense-in-depth gap. |
| User | Global identity/security | None | Auth/SuperAdmin guards and user-ID filters. Global table is intentionally not tenant-owned. |
| TenantUser | Tenant membership/security | EF/ALL | Tenant policy plus self-membership SELECT bootstrap; writes require tenant/Super Admin. |
| Customer | Tenant-owned | EF/ALL | Tenant context plus AuthorizationService/DataScope. |
| Lead | Tenant-owned | EF/ALL | Tenant context plus AuthorizationService/DataScope/import scoping. |
| Task | Tenant-owned | EF/ALL | Tenant context plus assignee/creator/DataScope. |
| Quotation | Tenant-owned | EF/ALL | Tenant context, permission/DataScope, parent validation, private document authorization. |
| AuditLog | Tenant/platform mixed | None | Services filter tenant or user; platform logs use null tenant. Potential DB gap requiring nullable-tenant design. |
| AuditArchiveOutbox | AuditLog-owned | None | Internal archive worker only. Potential parent-policy gap. |
| SecurityAlert | Platform security | None | Super Admin security endpoints. Platform-owned by design. |
| SecurityIncident | Tenant/platform security mixed | None | Super Admin security operations. Potential organization-policy gap if tenant-facing access is introduced. |
| PlatformSecurityState | Platform singleton | None | Super Admin/security guard paths. Platform-owned. |
| Invitation | Tenant-owned | EF/ALL | Tenant policy and membership/role services. |
| Role | Tenant-owned | EF/ALL | Tenant policy; assigned-role SELECT bootstrap; guarded role administration. |
| Department | Tenant-owned | EF/ALL | Tenant policy and guarded administration. |
| RolePermission | Role-owned | EF/ALL | Parent Role policy; assigned permission SELECT bootstrap. |
| Product | Tenant-owned | EF/ALL | Tenant context. Invoice product links now independently validate tenant ownership. |
| Invoice | Tenant-owned | EF/ALL | Tenant context plus permission/DataScope for list/detail/PDF/send/write/delete. |
| InvoiceItem | Invoice-owned | None | Only nested/transactional invoice paths found; parent ownership now validated before writes. Potential parent-policy gap. |
| Payment | Tenant-owned, Invoice-related | None | Parameterized tenant locks, tenant filters, and invoice permission/DataScope. Potential RLS gap. |
| TenantInvoiceSettings | Tenant-owned singleton | None | TenantGuard/controller roles and tenant-context reads/writes. Potential RLS gap. |
| Meeting | Tenant-owned | EF/ALL | Tenant policy plus application scoping. |
| Notification | Tenant/user-owned | EF/ALL | Tenant policy and recipient filters. |
| RevenueTarget | Tenant-owned | EF/ALL | Tenant context and admin role on mutations. |
| Note | Tenant-owned | EF/ALL | Tenant policy and parent/user application checks. |
| TimelineEvent | Tenant-owned | EF/ALL | Tenant policy; writes derive tenant from authoritative operations. |
| Attachment | Tenant-owned | EF/ALL | Tenant policy; application parent checks. Public legacy bucket remains a storage risk. |
| TenantAiConfig | Tenant-owned singleton | EF/ALL | Tenant policy and entitlement/config services. |
| AiConversation | Tenant/user-owned | EF/ALL | Tenant policy plus user-scoped application paths. |
| AiMessage | AiConversation-owned | EF/ALL | Parent `AiConversation.tenantId` EXISTS policy. |
| Document | Tenant-owned | EF/ALL | Tenant policy and AI/document services. |
| DocumentChunk | Document-owned | EF/ALL | Parent `Document.tenantId` EXISTS policy. |
| Company | Tenant-owned | EF/ALL | Tenant policy plus AuthorizationService/DataScope. |
| Deal | Tenant-owned | EF/ALL | Tenant policy plus AuthorizationService/DataScope. |
| InvoiceCounter | Tenant-owned singleton | EF/ALL | Tenant policy; transactional number allocation. |
| PlatformModule | Platform/shared reference | None | Read endpoint is authenticated; mutation endpoints Super Admin guarded. |
| MfaRecoveryCode | User security-owned | None | MFA service user filters; sensitive authentication infrastructure. Potential user-policy gap. |
| UserSession | User-owned | E/ALL | `userId = current_app_user()` or Super Admin. Missing FORCE is a defense-in-depth gap. |
| Team | Tenant-owned | None | AuthorizationService tenant filters; no general CRUD path found. Potential RLS gap. |
| TeamMember | Tenant-owned | None | AuthorizationService filters both tenant and user; no general CRUD path found. Potential RLS and relationship gap. |
| RecordShare | Tenant-owned authorization data | None | Reads include tenant, resource type/id, recipient/team, expiry, and permission. No general create endpoint found. Potential RLS/target-integrity gap. |
| Plan | Shared platform reference | None | Platform plan administration / entitlement reads. No tenant policy intended. |
| AiModel | Shared platform reference | None | Platform AI administration / entitlement reads. No tenant policy intended. |
| PlanAiEntitlement | Shared platform reference | None | Parent plan/model configuration. No tenant policy intended. |
| AiUsageLog | Tenant/user-owned | None | AI services are expected to supply tenant/user. Potential RLS gap. |
| PlatformConfig | Platform singleton | None | Super Admin settings and auth guard reads. Platform-owned. |
| PlatformSubscription | Platform billing, tenant-related | None | Super Admin or verified webhook paths; tenant entitlement reads filter tenant. Potential DB gap. |
| PlatformInvoice | Platform billing, tenant-related | None | Super Admin or tenant-filtered entitlement reads. Potential DB gap. |
| PlatformInvoiceItem | PlatformInvoice-owned | None | Nested platform billing writes. Potential parent-policy gap. |
| PlatformPayment | Platform billing, tenant-related | None | Super Admin/verified webhook paths. Potential DB gap. |
| PlatformRefund | Platform billing, tenant-related | None | Super Admin only. Potential DB gap. |
| PlatformBillingConfig | Platform singleton/secrets | None | Super Admin only. Platform-owned; database grants are critical. |
| PlatformWebhookEvent | Platform billing infrastructure | None | Signature-verified producer and internal worker; global idempotency record. Platform-owned. |
| SupportTicket | Tenant/user-owned | E/ALL | Tenant context; regular users restricted to creator; platform support uses Super Admin. Missing FORCE. |
| SupportTicketMessage | SupportTicket-owned | E/ALL | Parent-ticket EXISTS policy; internal notes hidden from regular users. Missing FORCE. |
| SupportTicketAttachment | SupportTicket-owned | E/ALL | Parent-ticket EXISTS policy. Missing FORCE; legacy public URL risk. |
| EmailAccount | Tenant/user-owned | None | Tenant and owner/shared-mailbox checks; cross-tenant user assignment fixed. Potential RLS gap. |
| EmailThread | Tenant/EmailAccount-owned | None | Inbound worker matches both tenant and account. Potential RLS/parent-policy gap. |
| EmailMessage | Tenant/EmailThread-owned | None | Inbound worker matches tenant/account/thread. Potential RLS/parent-policy gap. |
| EmailAttachment | Tenant/EmailMessage-owned | None | Private tenant-prefixed storage and parent message writes. Potential RLS/parent-policy gap. |

All existing RLS policies are permissive `FOR ALL` policies. Therefore their source-level operation coverage is SELECT via `USING`, INSERT via `WITH CHECK`, UPDATE via both, and DELETE via `USING`. Real deployed policy/grant state remains unverified.

## C–F. Confirmed defects and source fixes

1. **Cross-tenant invoice relationships — fixed.** Invoice create/update trusted customer, company, deal, quotation, and product foreign IDs. PostgreSQL foreign keys do not require the related row's `tenantId` to match. Transaction-local tenant queries now validate every supplied relationship before mutation and return a non-enumerating not-found/access-denied error.
2. **Cross-tenant email-account assignment — fixed.** A tenant admin could assign a personal mailbox to an arbitrary global user ID. Creation now requires an active `TenantUser` and active non-deleted `User` in the authoritative tenant.
3. **Financial permission/DataScope bypass — fixed.** Invoice/payment endpoints previously used tenant filtering plus coarse roles only. Existing `crm:invoices:*` permissions and DataScope now cover invoice list, scoped totals, detail, PDF, send, update, status, delete, payment list, payment creation, and payment deletion. Payment scope derives from its parent invoice.
4. **Global search DataScope bypass and invalid field — fixed.** The employee shortcut used `ownerId` on Lead/Customer (not schema fields) and ignored custom-role scopes. Search now obtains permission-sensitive scope clauses for Lead, Customer, Company, Deal, and Task independently.

Parent-child verification confirmed in the reviewed paths:

- InvoiceItem writes occur under the validated tenant-owned Invoice transaction; product links are validated.
- Payment locks and reads require both invoice/payment ID and tenant; permission checks use the authoritative invoice record.
- Inbound email jobs first resolve `EmailAccount` by `id + tenantId`, then match/create thread/message/attachment records with tenant and account constraints.
- Support message/attachment operations first resolve the tenant/user-authorized ticket in the same transaction.
- RecordShare evaluation always includes tenant, target resource identifier/type, recipient user/team, expiry, and action-compatible permission.

## G. Financial verification

- Invoice row locks and payment advisory locks are parameterized Prisma tagged templates and tenant-scoped.
- Payment sequence history filters both `Payment` and sealed `AuditLog` by authoritative tenant.
- Payment delete looks up payment by tenant, locks its tenant-owned invoice, recalculates only tenant payments, and updates the same invoice.
- Sealed payment audit writes receive the active financial transaction client.
- External receipt email begins only after commit; the email service resolves payment/invoice within tenant scope.
- Existing Decimal arithmetic, status rules, numbering, and retry behavior were preserved.
- Payment idempotency remains an explicitly deferred schema concern.

## H–J. RBAC, platform administration, and asynchronous work

- Permission resolution fails closed; organization owners/verified Super Admins retain established bypass behavior. RecordShare cannot elevate an action beyond its stored permission.
- Team and hierarchy caches are tenant+user keyed and versioned. Team membership queries include tenant.
- Super Admin is separate from company role names: the guard checks the authoritative global flag/status and AAL2. Tenant CRM access additionally requires explicit tenant selection. No bootstrap script was run.
- Email jobs resolve the referenced invoice/payment/account again with tenant predicates. Import jobs reject missing tenants and delegate to a tenant-context import transaction. Media branding jobs reject missing tenants and update the matching tenant in tenant context. Webhook jobs require tenant identity and the service re-resolves tenant/business state.
- **Potential risk:** queue payload authenticity and deployed queue ACLs were not verified. Media avatar jobs rely on a trusted producer for `userId`; tenant membership is not revalidated in the worker. Concurrent tenant context is transaction-local, so AsyncLocalStorage/connection leakage was not found.

## K. Storage and attachment findings

- Private quotation documents use `crm-private-documents`, tenant-prefixed keys, path traversal rejection, authorization before download/signing, and short-lived signed URLs.
- Email attachments use a private bucket, tenant/message-prefixed keys, size/magic/extension checks, quarantine flags, and tenant-prefix signed URL checks.
- Workspace branding/avatar assets are intentionally public and use scoped paths.
- **Potential information-disclosure risk:** `StorageService` creates `crm-attachments` as public and returns public URLs. This includes CRM/support attachment paths. API ownership checks do not revoke an already-known public object URL. Live bucket state/policies were not inspected. Changing this requires a separately approved storage migration: private bucket, authorized download/signed-URL endpoints, existing-object migration, URL compatibility plan, and rollback.
- `deleteAttachment` accepts a stored path without a tenant argument. Current reviewed callers first authorize/resolve the owning record, but tenant-aware path validation should be added when public attachments are migrated.

## L. Cache and search isolation

- Authentication/authorization Redis keys include token hash, session ID, or tenant+user identity. Version checks invalidate stale role, suspension, membership, team, and hierarchy data.
- Tenant metadata cache is keyed by tenant ID and contains only currency.
- Global search now uses AuthorizationService scope clauses per entity; encrypted fields are decrypted only after a bounded, scoped fetch. Encrypted-search schema work remains out of scope.
- No general response cache shared across users was found in the reviewed search/authorization paths.

## M. Documentation-only RLS remediation proposal

No executable migration is included. Apply only after separate approval and real PostgreSQL tests.

### Proposed policy groups

| Tables | Ownership predicate | Proposed SELECT/DELETE `USING` and INSERT/UPDATE `WITH CHECK` |
|---|---|---|
| Payment, TenantInvoiceSettings, Team, TeamMember, RecordShare, AiUsageLog, EmailAccount, EmailThread, EmailMessage, EmailAttachment | Direct tenant | `tenantId = current_app_tenant() OR is_app_super_admin()`; for `UserSession`-like personal reads, retain stricter application checks rather than widening RLS. |
| InvoiceItem | Parent Invoice | `EXISTS (SELECT 1 FROM Invoice p WHERE p.id = invoiceId AND (p.tenantId = current_app_tenant() OR is_app_super_admin()))`. |
| PlatformInvoiceItem | Parent PlatformInvoice | Parent tenant predicate; platform worker role must set verified tenant or verified platform-admin context. |
| AuditArchiveOutbox | Parent AuditLog | Parent audit row must match current tenant; platform-null rows only for an explicit privileged platform role/context. |
| SupportTicketMessage, SupportTicketAttachment | Parent SupportTicket | Keep existing parent predicate; add FORCE after role compatibility tests. |
| SupportTicket | Direct tenant | Keep existing predicate; add FORCE after platform support tests. |
| UserSession | User-owned | Keep `userId = current_app_user() OR is_app_super_admin()`; add FORCE after authentication bootstrap tests. |
| AuditLog | Nullable tenant/platform | Tenant rows: `tenantId = current_app_tenant()`; personal security reads additionally require `userId = current_app_user()` in purpose-specific SELECT policy; null-tenant rows restricted to platform role/context. Writes should be separated into tenant and platform policies. |
| SecurityIncident | Nullable tenant/platform | Tenant rows match `tenantId`; legacy `organizationId` needs reconciliation before policy activation; null-tenant platform incidents restricted to platform role/context. |
| PlatformSubscription, PlatformInvoice, PlatformPayment, PlatformRefund | Tenant-related platform billing | Tenant reads may match `tenantId`; writes restricted to verified platform billing/Super Admin role, not ordinary tenant sessions. Do not grant tenant UPDATE/DELETE. |
| MfaRecoveryCode | User-owned security | `userId = current_app_user()` for required operations; service/Super Admin recovery behavior needs an explicit narrowly granted role. |

`Tenant`, `User`, `SecurityAlert`, `PlatformSecurityState`, `PlatformModule`, `Plan`, `AiModel`, `PlanAiEntitlement`, `PlatformConfig`, `PlatformBillingConfig`, and `PlatformWebhookEvent` should not receive a generic tenant policy. They are global/platform/shared data and require least-privilege database grants plus explicit platform application authorization.

### Index, ordering, compatibility, and rollback requirements

1. Inventory deployed roles, owners, grants, `rolsuper`, and `rolbypassrls`; confirm the application role is neither SUPERUSER nor BYPASSRLS. FORCE does not constrain SUPERUSER/BYPASSRLS.
2. Reconcile existing rows: null/invalid tenant IDs, cross-tenant parents, `SecurityIncident.organizationId` versus `tenantId`, and platform-null audit rows.
3. Add/confirm indexes before policies: every direct `tenantId`; `InvoiceItem.invoiceId`; support child `ticketId`; platform item `platformInvoiceId`; audit outbox `auditLogId`; email parent IDs; team/user recipient columns; RecordShare `(tenantId, resourceType, resourceId)` plus recipient/expiry support.
4. Deploy helper functions and purpose-specific policies with RLS ENABLE but without FORCE. Test application, workers, auth bootstrap, platform support, billing webhooks, and Super Admin explicitly.
5. Add FORCE table-by-table only after owner-role compatibility is proven. Never solve failures by granting BYPASSRLS broadly.
6. Rollback is policy/table specific: remove FORCE first, then restore the prior policy definition. Do not disable RLS globally. Retain a reviewed prior-policy script and transactionally verify row visibility before commit.

Operational risks include accidental worker/auth lockout, platform billing failures, policy recursion through protected parents, slow EXISTS predicates without indexes, nullable legacy ownership, table-owner bypass before FORCE, and privileged-role bypass even after FORCE.

## N–Q. Test boundary, remaining risk, and real PostgreSQL requirements

The added tests are mocked application-authorization tests. They prove generated Prisma filters, denial behavior, and mutation ordering; they do **not** prove PostgreSQL RLS behavior.

Remaining risks / approvals:

- Approve a dedicated RLS migration phase and isolated PostgreSQL environment before changing policies.
- Approve a private attachment storage migration before changing `crm-attachments` or existing URLs.
- Review all employee/custom-role export/report endpoints in a future focused pass; the audited invoice/payment/search paths are now scoped, but exhaustive dynamic endpoint reachability is not equivalent to source search.
- Queue ACL/signing, live Redis isolation, deployed Supabase Storage policies, and deployed DB grants are unverified assumptions.
- Real PostgreSQL tests must create two synthetic tenants/users plus platform roles, execute SELECT/INSERT/UPDATE/DELETE under transaction-local settings, test missing/invalid context, cross-tenant parents, table owner, ordinary app role, Super Admin context, connection-pool reuse, rollback, and concurrent transactions. Repeat with FORCE and verify SUPERUSER/BYPASSRLS expectations separately.

No production data, database, migration, storage setting, Redis state, environment variable, dependency, deployment, or bootstrap script was changed or executed.

## Validation results

| Validation | Result |
|---|---|
| Prisma schema validation | Passed; schema valid. No migration/database command executed. |
| Backend TypeScript | Passed (`tsc --noEmit`). |
| Backend production build | Passed (`nest build`). |
| Frontend TypeScript | Passed (`tsc --noEmit`). |
| MCP Server TypeScript/build | Passed. |
| Backend focused security/regression set | Passed: 6 suites, 66 tests. |
| Backend complete suite | Passed: **91 suites, 710 tests**. The brief's 90/706 counts were stale after added/existing tests. |
| MCP Server complete suite | Passed: **4 suites, 56 tests**. |
| Targeted ESLint | Completed with 467 existing strict-typing findings (413 errors, 54 warnings), largely longstanding `any` usage in services and test mocks. TypeScript/build passed; lint debt was not auto-fixed or weakened. |
| Playwright | Repository currently discovers **127**, not 28, tests. Run was blocked by unauthenticated/invalid local test state: login input missing and protected pages redirected to `/login`; four early failures occurred by test 23, then the cascading run was stopped. No credentials/environment were changed. |
| `git diff --check` | Passed; only Windows LF→CRLF working-copy notices were emitted. |

## Phase 8.3 file inventory

Modified:

- `api/src/auth/authorization/authorization.service.ts`
- `api/src/email/email-accounts.spec.ts`
- `api/src/email/services/email-accounts.service.ts`
- `api/src/finance/controllers/invoices.controller.ts`
- `api/src/finance/controllers/payments.controller.ts`
- `api/src/finance/services/invoices.service.ts`
- `api/src/finance/services/payments.service.ts`
- `api/src/prisma/core-crm-rls-phase2.spec.ts`
- `api/src/prisma/rls-phase4.spec.ts`
- `api/src/system/controllers/search.controller.ts`
- `api/src/system/services/search.service.ts`
- `api/src/system/system.module.ts`

Created:

- `api/src/finance/__tests__/invoice-tenant-relations.spec.ts`
- `docs/phase-8-3-rls-multi-tenant-security-audit.md`

Deleted: none.
