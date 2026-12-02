# iDepot Next Generation — Execution Backlog & Persistent Checkpoint

Living document. Every entry carries status, evidence and the gate that owns it.
Updated at each execution round; superseded entries move to the history log at
the bottom. The authoritative phase plan remains `docs/ROADMAP.md`; this file
tracks EXECUTION state, not intent.

---

## Current canonical execution checkpoint — 2026-12-02

**Policy (owner mandate):** The sole authorized repository is `christianagbotah/idepot`. Continue owner-side PR #20, branch `review/phase6-deploy-20261130`; preserve all prior history, no force pushes or replacement repositories. The historical fork is read-only history; no development, PRs, commits, releases or deployments from it. Lightworld Central CI/CD (https://ci.lightworldtech.com) is the sole authorized build channel. GitHub-hosted Actions were disabled and verified at the canonical repository level on 2026-12-02. Historical CI records below are evidence only, not instructions to run GitHub Actions.

| Priority | Task | State / gate |
|---|---|---|
| P0 | Canonical access and PR #20 | Verified owner read/write/admin; previous head `9f46d925de2ba9e12c32a94b14d3dab5b22dd04b`; preserve open draft |
| P0 | Reconcile owner main financial correction | Merge `09898be74dad744f94bdc28f7cb3954aa9c0addd` as a parent, retain all five approved discounted-return/reversal tests and Phase 6 business-date COGS logic; add delayed-recording regression. **Source review only; fresh execution pending** |
| P0 | Recover D008–D011 unpublished changes | D010 archive preserved (17 refs), latest D011 owner handoff restores `e034dd365a033d56e4d3beea33b1620e5ab02176`. Local bundle integrity checked; not yet in canonical repository. Import original history, merge from current PR #20 without overwriting the main accounting correction; no force pushes. Sandbox git transport cannot resolve GitHub. An authenticated transfer of the bundle to the approved source intake is required. |
| P0 | Central CI onboarding | Portal HTTP 200; scheduler timer active. iDepot absent from project registry; current trusted profiles are Python-only. Require reviewed Node 24/npm workspace profile, isolated PG16/18 and MySQL fixtures, pinned offline dependencies, least privilege and resource reservations. No substitute hosted builds or unisolated VPS builds. |
| P0 | Exact-head verification | Unit, full integration, migrations/checksum rerun, schema parity, accounting reconciliation, tenant RLS and two-way authenticated CONNECT denial, deployment hermetic tests, audits, secret scan and reproducible runtime artifact. No merge until all pass. |
| P0 | PostgreSQL and runtime hardening | Integrate preserved per-environment login and NOLOGIN group, cross-database CONNECT ACL, PG18 empty tenant GUC fix, migration numbering reconciliation, least privilege, no admin credentials in API/web. Full regression pending. |
| P0 | Settlement integrity | Integrate D011 five-leg AR/AP, dated exchanges, prevention of double settlement and linked reversals; complete append-only unwind and historical reconciliation; retain all earlier tests. |
| P1 | AI and document workflows | D010 reported combined evidence 331 unit/522 integration, 43 screenshots; D011 owner fixes unexecuted. Integrate genuine OCR, provider/tenant scope, durable request/token/spend budgets, deterministic financial answers, procurement restrictions and print workflow validation. |
| P1 | Native and hardware | Actual Windows/macOS/Android/iOS workflow builds on authorized compatible runners, signing separately; physical scanner/printer/drawer UAT; offline sync crash recovery. Linux central CI alone cannot certify all platforms. |
| P1 | Commercial readiness and UX | Licensing, plans, device activation, subscription administration, role workflows, Ghana currency/tax and wholesale/retail parity, browser E2E. |
| P2 | Staging and verified release | No historical fork release. New exact-SHA artifact only, runtime-only deploy, retain current + one verified rollback release. 2026-12-02 read-only VPS: 85% disk, ~49 GiB free, 0 available swap; central CI 0 admissible slots. Capacity and staging DNS/recovery gate pending. |
| P3 | Client migration and production | Authorized sanitized full data, reconciliation/accountant approval, UAT, restore rehearsal and owner-approved cutover. Never touch live legacy depot1 during review. |

**Next execution order:** transfer and restore the D011 bundle into the canonical review history; resolve source/migration conflicts and preserve tests. In parallel, central CI administrator must add a security-reviewed Node/PostgreSQL profile and iDepot project enrollment. Verify the exact candidate before any release or merge. Do not label any previously reported local tests as current-head CI evidence.

---

## Historical owner-side execution checkpoint (2026-11-30, Round 008; superseded by current policy above)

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

- 2026-11-30 Round 007: review 5901466828 corrections P0-1..P0-6 + P1; 13-test hermetic deployment suite (420→433 integration); staging role CREATEROLE; monorepo standalone web path; pg workspace-dep closure in the packager; external-server test mode uses the app role (PG 18 GA verification enabler); PG 18.6 GA full-suite PASS; runbook rewritten to the corrected flow.
- 2026-11-14 Phase 6 PR #14 review round: six deployment-blocking defects recorded by the owner (review 5901466828).
- 2026-11-12 Phase 5 merged into main (squash 776d2eb); Phase 6 gate docs (0c7d665).
