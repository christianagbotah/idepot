# iDepot Next Generation — Execution Backlog & Persistent Checkpoint

Living document. Every entry carries status, evidence and the gate that owns it.
Updated at each execution round; superseded entries move to the history log at
the bottom. The authoritative phase plan remains `docs/ROADMAP.md`; this file
tracks EXECUTION state, not intent.

---

## Current canonical execution checkpoint — 2026-12-02

### 2026-12-03 — storage policy checkpoint

- Verified project-owned transient transfer/scanner files removed; protected legacy application, historical recovery archive and unique local work retained. Restricted audit retained off the public repository.
- Added staging-only two-known-good-release retention, shared deployment/backup/rollback lock, durable GitHub artifact checksum and restoration evidence gate, private audit, safe dry-run, and deployment hook. Synthetic maintenance tests exercise ten scenarios; no real staging release eligible.
- Removed automatic count-based backup expiration; restore-check now fails on failed restore and avoids duplicate scratch creation. Updated hermetic failure assertion; full Central CI tests pending.
- Preserve Central CI-only builds and published canonical GitHub recovery assets. Central CI Node/PostgreSQL enrollment, resource admission, off-server recovery proof, exact-head regression, native builds, OCR, financial correction workflow and licensing remain open. Do not use the historical fork release. See docs/VPS_STORAGE_POLICY.md.

**Policy (owner mandate):** The sole authorized repository is `christianagbotah/idepot`. Continue owner-side PR #20, branch `review/phase6-deploy-20261130`; preserve all prior history, no force pushes or replacement repositories. The historical fork is read-only history; no development, PRs, commits, releases or deployments from it. Lightworld Central CI/CD (https://ci.lightworldtech.com) is the sole authorized build channel. GitHub-hosted Actions were disabled and verified at the canonical repository level on 2026-12-02. Historical CI records below are evidence only, not instructions to run GitHub Actions.

| Priority | Task | State / gate |
|---|---|---|
| P0 | Canonical access and PR #20 | Verified owner read/write/admin; previous head `9f46d925de2ba9e12c32a94b14d3dab5b22dd04b`; preserve open draft |
| P0 | Reconcile owner main financial correction | Canonical merge `e65a373` incorporated `09898be74dad744f94bdc28f7cb3954aa9c0addd` as a parent, retain all five approved discounted-return/reversal tests and Phase 6 business-date COGS logic; add delayed-recording regression. **Source review only; fresh execution pending** |
| P0 | Recover D008–D011 unpublished changes | D010 archive preserved (17 refs), latest D011 owner handoff restores `e034dd365a033d56e4d3beea33b1620e5ab02176`. Local bundle integrity checked; source preserved with original commits. Original incremental bundle transferred through the authorized source-intake directory, SHA-256 622d2521dc52dcd3a93fec63b345009064d65a71257082368caa4989ac61ba4a; restored and fsck passed. D011 integrated as a second parent of the canonical review candidate; exact-head tests remain pending. |
| P0 | Central CI onboarding | Portal HTTP 200; scheduler timer active. iDepot absent from project registry; current trusted profiles are Python-only. Require reviewed Node 24/npm workspace profile, isolated PG16/18 and MySQL fixtures, pinned offline dependencies, least privilege and resource reservations. No substitute hosted builds or unisolated VPS builds. |
| P0 | Exact-head verification | Unit, full integration, migrations/checksum rerun, schema parity, accounting reconciliation, tenant RLS and two-way authenticated CONNECT denial, deployment hermetic tests, audits, secret scan and reproducible runtime artifact. No merge until all pass. |
| P0 | PostgreSQL and runtime hardening | Integrated source for per-environment login and NOLOGIN group, cross-database CONNECT ACL, PG18 empty tenant GUC fix, migration numbering reconciliation, least privilege, no admin credentials in API/web. Full regression pending. |
| P0 | Settlement integrity | Integrated D011 source for five-leg AR/AP, dated exchanges, prevention of double settlement and linked reversals; complete append-only unwind and historical reconciliation; retain all earlier tests. |
| P1 | AI and document workflows | D010 reported combined evidence 331 unit/522 integration, 43 screenshots; D011 owner fixes unexecuted. Complete genuine OCR; verify integrated provider/tenant scope, durable request/token/spend budgets, deterministic financial answers, procurement restrictions and print workflow validation. |
| P1 | Native and hardware | Actual Windows/macOS/Android/iOS workflow builds on authorized compatible runners, signing separately; physical scanner/printer/drawer UAT; offline sync crash recovery. Linux central CI alone cannot certify all platforms. |
| P1 | Commercial readiness and UX | Licensing, plans, device activation, subscription administration, role workflows, Ghana currency/tax and wholesale/retail parity, browser E2E. |
| P2 | Staging and verified release | No historical fork release. New exact-SHA artifact only, runtime-only deploy, retain current + one verified rollback release. 2026-12-02 read-only VPS: 85% disk, ~49 GiB free, 0 available swap; central CI 0 admissible slots. Capacity and staging DNS/recovery gate pending. |
| P3 | Client migration and production | Authorized sanitized full data, reconciliation/accountant approval, UAT, restore rehearsal and owner-approved cutover. Never touch live legacy depot1 during review. |

