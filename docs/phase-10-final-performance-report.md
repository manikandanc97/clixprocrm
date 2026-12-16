# ClixPro CRM — Phase 10: Final Performance Benchmarking & Release Readiness Report

**Date:** 2026-12-16  
**Scope:** Controlled source-level, build, bundle, isolated browser, mocked query/cache, dependency, security, and architecture verification across `api/`, `web/`, and `mcp-server/`.  
**Safety & Isolation:** No production Supabase, Redis, PostgreSQL, or Storage connections were made. No database schemas, migrations, indexes, or customer records were modified. No dependencies were upgraded.

---

## 1. Controlled Benchmark Environment

- **OS:** Microsoft Windows 11 Home Single Language 10.0.26300 (64-bit)
- **CPU:** AMD Ryzen 5 4600H with Radeon Graphics (6 cores / 12 logical processors)
- **Memory:** 15.36 GB total; ~2.89 GB free at session start (significant OS memory pressure)
- **Node.js / npm:** `v24.15.0` / `12.0.2`
- **TypeScript:** `5.9.3` (`api/`, `web/`, `mcp-server/`)
- **NestJS (`@nestjs/core`):** `11.1.28`
- **Prisma (`prisma`):** `6.19.3`
- **Next.js (`next`):** `16.5.1` (Turbopack)
- **Playwright / Chromium:** `@playwright/test 1.62.1` / Chromium `151.0.7922.34` (headless, `1440x900`)
- **Isolated Frontend Build Env:** `NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:59999`, `NEXT_PUBLIC_SUPABASE_ANON_KEY=synthetic-anon-key-phase10-isolated`, `NEXT_PUBLIC_API_URL=http://127.0.0.1:59998`, `NEXT_TELEMETRY_DISABLED=1`

---

## 2. Phase 9 Performance Regression Investigation

Phase 9 reported increases across backend build (`17.20s -> 23.72s`), frontend build (`19.68s -> 55.37s`), single-worker Playwright (`14.3s -> 25.1s`), parallel Playwright (`9.7s -> 42.5s`), and backend `dist` size (`4,730,680 -> 5,120,876` bytes).

Controlled sequential 3-repetition measurements in Phase 10 establish:

| Metric | Phase 9 Reported | Phase 10 Controlled Samples | Phase 10 Median | Root Cause Determination |
|---|---:|---|---:|---|
| Backend `nest build` | 17.20s -> 23.72s | `22.28s`, `19.18s`, `20.837s` | `20.837s` | Cold OS/FS cache + 10 additional extracted `.ts` modules; `tsc --noEmit` dropped from `32.182s` (cold) to `9.553s` / `6.722s` (warm). |
| Frontend `next build` | 19.68s -> 55.37s | `52.399s` (cold), `15.119s` (warm), `14.737s` (warm) | `15.119s` (warm) | **Cold vs. warm `.next` cache**, not a code regression. |
| Playwright 28 tests (`workers=1`) | 14.3s -> 25.1s | `13.3s`, `10.5s`, `9.5s` (wall: `15.815s`, `13.181s`, `11.993s`) | `10.5s` (wall `13.181s`) | **No runtime regression**; Phase 9 slowdown was CPU/memory contention (~2.89 GB free RAM). |
| Playwright 28 tests (`workers=4`) | 9.7s -> 42.5s | `6.7s`, `6.4s`, `6.1s` (wall: `9.217s`, `8.870s`, `8.557s`) | `6.4s` (wall `8.870s`) | **No runtime regression**; 4 parallel Chromium workers thrash under low free RAM when run concurrently with other tasks. |
| Backend `dist` size | 4,730,680 -> 5,120,876 B | `4,756,416 B` (829 files) | `4,756,416 B` | Each extracted `.ts` helper emits `.js` + `.js.map` + `.d.ts` (3 files), plus `tsconfig.tsbuildinfo` (`348,625 B`). Executable `.js` is only `2,207,068 B` (46.4%). |

---

## 3. Build Performance (Sequential, 3 Repetitions)

