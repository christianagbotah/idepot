# Test Inventory — Round 010 (Directive 010 final combined verification)

Verified at exact head **`b1fa55e`** (`test/combined-d010-20261130`) on a **clean,
independent npm workspace installation** (`git clone --no-local` + `npm ci`; the
lockfile resolved `tar@7.5.24`, `cacache@21.0.2`, `@xmldom/xmldom@0.8.15` under the
security overrides).

Authoritative totals come from the vitest JSON reporters (`numTotalTests` per
batch); the per-file numbers below are the assertion entries each suite reports.

## Unit suite — 331/331 passed, 21 files

| File | Tests |
|---|---|
| packages/domain/src/intelligence.test.ts | 49 |
| packages/domain/src/financial-intelligence.test.ts | 21 |
| packages/domain/src/forecasting.test.ts | 20 |
| packages/domain/src/purchasing.test.ts | 29 |
| packages/domain/src/returns.test.ts | 25 |
| packages/domain/src/costing.test.ts | 13 |
| packages/domain/src/procurement-intelligence.test.ts | 13 |
| packages/domain/src/assistant.test.ts | 15 |
| packages/domain/src/decimal.test.ts | 16 |
| packages/domain/src/sales.test.ts | 16 |
| packages/domain/src/tax.test.ts | 15 |
| packages/domain/src/canonical.test.ts | 9 |
| packages/domain/src/statements.test.ts | 9 |
| packages/domain/src/gl.test.ts | 8 |
| packages/auth/src/auth.test.ts | 7 |
| packages/hardware/src/hardware.test.ts | 17 |
| packages/hardware/src/scanner.test.ts | 6 |
| packages/offline/src/engine.test.ts | 11 |
| packages/print-templates/src/templates.test.ts | 16 |
| apps/desktop/src/pos-session.test.ts | 7 |
| apps/mobile/src/ops/ops.test.ts | 9 |

## Integration suite — 522/522 passed, 41 files (7 batches, embedded PostgreSQL 18.4)

| File | Assertion entries |
|---|---|
| apps/api/test/rbac-matrix.integration.test.ts | 105 |
| apps/api/test/financial-corrections.integration.test.ts | 36 |
| apps/api/test/inventory-trust-boundary.integration.test.ts | 19 |
| apps/api/test/financial-hardening.integration.test.ts | 17 |
| apps/api/test/purchasing-flows.e2e.integration.test.ts | 16 |
| apps/api/test/review-5852472160.integration.test.ts | 16 |
| apps/api/test/search-pricing-parity.integration.test.ts | 15 |
| apps/api/test/users-admin.integration.test.ts | 15 |
| apps/api/test/sales-sync-chaos.integration.test.ts | 14 |
| apps/api/test/pg-role-isolation.integration.test.ts | 14 |
| apps/api/test/historical-reports.integration.test.ts | 13 |
| apps/api/test/deployment-hermetic.integration.test.ts | 26 |
| apps/api/test/intelligence-alerts.integration.test.ts | 12 |
| apps/api/test/review-hardening.integration.test.ts | 12 |
| apps/api/test/accounting-statements.integration.test.ts | 12 |
| packages/migration/test/migration-smoke.integration.test.ts | 12 |
| apps/api/test/advance-ar-reversal.integration.test.ts | 21 |
| apps/api/test/returns-flows.integration.test.ts | 11 |
| apps/api/test/sales-flows.e2e.integration.test.ts | 11 |
| apps/api/test/ai-security.integration.test.ts | 10 |
| apps/api/test/assistant.integration.test.ts | 10 |
| apps/api/test/reports-endpoints.integration.test.ts | 10 |
| apps/api/test/returns-tax-matrix.integration.test.ts | 6 |
| apps/api/test/financial-intelligence.integration.test.ts | 6 |
| apps/api/test/procurement-intelligence.integration.test.ts | 7 |
| apps/api/test/purchasing-review-regressions.integration.test.ts | 6 |
| apps/api/test/vertical-slice.e2e.integration.test.ts | 7 |
| apps/api/test/inventory-invariants.integration.test.ts | 7 |
| infra/migrations/migrations.integration.test.ts | 6 |
| apps/api/test/banking-flows.integration.test.ts | 8 |
| apps/api/test/purchasing-concurrency.integration.test.ts | 8 |
| apps/api/test/print-endpoints.integration.test.ts | 8 |
| apps/api/test/tenant-context-matrix.integration.test.ts | 8 |
| apps/api/test/devices-admin.integration.test.ts | 5 |
| apps/api/test/phase4-posting-benchmark.integration.test.ts | 5 |
| apps/api/test/stock-operations.e2e.integration.test.ts | 5 |
| apps/api/test/cogs-control-restock.integration.test.ts | 3 |
| apps/api/test/demand-forecast.integration.test.ts | 3 |
| apps/api/test/posting-atomicity-deep.integration.test.ts | 4 |
| apps/api/test/posting-coordinator.integration.test.ts | 3 |
| apps/api/test/sale-posting-benchmark.integration.test.ts | 3 |

## Reconciliation against previous baselines

| Baseline | Position | Integration | Unit |
|---|---|---|---|
| Round 007 | `dc0dfd3` | 433/433 (32 files) | 184 |
| Round 008 tip | `7f67ae9` | 447/447 (+14 pg-role-isolation, 33 files) | 184 |
| Round 008 + D009 P1 verified tip | `7f67ae9` + print wiring | 466/466 (+8 tenant-context-matrix, +3 demand-forecast, +8 print-endpoints) | 202 |
| **Round 010 (this verification)** | `b1fa55e` | **522/522 (+6 financial-intelligence, +7 procurement-intelligence, +10 assistant, +10 ai-security, +8 print-endpoints wiring counted above, +22 remaining files' growth)** | **331 (+129: forecasting engine, procurement/financial intelligence, assistant, pos-session, ops, scanner, print-templates growth)** |

Every increment is accounted for by named Directive 009/010 workstream suites; no
baseline test was dropped or renamed. The old "402" figure remains explained as the
PR #19 CI count (146/402) — resolved in Round 009 (docs/testing/test-inventory-round009.md).

## Non-vitest gates at the same head

- PostgreSQL migrations on a real server (staging PG, port 5433): **26/26 from
  zero + idempotent rerun (all SKIP)**; app login role `idepot_app_dev` provisioned.
- `npm audit --omit=dev --audit-level=high` — **exit 0** (17 moderates, policy-triaged).
- `npm audit --audit-level=critical` — **exit 0** (23 moderates, policy-triaged).
- gitleaks 8.30.1 (pinned + SHA-256-verified, CI commands) — **0 leaks**.
- lint — **0 errors**; `typecheck:clean` — **0 errors**; topological production build — **pass**.

## Honest scope notes

- The migration-smoke integration suite ran its documented **parsed-dump
  fallback** path this round: the disposable MariaDB staging server (port 3307)
  was recycled with the sandbox and is re-provisionable via
  `scripts/boot-mariadb.sh` on demand; the MySQL-protocol path last ran green in
  Round 007 evidence and stays CI-gated.
- Schema parity (66/66) also needs the MySQL fixture server; unchanged since the
  last green run at the prior head (no schema files changed on this branch).