**Next execution order:** complete central CI Node/PostgreSQL profile and iDepot project enrollment (see docs/ci/CENTRAL_CI_HANDOFF.md); exact-head full regression before any merge or release. Continue genuine OCR, append-only linked reversals, token/spend controls, native operational features, licensing and UI parity on the canonical PR #20 branch. Do not label any previously reported local tests as current-head CI evidence.

---

## Archived D008–D011 checkpoints (history only)

The following original records are preserved for evidence. Any former fork, parallel-branch, GitHub-hosted build, or deployment instructions are superseded by the current canonical mandate above.

## Owner-side execution checkpoint (2026-11-30, Round 010 — Directive 010 final verification & export)

| Workstream | Verified position | Release gate |
|---|---|---|
| Combined verification (§1) | Clean-room clone + `npm ci` at exact head `b1fa55e` on `test/combined-d010-20261130`: lint 0 errors · typecheck:clean 0 errors · production build · **unit 331/331 (21 files)** · **integration 522/522 (41 files, 7 batches, embedded PG 18.4)** · migrations 26/26 from-zero + idempotent rerun on real PG · audits both chains exit 0 · gitleaks 8.30.1 (pinned) 0 leaks. Reported ONLY from the combined branch run, never from per-workstream results | owner review |
| Real defects caught by combined gates | (1) D009 print wiring never passed full lint/typecheck (DI import disables + typecheck paths for print-templates/hardware — `bf60aab`); (2) newly published high/critical advisories in the Expo toolchain (tar/@xmldom/xmldom/cacache via @expo/config) — root overrides + surgical 29-entry lockfile re-resolution; full regen drifted 690 entries and broke the pinned web tree, rejected (`621f0ae`+`5991ce4`); (3) both new intelligence dashboards crashed on load — `/warehouses` is a paged ListDto, not a bare array (the b609b7a class) — forecast + procurement pages fixed (`b1fa55e`) | fixed on branch |
| AI correctness & security (§2) | NEW 10-test `ai-security` suite: cross-tenant isolation on all four AI families, cashier 403 sweep across every intelligence endpoint, prompt-injection payload resistance (fixed intents only, no 500s, no leakage, no write footprint), failing-provider → deterministic fallback honestly labelled, working provider rephrases recorded in `ai_model_run`, empty-tenant honest states; plus assistant/forecast/alerts suites on real posted data | owner review |
| UI/UX verification (§3) | 43 screenshots on the REAL production build + compiled API + seeded demo database (150 backdated sales, 12 procure-to-pay cycles, 8 customers, 4 suppliers): 7 screens × 3 viewports (desktop/tablet/mobile) × 2 themes; light/dark verified pixel-level; KPI dashboards render from rebuilt watermarked snapshots — no hardcoded figures | owner review |
| Source preservation (§4–5) | `idepot-full-directive-010.bundle` (all D008/D009/D010 branches + combined verification branch, full history) + `git bundle verify` + clean-restore into a separate repository; single downloadable `idepot-directive-010-complete.zip` (bundle + SHA256SUMS + commit manifest + verification logs + test-result JSONs + integration inventories + screenshots + updated backlog + completion report; no credentials/deps/caches) | preserved |
| Continuous development (§6) | Outstanding unblocked work continues per the gates below; production infrastructure and the live legacy depot application untouched; no production-readiness claim until independent verification, staging and deployment gates pass | ongoing |

