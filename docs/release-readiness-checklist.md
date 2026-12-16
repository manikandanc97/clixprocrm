# ClixPro CRM — Release Readiness & Production Deployment Checklist

**Date:** 2026-12-16  
**Status:** **NOT READY FOR UNATTENDED PRODUCTION DEPLOYMENT** — Code quality cleanup is complete (`0` actionable ESLint errors/warnings, all unit/build/isolated checks passing), while live database, dependency major upgrades, and authenticated E2E verifications remain blocked/approval-gated.

---

## 1. Release Readiness Assessment

| Release Area | Classification | Evidence & Remaining Gap |
|---|---|---|
| Code Quality & Lint (`api/`, `web/`) | **Verified** | `api/`: `0` errors / `0` warnings (376 files, down from 6,263E / 660W). `web/`: `0` errors / `9` justified `@next/next/no-location-assign-relative-destination` warnings (634 files). |
| Application Builds (`api`, `web`, `mcp-server`) | **Verified** | `npx tsc --noEmit` and production builds succeed with exit code `0` across all 3 packages. |
| Unit & Isolated Tests | **Verified** | `api/`: 97 suites, 747 tests pass. `web/`: 44 isolated Playwright tests pass. `mcp-server/`: 4 suites, 56 tests pass. |
| Authenticated E2E Tests (99 tests) | **Blocked (Infrastructure)** | Requires isolated Supabase/PostgreSQL/Redis test environment. |
| Authentication & Tenant Isolation | **Partially Verified** | Google-only, MFA/AAL2, `TenantGuard`, `SuperAdminGuard`, `DataScope`, and Admin-to-CRM `refreshUser()` verified in unit + isolated tests; live PostgreSQL `FORCE RLS` unverified. |
| Financial Correctness | **Partially Verified** | Row locks, `Decimal` arithmetic, sealed audit, post-commit email verified in unit tests; real PostgreSQL concurrency/rollback deferred. |
| Dependency Security | **Requires Approval** | `web/` prod = 0 vulns; `api/` prod = 5 high (`prisma@7.10.1`, `nodemailer@10.6.7`); `mcp-server/` prod = 1 high (`zod@4.6.7`). All 6 require semver-major upgrades. |
| Database Migrations & Performance | **Blocked (Infrastructure)** | `prisma validate` passes; migration replay and `EXPLAIN ANALYZE` require isolated PostgreSQL. |

---

## 2. Pre-Deployment Checklist

1. Review all uncommitted changes (`git diff --check` passes cleanly).
2. Obtain explicit approval for semver-major upgrades (`prisma@7.10.1`, `nodemailer@10.6.7`, `zod@4.6.7`) per `docs/dependency-upgrade-proposals.md`.
3. Provision isolated staging PostgreSQL/Supabase/Redis and run the 99 authenticated Playwright tests + `EXPLAIN ANALYZE` + `FORCE RLS` verification.
4. Confirm `ENABLE_STARTUP_SEED` is disabled in normal runtime and run `npm run seed:canonical` only for intentional initialization.
5. Verify production secrets (`DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `FIELD_ENCRYPTION_KEY`, `AUDIT_LOG_HMAC_SECRET`, `REDIS_URL`).
