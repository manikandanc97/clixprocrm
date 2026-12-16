# ClixPro CRM — Dependency Security & Major Upgrade Proposals

**Date:** 2026-12-16  
**Policy:** No major dependency upgrades or `npm audit fix --force` were executed without explicit approval. Legacy vulnerable `xlsx` package remains absent from all `package.json` and `package-lock.json` files (`api/`, `web/`, `mcp-server/`).

---

## 1. Fresh `npm audit` Summary

| Package | Production Audit (`--omit=dev`) | Full Audit (incl. devDependencies) |
|---|---|---|
| `api/` | **5 high** (`@prisma/config`, `deepmerge-ts`, `effect`, `nodemailer`, `prisma`) | **36 total** (2 critical, 7 high, 27 moderate) |
| `web/` | **0 vulnerabilities** | **14 total** (1 critical, 4 high, 8 moderate, 1 low) |
| `mcp-server/` | **1 high** (`zod`) | **4 total** (2 high, 2 moderate) |

All 6 remaining production vulnerabilities require **semver-major** upgrades. No compatible non-major patches are available via `npm audit`.

---

## 2. Proposal A: Prisma `^6.19.3` → `7.10.1` (`api/`)

- **Current Installed Version:** `6.19.3` (`@prisma/client` and `prisma` CLI)
- **Affected Package(s) & Range:** `prisma` (`6.13.0-dev.1 - 7.10.0`), `@prisma/config` (via `deepmerge-ts <8.0.0`, `effect <=3.22.0`)
- **Advisory / Issue Summary:** `deepmerge-ts` stack exhaustion on recursive object graphs; `effect` ReDoS in `Schema.TemplateLiteral` compiled regex.
- **Actual Application Reachability:** `@prisma/config`, `deepmerge-ts`, and `effect` are CLI/tooling dependencies of `prisma` (`@prisma/config`) and are **not invoked at runtime** by NestJS request handlers or `@prisma/client` queries.
- **Available Patched Version:** `prisma@7.10.1` (and matching `@prisma/client@7.10.1`)
- **Breaking Changes (Prisma 7):**
  - `prisma.config.ts` configuration changes and removal/deprecation of `package.json#prisma` seed config if present.
  - Client generator output path / ESM & TypeScript module changes (`prisma-client` vs `prisma-client-js`).
  - Driver adapter / connection URL handling changes in `schema.prisma` (`datasource db { url = env("DATABASE_URL") }` adjustments).
  - Potential changes to `Prisma.QueryEvent` / `$on('query')` and `$transaction` typing.
- **Affected Source Files (`api/`):**
  - `api/prisma/schema.prisma`
  - `api/src/prisma/prisma.service.ts`, `api/src/prisma/prisma-seed.service.ts`
  - All services importing `Prisma` / model enums from `@prisma/client` (`ai-security.service.ts`, `account-deletion.helper.ts`, `auth-registration.helper.ts`, `companies.service.ts`, `customers.service.ts`, `pipeline.controller.ts`, etc.)
- **Required Migration Steps:**
  1. Create dedicated upgrade branch and review Prisma 7 upgrade guide against `schema.prisma`.
  2. Upgrade `prisma` and `@prisma/client` to `7.10.1`, run `npx prisma generate` and `npx prisma validate`.
  3. Update `prisma.service.ts` and any changed `Prisma.*` namespace types.
  4. Run `npx tsc --noEmit`, `npm run build`, and full Jest suite (`npm test`).
- **Regression Test Requirements:** Full `api/` Jest suite (97 suites, 747 tests) + staging migration replay + RLS `withTenantContext` integration smoke tests.
- **Rollback Procedure:** Revert `package.json`, `package-lock.json`, and `schema.prisma` changes, run `npm ci` in `api/`, and run `npx prisma generate`.

---

## 3. Proposal B: Nodemailer `^9.0.5` → `10.6.7` (`api/`)

- **Current Installed Version:** `^9.0.5` (with `mailparser@^3.9.20` and `imapflow@^1.7.8`)
- **Affected Version Range:** `nodemailer <=10.1.3`
- **Advisory / Issue Summary:** Multiple high-severity advisories including process-global DNS cache reusing TLS `servername` across transports (cross-tenant SMTP credential disclosure risk), `addressparser` quadratic backtracking (O(n²)) DoS (also reachable via `mailparser`), nested structured recipient stack exhaustion, and RFC 5322 quoted/comment parsing issues.
- **Actual Application Reachability:** Reachable in `api/src/email/` outbound SMTP transport and inbound email parsing (`mailparser`). Multi-tenant custom SMTP accounts make the cross-transport TLS `servername` DNS cache issue relevant in production.
- **Available Patched Version:** `nodemailer@10.6.7`
- **Breaking Changes (Nodemailer 10):**
  - Major version bump (`9.x -> 10.x`); verify TypeScript `@types/nodemailer` compatibility, transport creation options, and `addressparser` / `mailparser` interoperability.
- **Affected Source Files (`api/`):**
  - `api/src/email/` services (`email-accounts`, outbound SMTP sender, inbound parser)
  - `api/src/support/support.service.spec.ts` (mocks `nodemailer`)
- **Required Migration Steps:**
  1. Upgrade `nodemailer` to `^10.6.7` (and `@types/nodemailer` if needed) in `api/`.
  2. Verify `createTransport(...)` TLS, pool, and OAuth/SMTP auth options compile cleanly.
  3. Run `npx tsc --noEmit`, `npm run build`, `npx jest src/email/ src/support/`, and full `npm test`.
- **Regression Test Requirements:** `src/email/*.spec.ts`, `src/support/*.spec.ts`, and staging SMTP send/receive verification with multi-tenant SMTP accounts.
- **Rollback Procedure:** Revert `api/package.json` and `api/package-lock.json` and run `npm ci`.

---

## 4. Proposal C: Zod `^3.24.2` → `4.6.7` (`mcp-server/`)

- **Current Installed Version:** `zod@^3.24.2` alongside `@modelcontextprotocol/sdk@^1.32.2` (`api/` already uses `zod@^4.6.7`)
- **Affected Version Range:** `zod <4.6.6`
- **Advisory / Issue Summary:** Memory exhaustion while validating oversized constrained collections.
- **Actual Application Reachability:** `mcp-server/src/` uses `zod` for MCP tool input schemas; oversized array protections exist in unit tests, but upgrading removes the underlying validator vulnerability.
- **Available Patched Version:** `zod@4.6.7`
- **Breaking Changes & Compatibility:**
  - `@modelcontextprotocol/sdk@^1.32.2` peer/internal schema expectations must be verified with Zod v4 (`z.object`, `.strict()`, `.max()`, `.describe()`).
  - Zod v4 API differences (`z.string().email()` / error formatting / `ZodError` `.issues` vs `.errors`).
- **Affected Source Files (`mcp-server/`):**
  - `mcp-server/package.json`
  - `mcp-server/src/` tool definitions and schema files
- **Required Migration Steps:**
  1. Check `@modelcontextprotocol/sdk@^1.32.2` peer dependency support for `zod@^4.6.7` (upgrade `@modelcontextprotocol/sdk` if required).
  2. Upgrade `zod` to `^4.6.7` in `mcp-server/`.
  3. Run `npx tsc --noEmit`, `npm run build`, and `npm test` (56 tests).
- **Regression Test Requirements:** All 56 `mcp-server` tests (`Step 2`, `Step 4`, `Step 5`, and chat integration suites), specifically array-size and payload validation tests.
- **Rollback Procedure:** Revert `mcp-server/package.json` and `mcp-server/package-lock.json` and run `npm ci`.