**Next unblocked tasks:** owner review/integration of the combined branch (or cherry-pick the four gate-fix commits onto the component branches); GitHub push/CI restoration to run the PG16 embedded gate on this exact head; owner signing credentials for native installers; staging VPS capacity gates unchanged (owner-gated).

---

## Owner-side execution checkpoint (2026-11-30, Round 009 — Directive 009)

| Workstream | Verified position | Release gate |
|---|---|---|
| Source preservation (P0) | ALL round-008 work exported as verified Git bundles + per-workstream incrementals + source ZIPs + commit manifest + SHA-256SUMS in `download/idepot-preservation-20261130/` (`git bundle verify` + clean-restore test passed; log included). GitHub push authentication still unavailable — owner confirmed the commits are not on GitHub | preserved |
| Test inventory (P1) | NO regression: baseline `9f46d92` re-run = **433/433** integration (32 files) on fresh PG 18.4; round-008 tip = **447/447** (+14 pg-role-isolation). "402" was the PR #19 CI count (146/402) carried into the report. Full per-file + per-case diff in `docs/testing/test-inventory-round009.md` | resolved |
| PostgreSQL security (P2) | tenant-context matrix suite (absent/empty/valid/invalid/mismatched + rollback + pool reuse + NULLIF invariant) 8/8; combined Phase 6+7a migration ordering 2/2 (from-zero + 0030-already-applied upgrade); **0023 fixed to NULLIF form on the AI branch (`5175009`) before any authoritative apply**; role-isolation suite 14/14 incl. compiled-bundle credential scan. Evidence: `docs/security/round009-pg-verification.md`. PG16 stays CI-gated (embedded PG16 job) once pushes resume | owner review |
| Document printing (P3) | 11 kinds served from authoritative services (`GET /print/:kind/:id`), per-kind domain permissions, reprint audit evidence (document.print/reprint in audit_event), configurable branding (tenant_setting `print.branding`), a4Page multi-page/long-name CSS, generic print view + 8 screens wired. print-endpoints e2e 8/8 on REAL posted documents (financial consistency asserted) | owner review |
| Phase 7b forecasting (P4) | Pure engine (`packages/domain/forecasting.ts`): SES / Croston-SBA / seasonal, empirical intervals, rolling-origin backtests (no leakage), MAE/WAPE/bias/coverage, baseline benchmarks, lead-time distributions, SS/ROP/EOQ, stockout/overstock probabilities, structured insufficient-data refusals. Advisory endpoint `GET /intelligence/demand-forecast` (intelligence:read) with ai_model_run telemetry; 16 engine tests + 3/3 e2e on real posted demand | owner review |
| Native apps (P5) | Desktop: `escpos_tcp_print`/`drawer_kick` Tauri commands (raw TCP transport; rendering stays in @idepot/hardware; drawer auth in the guarded adapter) + `bootHardwareBridge`. Mobile: buildable Expo managed workflow (app.json + expo ~52.0.0 pinned to expo-sqlite ^14 / RN 0.76.5). CI: unsigned Windows/macOS/Android/iOS artifact workflows with checksums; signing activates only with owner-configured secrets — blockers separated from engineering in the workflow headers | platform runners |
| Migration conflict | 0022 collision resolved by Phase 7a renumbering (0023-0025) + combined-ordering suite proves both apply orders; no applied-migration checksum touched | owner review |

**Next unblocked tasks:** owner review of the three workstream branches (ws1 → main; ws2 stacked on ws1; ws3 → phase-7/ai-intelligence); restore GitHub push/CI to run the PG16 embedded gate on migration 0030; owner signing credentials to convert the unsigned CI artifacts into signed installers; staging VPS capacity gates unchanged (owner-gated).