| Target | Command | Sample 1 | Sample 2 | Sample 3 | Median | Min | Max |
|---|---|---:|---:|---:|---:|---:|---:|
| `api/` | `npx tsc --noEmit` | 32.182s (cold) | 9.553s | 6.722s | 9.553s | 6.722s | 32.182s |
| `api/` | `npm run build` (`nest build`) | 22.280s (cold dist) | 19.180s | 20.837s | 20.837s | 19.180s | 22.280s |
| `web/` | `npx tsc --noEmit` | 8.339s | 6.948s | 6.453s | 6.948s | 6.453s | 8.339s |
| `web/` | `npm run build` (isolated env) | 52.399s (cold `.next`) | 15.119s (warm) | 14.737s (warm) | 15.119s | 14.737s | 52.399s |
| `mcp-server/` | `npx tsc --noEmit` | 4.670s | 4.454s | 3.942s | 4.454s | 3.942s | 4.670s |
| `mcp-server/` | `npm run build` (`tsc`) | 2.836s (cold dist) | 2.803s | 2.788s | 2.803s | 2.788s | 2.836s |

### `api/dist` Output Breakdown (`4,756,416` bytes, 829 files)

- `.js` (executable JS): 276 files, `2,207,068` bytes (46.4%)
- `.js.map` (source maps): 276 files, `1,436,365` bytes (30.2%)
- `.d.ts` (declarations): 276 files, `764,358` bytes (16.1%)
- `.tsbuildinfo` (incremental cache): 1 file, `348,625` bytes (7.3%)

---

## 4. Frontend Bundle Analysis (`web/.next/static`)

Total `web/.next/static`: **226 files**, `6,335,507` bytes raw (`1,837,613` bytes gzip; `1,585,849` bytes brotli):

| Type | Files | Raw Bytes | Gzip Bytes | Brotli Bytes |
|---|---:|---:|---:|---:|
| `.js` | 223 | 5,914,868 | 1,755,009 | 1,517,657 |
| `.css` | 1 | 389,436 | 52,115 | 37,873 |
| `.ico` | 1 | 30,073 | 30,002 | 29,906 |
| `.ts` | 1 | 1,130 | 487 | 413 |

- `rootMainFiles` (shared framework/runtime): 5 chunks, `445,612` bytes raw.
- Lazy-loaded feature chunks verified split from core runtime: `recharts` (`544,267` bytes across 9 chunks), `xlsx` (`265,955` bytes across 7 chunks), `framer-motion` (`0` bytes in static chunks).
- Route-associated client chunks (`page_client-reference-manifest.js`, raw bytes):
  - `/(auth)/login`: 14 chunks (`666,542` B)
  - `/(dashboard)/dashboard`: 25 chunks (`1,018,402` B)
  - `/(dashboard)/leads`: 25 chunks (`995,824` B)
  - `/(dashboard)/customers`: 25 chunks (`997,946` B)
  - `/(dashboard)/companies`: 30 chunks (`1,133,581` B)
  - `/(dashboard)/deals`: 29 chunks (`1,110,438` B)
  - `/(dashboard)/pipeline`: 23 chunks (`969,668` B)
  - `/(dashboard)/invoices`: 30 chunks (`1,137,090` B)
  - `/(dashboard)/quotations`: 30 chunks (`1,166,968` B)
  - `/(dashboard)/reports`: 26 chunks (`1,032,723` B)
  - `/(dashboard)/settings`: 27 chunks (`1,186,193` B)
  - `/(super-admin)/super-admin`: 26 chunks (`1,101,293` B)
  - `/(super-admin)/super-admin/analytics`: 25 chunks (`1,022,125` B)
  - `/(super-admin)/super-admin/billing`: 24 chunks (`974,707` B)
  - `/(super-admin)/super-admin/modules`: 27 chunks (`1,127,533` B)
  - `/(super-admin)/super-admin/support`: 27 chunks (`1,132,562` B)
- Branding assets in `web/public/brand/`: 6 `.webp` logos (`9,580`–`10,208` B each; `59,116` B total) vs. 6 legacy `.png` logos (`210,417`–`211,687` B each; `1,266,912` B total) — **~95.3% asset size reduction**.

---

## 5. Browser Runtime Performance (Isolated `next start`, Chromium 151.0.7922.34, 1440x900)

Measured over 3 repetitions per public route on isolated production `next start`:

