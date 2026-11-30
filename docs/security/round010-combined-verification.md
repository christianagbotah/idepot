# Round 010 — Directive 010 Combined Verification Evidence

Verification branch: **`test/combined-d010-20261130`** · final verified head: **`b1fa55e`**
(clean-room: `git clone --no-local` → `npm ci` → all gates re-run from scratch).

## 1. Combined system verification (Directive 010 §1)

| Gate | Result |
|---|---|
| Clean independent npm workspace installation | `npm ci` exit 0 (1.2 GB tree; `tar@7.5.24`, `cacache@21.0.2`, `@xmldom/xmldom@0.8.15` under overrides) |
| lint | 0 errors |
| `typecheck:clean` (dist/.next deleted first) | 0 errors |
| Topological production build (packages → api → web) | pass |
| Unit suite | **331/331** (21 files) |
| Integration suite (embedded PostgreSQL 18.4, fresh server per batch) | **522/522** (41 files, 7 batches) |
| PostgreSQL migration tests (real server, port 5433) | 26/26 from zero + idempotent rerun (all SKIP) |
| Tenant isolation & RBAC | rbac-matrix 105, pg-role-isolation 14, tenant-context-matrix 8, ai-security 10 — all green |
| Financial posting & accounting regression | posting-coordinator, posting-atomicity-deep, sale/phase4 benchmarks, accounting-statements, financial-hardening, financial-corrections, review-5852472160, advance-ar-reversal, returns-tax-matrix — all green |
| Offline sync & recovery | sales-sync-chaos 14, devices-admin 5 + unit: offline engine 11, desktop pos-session 7, mobile ops 9, scanner 6 — all green |
| Document printing & financial consistency | print-endpoints 8/8 on real posted documents |
| Dependency audit — runtime chains (`--omit=dev --audit-level=high`) | exit 0 (17 moderates) |
| Dependency audit — all chains (`--audit-level=critical`) | exit 0 (23 moderates) |
| Secret scan — gitleaks 8.30.1, pinned SHA-256-verified | 0 leaks |

Combined verification is reported ONLY from this branch's clean-room run — no
per-workstream result was carried over as evidence. Every workstream suite
(Directive 008 PostgreSQL security, 009 print wiring, 010 intelligence, native,
UI/UX) runs inside the same combined tree.

### Real defects the combined gates caught and fixed (this round)

1. **`fix(gates)` `bf60aab`** — the Directive 009 print wiring never passed the
   full lint/typecheck gates: 9 DI imports missing the
   `consistent-type-imports` disables, `import()` type annotations in the print
   e2e test, and `apps/api/tsconfig.typecheck.json` lacked the
   `@idepot/print-templates` + `@idepot/hardware` path mappings (masked on the
   workstream by a stale `dist/`).
2. **`fix(deps)` `621f0ae` + `5991ce4`** — newly published high/critical
   advisories in the Expo mobile toolchain (`tar` ≤7.5.20 GHSA-34x7-hfp2-rc4v
   class, `@xmldom/xmldom` ≤0.8.14, `cacache` ≤21.0.1 via `@expo/config`).
   Root overrides added; a full lockfile regeneration drifted 690 entries and
   broke the pinned web tree (React/Next hoisting) — rejected; the final diff
   re-resolves only the 29 affected toolchain entries.
3. **`fix(web)` `b1fa55e`** — both new intelligence dashboards (P1 forecast,
   P2 procurement) crashed on load: `/warehouses` returns a paged `ListDto`,
   not a bare array (the b609b7a crash class). Found by the §3 UI verification
   on the real seeded demo stack.
4. **`test(security)` `78ce5c2`** — AI security matrix gaps closed: no
   prompt-injection resistance test, no cross-tenant AI endpoint test, no
   provider-failure fallback test existed. 10-test suite added.

## 2. AI correctness and security (Directive 010 §2)

`apps/api/test/ai-security.integration.test.ts` (10/10) + `assistant` (10) +
`demand-forecast` (3) + `intelligence-alerts` (12), all on real tenant data:

| Requirement | Evidence |
|---|---|
| Authoritative business data | every answer/evidence trace joins posted invoices, payments, GRNs; `evidence.provider` deterministic; `runId` recorded in `ai_model_run` |
| Tenant isolation | tenant B (empty) sees ₵0.00 and no tenant A names/products on all four AI families; `ai_model_run` rows stay per-tenant |
| User permissions | cashier 403 on every intelligence endpoint (sweep across all GET/POST); read-only auditor 403 on draft-PO conversion |
| Insufficient historical data | forecasting engine structured refusals (16 engine tests + e2e); empty-tenant honest states, never fabricated numbers |
| Model failures / provider unavailability | failing provider → deterministic fallback, honestly labelled `deterministic`; no-OCR image input refused (400), not faked |
| API usage limits | per-minute 20 (loop-proven), per-day 200 declared + enforced in code |
| Misleading recommendations | empty lists → "refuses to invent data" answers; empty tenants get empty states, never guesses |
| Prompt injection | jailbreak/SQL payloads classify into the fixed intent catalog only; never 500; no cross-tenant leakage; no write footprint (invoice/PO/journal counts unchanged) |
| No unrestricted SQL | user text never becomes SQL (fixed intents + parameterized handlers asserted end-to-end) |
| No financial-control bypass | asking (or injecting) creates no documents; PO conversion only through the guarded controlled workflow |

## 3. UI/UX verification (Directive 010 §3)

Real seeded demonstration data in `d010_demo` on the staging PostgreSQL server
(150 posted sales spread across ~100 days with weekly seasonality, 12 PO →
approve → issue → GRN → supplier-invoice cycles with varied lead times and
prices, 140 payments, 8 customers, 4 suppliers, 12 products, 2 warehouses,
203 journal entries — all through the REAL posting pipeline; date shifts
only, amounts untouched; ALL SYNTHETIC).

Stack: compiled production API (`apps/api/dist/main.js`) + production web build
(`next start`) + a CORS shim for the baked `NEXT_PUBLIC_API_BASE` default
(production serves same-origin, so the API has no CORS by design).

43 screenshots captured on the REAL rendered pages: 7 screens (login, KPI/
management dashboard, POS, forecasting, procurement, financial intelligence,
conversational assistant + intelligence overview) × 3 viewports (desktop
1440×900, tablet 768×1024, mobile 390×844) × 2 themes.

- Light and dark themes verified pixel-level across every screen (dark
  renders ≥80% dark pixels; light renders nominal).
- The KPI management dashboard renders from rebuilt, watermarked KPI snapshots
  (rebuild API, 30-day + 120-day windows) — no hardcoded figures anywhere.
- Every screenshot file is unique (43 distinct renders), non-blank, and served
  from the production build of the exact verified head.

## 4. Verification environment honesty notes

- Background processes do not survive between tool invocations in this sandbox;
  every long gate ran inside a single bounded invocation (hence the 7-batch
  integration split, mirroring the Round 009 batch methodology).
- The disposable MariaDB staging server was recycled with the sandbox; the
  migration-smoke suite ran its documented parsed-dump fallback path (see
  docs/testing/test-inventory-round010.md for the full scope note).
- One stale `next-server` zombie (serving a pre-fix build) initially masqueraded
  as page defects; the capture harness now kills all server classes and aborts
  on EADDRINUSE before shooting.