---

## Owner-side execution checkpoint (2026-11-30, Round 008)

| Workstream | Verified position | Release gate |
|---|---|---|
| Financial review 5852472160 | **Complete**: source-equivalent owner PR #19 CI run 46362523051 passed 146 unit / 402 integration / security; merged to main as `09898be74dad744f94bdc28f7cb3954aa9c0addd`; external PR #17 closed as duplicate | merged |
| Phase 6 prior corrections | z.ai fork PR #18 source tree mirrored exactly into owner draft PR #20; 13 hermetic packaging/deploy tests | **NOT MERGED** |
| Phase 6 new security review | initial 6107460957 found API ran as migration/table owner (RLS bypass). Owner PR #20 now separates app role credentials, blocks predictable production role password, removes privileged API/web env, removes NestJS admin pool and introduces **additive migration 0022 SECURITY DEFINER tenant lookups** | exact-head CI / code review needed |
| Phase 6 CI reproducibility | diagnostic CI identified tracked benchmark outputs plus Python schema `scripts/__pycache__/` dirtying build tree. Targeted clean-tree exclusions and .gitignore fix committed. Earlier run passed 432 of 433 integration tests; final test failure was cross-suite rotation of the global `idepot_app` password. RLS regression now uses `SET ROLE idepot_app` to avoid that race, and explicitly verifies tenant lookup functions. | latest run pending; never claim 433/433 until exact-head succeeds |
| Staging VPS | 2026-11-30 read-only: **83% disk, ~55GiB free**; **swap 3GiB/3GiB occupied**, RAM ~1.8GiB available, no staging DNS or install | blocked |
| Full-data client migration #9 | only schema/synthetic fixtures have been tested; authorized sanitized full-data dump and accountant sign-off not yet supplied | blocked |
| Native desktop/mobile | code/config foundation only; no verified Windows, macOS, iOS, Android binaries | platform builds pending |

**Next unblocked tasks:** finish PR #20 security/CI corrections; check migrations 0001–0022 from zero and their idempotent rerun, tenant login under a non-owner app role, 13 hermetic deploy tests, signed checksums and new off-VPS artifact. Audit cluster-global `idepot_app` password collisions before staging, and do not reuse the pre-security-fix archive from `dc0dfd3`. Preserve the legacy depot application and every co-hosted service.

---


## Historical execution checkpoint (2026-11-30, Round 007; superseded by Round 008)

