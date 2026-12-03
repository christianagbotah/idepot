# Round 009 — Integration Test Inventory Reconciliation (Directive 009 Priority 1)

Date: 2026-11-30
Comparison: owner Phase 6 baseline `9f46d925de2ba9e12c32a94b14d3dab5b22dd04b` (PR #20 head, on GitHub)
vs round-008 tip `76e9b1fe41d6dec21ace38647bb746fb2eef231c` (`phase-6/pg-role-isolation-20261130`).

## Verdict

**No regression exists.** The previously reported figure of "402 integration tests" was a
stale carry-over, not a measured count of the round-008 tree. Fresh, fully provisioned runs
of both commits prove coverage INCREASED:

| Run | Integration files | Integration tests | Passed | Skipped | Failed |
|---|---|---|---|---|---|
| Baseline `9f46d92` (owner PR #20 head) | 32 | **433** | 433 | 0 | 0 |
| Round-008 tip `76e9b1f` | 33 | **447** | 447 | 0 | 0 |
| **Delta** | +1 file | **+14** | +14 | 0 | 0 |

The +14 is exactly the new `apps/api/test/pg-role-isolation.integration.test.ts`
suite (ADR-0005 role isolation, migration 0030). Every other file has an
IDENTICAL case count, and a case-name-level diff across all 32 common files is
EMPTY — no test was removed, renamed, consolidated, skipped or excluded.
Unit suite unchanged: 184/184 at the tip (13 files, 0 skipped).

## How the runs were produced (evidence)

- Harness: `packages/testing/src/test-postgres.ts` embedded PostgreSQL 18.4
  (real `initdb` into a fresh scratch dir per run, password-authenticated roles,
  SCRAM for the role-isolation logins) — i.e. "a fresh PostgreSQL instance with
  password authentication" for every batch.
- Reporter: `vitest --reporter=json`; per-test case lists extracted from
  `testResults[].assertionResults[]` and diffed by name.
- Baseline run needed `npm run build` first because the 13-test hermetic
  deployment suite refuses to run without `apps/api/dist/main.js` (fail-fast
  guard, by design). First baseline attempt therefore SKIPPED those 13; after
  building, the suite ran 13/13. This guard is the same mechanism that made the
  previous round's worktree-based run undercount.
- Raw artifacts: `runtime-inventory.json` (per-file and per-case lists for both
  commits), batch logs `int-*.log` (preserved in the Directive 009
  preservation package).

## Where "402" came from (root cause)

The round-008 report mixed figures from different sources: 402 is the
integration count recorded by the *owner* CI run of financial review PR #19
(`46362523051`, 146 unit / 402 integration — Round 007 row of
`docs/EXECUTION_BACKLOG.md`), i.e. a count from the pre-Phase-6-security tree.
A worktree-based local run on the Phase 7 AI continuation branch (which does
not contain the role-isolation suite and had no build output, skipping the
hermetic suite) also undercounts. Neither number describes the round-008 tip.
The correct tip numbers are 184 unit + 447 integration, all passing.

## Per-file inventory

| File | Baseline | Tip | Delta |
|---|---|---|---|
| accounting-statements.integration.test.ts | 12 | 12 | 0 |
| advance-ar-reversal.integration.test.ts | 21 | 21 | 0 |
| banking-flows.integration.test.ts | 8 | 8 | 0 |
| cogs-control-restock.integration.test.ts | 3 | 3 | 0 |
| deployment-hermetic.integration.test.ts | 13 | 13 | 0 |
| devices-admin.integration.test.ts | 5 | 5 | 0 |
| financial-corrections.integration.test.ts | 36 | 36 | 0 |
| financial-hardening.integration.test.ts | 17 | 17 | 0 |
| historical-reports.integration.test.ts | 13 | 13 | 0 |
| inventory-invariants.integration.test.ts | 7 | 7 | 0 |
| inventory-trust-boundary.integration.test.ts | 19 | 19 | 0 |
| **pg-role-isolation.integration.test.ts** | — | **14** | **new** |
| phase4-posting-benchmark.integration.test.ts | 5 | 5 | 0 |
| posting-atomicity-deep.integration.test.ts | 4 | 4 | 0 |
| posting-coordinator.integration.test.ts | 3 | 3 | 0 |
| purchasing-concurrency.integration.test.ts | 8 | 8 | 0 |
| purchasing-flows.e2e.integration.test.ts | 16 | 16 | 0 |
| purchasing-review-regressions.integration.test.ts | 6 | 6 | 0 |
| rbac-matrix.integration.test.ts | 94 | 94 | 0 |
| reports-endpoints.integration.test.ts | 10 | 10 | 0 |
| returns-flows.integration.test.ts | 11 | 11 | 0 |
| returns-tax-matrix.integration.test.ts | 6 | 6 | 0 |
| review-5852472160.integration.test.ts | 16 | 16 | 0 |
| review-hardening.integration.test.ts | 12 | 12 | 0 |
| sale-posting-benchmark.integration.test.ts | 3 | 3 | 0 |
| sales-flows.e2e.integration.test.ts | 11 | 11 | 0 |
| sales-sync-chaos.integration.test.ts | 14 | 14 | 0 |
| search-pricing-parity.integration.test.ts | 15 | 15 | 0 |
| stock-operations.e2e.integration.test.ts | 5 | 5 | 0 |
| users-admin.integration.test.ts | 15 | 15 | 0 |
| vertical-slice.e2e.integration.test.ts | 7 | 7 | 0 |
| infra/migrations/migrations.integration.test.ts | 6 | 6 | 0 |
| packages/migration/test/migration-smoke.integration.test.ts | 12 | 12 | 0 |
| **Total** | **433** | **447** | **+14** |

## Skipped / excluded accounting

- Skipped tests at tip: **0** (`numSkippedTests` 0; no `it.skip`/`describe.skip`/`todo` in any file).
- Tests excluded from execution: **0** (no env-gated skip guards found; the only
  runtime gate is the hermetic suite's build-output fail-fast, which was satisfied
  by building before the run).
- Renamed or consolidated tests: **0** (no removed files; case-name diff empty).