| Route | Median Nav | Median TTFB | Median FCP | Median LCP | CLS | Long Tasks | Total Transfer | JS Transfer | API Calls | Dup API | JS Heap (Used/Total) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `/login` | 943.07 ms | 3.6 ms | 392 ms | 688 ms | 0.0000 | 1 (83–90 ms) | 413,907 B | 346,643 B (19 scripts) | 0 | 0 | 10.0 / 15.2 MB |
| `/register` | 1167.75 ms | 3.3 ms | 392 ms | 676 ms | 0.0175 | 1 (71–77 ms) | 416,498 B | 346,643 B (19 scripts) | 0 | 0 | 10.0 / 15.2 MB |
| `/unauthorized` | 954.65 ms | 3.4 ms | 404 ms | 728 ms | 0.0000 | 1 (87–109 ms) | 413,907 B | 346,643 B (19 scripts) | 0 | 0 | 10.0 / 13.4 MB |

- `/login` `#remember` checkbox laboratory interaction latency: `52.07 ms`, `69.35 ms`, `73.23 ms` (median `69.35 ms`; laboratory metric, not real-user INP).
- **Limitation:** Authenticated CRM and Super Admin routes (`/dashboard`, `/leads`, `/customers`, `/pipeline`, `/invoices`, `/reports`, `/settings`, `/super-admin/billing`) redirect to `/login` in `web/proxy.ts` without a verified Supabase session and were not measured in-browser.

---

## 6. Authentication & Session Regression Fix (`web/shared/lib/api/client.ts`)

Review of Phase 9's `authSessionEpoch` implementation identified three isolation edge cases:
1. `extractJwtSubjectHint` checked only `payload.sub`, missing same-user replacement sessions (`session_id` change) and MFA step-up/down (`aal` change) when `SIGNED_OUT` did not fire first.
2. `getOrFetchAccessToken()` assigned `cachedAccessToken` directly on cookie/session cold-start paths without updating `cachedSessionIdentity`, leaving `cachedSessionIdentity` as `null` and bypassing subsequent identity-change detection.
3. `client.get` deduplication key omitted `X-Tenant-Id` if overridden per request.

**Narrowly Scoped Fix Applied:**
- Replaced `extractJwtSubjectHint` with `extractJwtSessionHint` (`${sub}|${session_id}|${aal}`), preserving in-flight GETs across normal `TOKEN_REFRESHED` (where `sub`, `session_id`, and `aal` match) while incrementing `authSessionEpoch` and rejecting stale in-flight GETs on `session_id`, `aal`, or `sub` changes.
- Routed cold-start cookie and `getSession()` assignments through `setCachedAccessToken(...)`.
- Added `X-Tenant-Id` hint to `client.get` `dedupeKey`.
- Added 4 focused regression tests in `web/tests/regression/phase-10-session-isolation.spec.ts` (4/4 passing in 1.7s).

---

## 7. Backend Queries, Auth Cache & Spreadsheet Performance

- **Backend Queries (Mocked Prisma, `phase-7-query-optimization.spec.ts`):** All 20 tests pass (`PipelineService.getPipeline` executes 1 `deal.findMany` and 0 `lead.findUnique` across 10/250/1,000 records; batched stage repairs; bounded encrypted-name repair; combined list+count transactions; SQL/NUMERIC invoice/payment/revenue aggregations; batched support notifications). Mocked timings do not represent live PostgreSQL latency.
- **Auth Cache (`api/src/auth/`, 39 suites / 303 tests):** All 303 tests pass, verifying Redis MGET hits/misses, concurrent coalescing, version fencing, user/tenant invalidation, session revocation, Redis outage fallback, and fail-closed DB verification.
- **Spreadsheet Processing (`bulk-import-utils.ts` + Chromium Worker):**
  - Chromium Web Worker startup + roundtrip: `20.3 ms` (cold), `6.4 ms`, `5.5 ms`, `6.0 ms`, `5.7 ms` (median `6.0 ms`).
  - `parseFile` synthetic benchmarks:
    - 100 rows (cold dynamic import): CSV `25.91 ms` (4,008 B), XLSX `233.40 ms` (5,522 B)
    - 1,000 rows (warm): CSV `5.73 ms` (42,708 B), XLSX `42.68 ms` (30,593 B)
    - 5,000 rows (warm): CSV `18.43 ms` (226,708 B), XLSX `217.39 ms` (138,385 B)
  - All Phase 4.2 security limits (`MAX_CONCURRENT_WORKER_PARSES=2`, `30s` timeout, `AbortSignal`, `20 MB` file / `100 MB` ZIP / `500` entries / `10` sheets / `50,000` rows / `100` cols / `1,000,000` cells, prototype-pollution & CSV formula injection protection) remain enforced. Legacy `.xls` removal remains an **unresolved product compatibility decision**.