| Item | State |
|---|---|
| HEAD under work | `phase-6/deploy-fixes` (from `phase-6/desktop-mobile-hardware` @ `8dd0c83`) |
| Review 5901466828 (PR #14) | **P0-1..P0-6 + P1 all corrected** at the current head; 13-test hermetic deployment suite added |
| Verification at HEAD | lint 0 errors · typecheck clean · build · **184 unit + 433 integration (32 files)** · migrations 0001–0021 from zero + idempotent rerun · migration smoke PASS 28/28 tables 0 checksum mismatches · schema parity 66/66 0 drift · gitleaks clean · npm audit within policy |
| PostgreSQL 18 compatibility | **433/433 integration on real PostgreSQL 18.6 GA** (apt-extracted binaries, external-server mode) + 21/21 migrations from zero; every standard run also passes on the embedded PostgreSQL 18.4 line |
| Staging release archive | Built + tested by the hermetic suite (packager → extract → migrations → seeder → API boot → web boot) |
| PR #17 (financial follow-up, `f031cd37`) | Open on `main`, mergeable; CI `action_required` — awaiting maintainer approval of the fork-contributor workflow run (GitHub-side gate, not fixable from here) |
| PR #14 | Owner PR; corrections delivered on a fork branch → PR targeting `phase-6/desktop-mobile-hardware`; awaiting owner merge decision |

## Now (owner-gated / CI-gated)

| # | Item | Gate |
|---|---|---|
| N1 | Approve CI workflow runs for PR #17 and the Phase 6 correction PR (fork contributions show `action_required` until a maintainer clicks approve) | maintainer, one click each |
| N2 | VPS staging execution: capacity gate still failing (33G free / 90% disk, swap exhausted, no staging DNS — 2026-11-14 inspection). Owner must free ≥20G, fix swap, create the `idepot-staging.lightworldtech.com` A record | owner + DNS control |
| N3 | Real-client migration rehearsal (issue #9): NO authorized sanitized full-data backup yet; accountant sign-off contract defined in `docs/migration/migration-reconciliation-strategy.md` | owner + accountant |
| N4 | VPS PostgreSQL is 18.1 (Nov 2024). Verified compatible; **recommend upgrading to the current 18.x minor** (security + stability fixes since 18.1) | owner, scheduled maintenance |
| N5 | Merge decisions: PR #15 (Phase 7a) and the Phase 6 branch after CI green | owner |

## Next (unblocked engineering)

| # | Item | Status |
|---|---|---|
| X1 | Phase 6 desktop/mobile/hardware workstreams (Tauri 2, React Native, offline SQLite, device pairing, barcode/printer/cash-drawer, print templates) — continue on the Phase 6 branch AFTER the deploy corrections merge | branch exists; native builds blocked on platform toolchains (see H1) |
| X2 | Automated E2E UAT workflows (`scripts/deploy/uat-smoke.ts` V2–V6) against a live staging instance | runnable only after N2 |
| X3 | Extend the hermetic deployment suite with a redeploy/zero-downtime flip scenario using a second real archive | design ready (needs two packaged SHAs) |
| X4 | Legacy MySQL→PG migration coverage: 10-area matrix documented below; expand synthetic fixtures for the 14 unmapped legacy tables (schema-only, low priority) | ongoing |

## Migration tooling coverage matrix (issue #9 — synthetic fixtures only until N3)

All migration jobs are idempotent, checksum-verified, resumable and
correction-aware (`docs/migration/migration-reconciliation-strategy.md`:
never silent repair, never copy known-bad figures, evidence-based
reconstruction, sign-off blocks go/no-go).

| Area | Legacy tables | PG target | Evidence |
|---|---|---|---|
| 1. Users, roles, branches, warehouses | `users`, `roles`, `branches`, `warehouses` | `app_user`, `role`, `branch`, `warehouse` | migration smoke 28/28 staged, checksum OK; `legacy_id_map` |
| 2. Products, categories, units, price lists | `items`, `categories`, `units`, `price_lists`, `price_list_items` | `product`, `category`, `unit`, `price_list`, `price_list_item` | smoke + quarantine (duplicate_barcode evidence) |
| 3. Customers and suppliers | `customers`, `suppliers` | `party` + roles | smoke; `migration/quarantine` |
| 4. Stock quantities, movements, opening balances | `opening_stock_count`, `stock`, `stock_movements` | `stock_item`, `stock_movement`, `opening_balance` | smoke; RLS + append-only guards integration tests |
| 5. Sales orders, quotations, invoices, waybills | `sales_orders`, `quotations`, `invoices`, `waybills` + items | `sales_order`, `quotation`, `invoice`, `document_item`, waybill documents | smoke; `legacy_id_map` preserves legacy document identifiers |
| 6. Receipts, payments, allocations, deposits | `receipts`, `payments`, `allocations`, `deposits` | `sale_payment`, `payment_allocation`, `deposit` | smoke; posting-coordinator integration tests |
| 7. Purchasing, GRNs, supplier liabilities | `purchasing`, `goods_received`, `accounts_payable` | `purchase_order`, `goods_receipt`, `ap_invoice` | smoke; purchasing-flows integration tests |
| 8. Chart of accounts, opening balances, journal evidence | `accounts`, `account_type`, `general_journal`, `opening_balances` | `account`, `journal_entry`, `journal_line` | smoke; GL reconciliation controls |
| 9. Returns, refunds, store credits | `sales_returns`, `sales_return_items`, `refund_transactions`, `store_credits`, `returns_audit_trail` | `return_order`, `credit_note`, `refund`, `store_credit` | smoke (dead legacy tables at 0 rows staged honestly); returns suites |
| 10. Historical references, auditability, legacy identifiers | all rows carry `legacy_id` + run registry | `legacy_id_map`, `audit_event`, `schema_migration` checksums | every smoke artifact: runId, sourceFingerprint, per-table counts, reconciliation records (16), quarantine (9) |

Never-synthesis proof: the poisoned-dump fixture test asserts the pipeline
quarantines instead of inventing rows (`legacyStoreCreditsFound` semantics).

## Honest platform limitations (Phase 6 native apps)

| # | Limit | Why | Path |
|---|---|---|---|
| H1 | Windows/macOS desktop builds and iOS/Android app packages are NOT produced in this environment | The build sandbox is Linux without Windows SDK, macOS notarization, or the Android/iOS toolchains; a source scaffold alone does not qualify as a native app (per the directive) and will not be claimed as one | Owner runs the Tauri/RN builds from the committed configs on a machine with the toolchains; the shared engine packages (`packages/offline-engine`, `packages/hardware`, `packages/print-templates`) are fully unit/integration tested here |

## History

- 2026-11-30 Round 008 (Directive 008): **PostgreSQL security hardening completed** (ADR-0005, branch `phase-6/pg-role-isolation-20261130`, head `d737a088aefe`, base = owner PR #20 `9f46d925`): environment-scoped login roles (`idepot_app_dev/staging/prod`) replace the cluster-global password mutation; runner never touches the shared `idepot_app` credential; staging-deploy fail-closes on pre-008 URLs; deploy hermetic suite now boots the API on the real app-role credential chain (authenticated scram login, not SET ROLE); 14-test `pg-role-isolation` suite proves cross-env independence (`pg_authid.rolpassword` hashes byte-identical across environments' runner runs), escalation denials (schema/role/owner/BYPASSRLS), RLS enforcement for the authenticated app role, and SECURITY DEFINER resolver hardening (pinned search_path, PUBLIC revoked, no redefinition, no ACL widening via PG16 member-grant no-ops). **Migration 0030**: PG18 rollback-safe RLS (NULLIF wrapper on every tenant policy — PG18 leaves '' after rolled-back set_config, PG16 leaves NULL; verified on real PG 18.4; VPS runs 18.1). **Migration 0022 collision resolved on the unmerged AI branch**: Phase 7a migrations renumbered 0022-0024 → 0023-0025 (`db93e24`, `b681d9b`) per owner coordination instruction; no applied migration touched. Release `release-d737a088aefe.tar.gz` (sha256 5367f711…, PROVENANCE + SHA256SUMS sidecars) built from the verified commit — deployment remains owner-gated.
- 2026-11-30 Round 007: review 5901466828 corrections P0-1..P0-6 + P1; 13-test hermetic deployment suite (420→433 integration); staging role CREATEROLE; monorepo standalone web path; pg workspace-dep closure in the packager; external-server test mode uses the app role (PG 18 GA verification enabler); PG 18.6 GA full-suite PASS; runbook rewritten to the corrected flow.
- 2026-11-14 Phase 6 PR #14 review round: six deployment-blocking defects recorded by the owner (review 5901466828).
- 2026-11-12 Phase 5 merged into main (squash 776d2eb); Phase 6 gate docs (0c7d665).

## Owner intake checkpoint — 2026-11-30 (after Directive 010)

- Recovered combined head `ad1ecb9`; all original source ZIP checksums and bundle integrity validated.
- Prepared candidate-only database CONNECT ACL, persistent assistant request quota (0031), fail-closed OCR, financial AI RBAC, and Node 24 native CI corrections; see `docs/security/owner-d010-intake.md`.
- Static syntax/YAML/whitespace gates passed; full npm install and execution blocked in isolated environment. No claim of independent tests on the new head.
- P0: publish source using authenticated development Git transport, reconcile owner main `09898be` (preserve PR #19 financial tests and COGS logic), run complete independent CI; no merge/staging until verified.
- P1: actual vision/OCR, provider answer fidelity, token/cost budget, quota retention, PG16/18 and live hardware/native builds; P2: staging and UAT, authorized migration reconciliation. Production depot1 untouched.

## Owner review checkpoint — 2026-12-01

- Parent `855bbd5`: owner hardening source bundle recovered and checksums/Git integrity checked.
- New candidate changes: shared current-posted AR loader includes payments, deposit applications, credit-note AR amounts, store-credit redemptions and exchange settlements; financial collections/forecast inflows and assistant debt answers use it. AP invoice forecast includes linked debit/credit notes and supplier advance applications; payment lag samples require fully cash-settled invoices; cash evidence uses GL mappings and dated journals. These are advisory snapshots, not certification of historical statements or full accounting balances.
- Reconciliation suggestions use remaining unapplied receipt value (net linked consumed deposits) and refuse unidentified cross-party matching. Regression: ₵40 receipt with ₵30 allocated must expose ₵10; fully used deposit must disappear.
- Procurement alert catalog, list, direct detail, feedback, run ledger and assistant summary use a shared rule allowlist. Full alert evidence requires `financial-report:read` as well as endpoint intelligence permissions.
- Deterministic assistant answers cannot be overwritten by unverified provider output. External text rephrase calls are disabled by default; `IDEPOT_AI_SHADOW_REPHRASE=1` is evaluation-only and requires explicit operator consent/data-transfer review and spend policy before enabling. OCR remains text-only until actual image extraction is implemented.
- Static TS/TSX syntax checks (13 files), strict standalone typecheck of 2 pure domain modules, 7 direct domain assertions and 6 direct RBAC assertions passed. New real-DB tests added/extended but **not run**: npm clean install still ENOTCACHED and Node 24 unavailable here. The previous 331/522 evidence is not evidence for this candidate.
- Read-only VPS capacity check: root 90% (32 GiB free), 6,890 MiB available RAM, swap 3,059/3,071 MiB used; staging DNS lookup returned no IPv4 output. No production changes.
- P0 still OPEN: import exact owner main `09898be`, retain its PR #19 accounting test extension, and resolve dated COGS semantics. Additional audit finding: current official customer-balance query omits credit notes/store credits/exchange, historical AR and statements omit exchange credits, AP forecast still excludes standalone notes. Review all reversal guards and reconcile with GL under full real-DB tests; do not certify financial parity on the basis of AI snapshot changes. Publish reviewed source via authenticated dev Git transport and exact-head CI. No stage/merge until gates pass.
- P1 OPEN: real OCR, durable token/spend budgets and retention, provider privacy/fidelity, native builds and physical hardware. P2 staging capacity/DNS and UAT; P3 authorized client migration. No changes to legacy depot1.

## Owner review checkpoint — 2026-12-01 (settlement consistency)

- Parent `a50915e`; owner package SHA256 manifest verified before restoration.
- Candidate corrections: current customer receivable now subtracts all five settlement legs; store-credit redemption includes existing credit-note and exchange settlements in due guard; dated exchange entitlement included in customer statement, AR aging, KPI, daily credit-sales and GL AR reconciliation. Full invoice reversal fails closed for linked store-credit redemptions or replacement exchanges until a supported append-only unwind exists. No database migration in this checkpoint.
- Regression scenarios extend returns-flow tests (credit-note-settled invoice refuses further redemption; exchange invoice/current balance/statement/aging/GL tie; linked reversals refused) and historical AR fixture (current balance after redemption/payment). Eight changed TypeScript files parse with zero diagnostics; git diff --check clean. These tests were not executed against PostgreSQL; no full typecheck/build/CI claim.
- P0: integrate exact owner main `09898be` and preserve both accounting test extensions and COGS control semantics. Verify settlement dates for backdated exchanges, reversal statement closing balance and statement row-limit completeness, all settlement mixes, concurrent redemption/return/reversal, and PG16/18 full regression; no financial approval until proven. Unsupported linked reversal requires an explicitly designed append-only correction workflow, not an unsafe bypass.
- z.ai handoff: restore this owner checkpoint first; run full exact-head gates, complete actual image OCR, durable token/spend quotas, native workflows and platform builds, and licensing/tenant entitlements without duplicate development. Preserve source bundles after each verified milestone until authenticated Git transport is restored. No production changes.