---

## 8. Dependency Security Audit (Read-Only `npm audit`)

| Package | Direct Deps (Prod/Dev) | Resolved Packages | Duplicate Pkg Names | Prod Audit (`--omit=dev`) | Full Audit (Prod+Dev) |
|---|---:|---:|---:|---|---|
| `api/` | 27 / 23 (50) | 874 | 62 | **8** (5 high, 3 mod) | **39** (2 crit, 7 high, 30 mod) |
| `web/` | 36 / 16 (52) | 750 | 18 | **0** | **14** (1 crit, 4 high, 8 mod, 1 low) |
| `mcp-server/` | 3 / 4 (7) | 136 | 1 | **1** (1 high) | **4** (2 high, 2 mod) |

Key production findings:
- `api/`: `prisma` / `@prisma/config` / `deepmerge-ts` / `effect` (requires Prisma 7 major migration), `nodemailer` (`nodemailer@10.6.7` available), `mailparser`, `bullmq`, `semver`.
- `mcp-server/`: `zod` (fix `zod@4.6.7`, constrained by `@modelcontextprotocol/sdk` compatibility).
- `web/`: **0 production vulnerabilities** (all 14 are dev/lint/build-tooling transitive dependencies).

---

## 9. Architecture & Code Quality Metrics

- `api/src/`: 276 files, 59,548 lines, 877 explicit `any` occurrences, 2 module-level NestJS `forwardRef` cycles (`queue <-> email`, `queue <-> workspace`), 0 new cycles. Largest files: `authorization.service.ts` (833), `support.service.ts` (814), `supabase.guard.ts` (799), `subscription-entitlement.service.ts` (798), `invoices.service.ts` (794).
- `web/`: 601 files, 102,757 lines, 398 `'use client'` files, 27 explicit `any` occurrences, 0 circular relative imports. Largest files: `super-admin/modules/page.tsx` (849), `super-admin/settings/page.tsx` (750), `support/tickets/[id]/page.tsx` (736), `super-admin/billing/page.tsx` (674), `icon-registry.tsx` (652).
- `mcp-server/src/`: 14 files, 1,901 lines, 0 explicit `any`.

---

## 10. Complete Regression Validation Results

- `api/` `npx prisma validate`: **Passed**
- `api/` `npx tsc --noEmit`: **Passed** (0 errors)
- `api/` `npm run build`: **Passed**
- `api/` `npm test`: **93 / 93 suites, 716 / 716 tests passed** (21.856s)
- `mcp-server/` `npx tsc --noEmit` & `npm run build`: **Passed**
- `mcp-server/` `npm test`: **4 / 4 suites, 56 / 56 tests passed** (2.239s)
- `web/` `npx tsc --noEmit`: **Passed** (0 errors)
- `web/` `npm run build` (isolated env): **Passed**
- `web/` isolated Playwright suite (28 tests across 5 files on `http://localhost:3000`): **28 / 28 passed** in 3x `workers=1` (`13.3s`, `10.5s`, `9.5s`) and 3x `workers=4` (`6.7s`, `6.4s`, `6.1s`). (Note: `google-oauth-popup.spec.ts` enforces `http://localhost:3000` as an approved OAuth origin.)
- `web/` new Phase 10 session-isolation suite (`phase-10-session-isolation.spec.ts`): **4 / 4 passed** (1.7s)
- Full Playwright inventory: **127 tests across 26 files** (99 authenticated/E2E tests deferred pending isolated auth environment).
- Targeted ESLint: `web/` modified files = **0 errors, 1 pre-existing warning**; `api/` 3-service sample = **105 pre-existing errors** (216 total targeted backend lint errors remain).
- `git diff --check`: **Passed** (0 whitespace/conflict marker errors).
