# Round 009 — PostgreSQL Security Verification (Directive 009 Priority 2)

Date: 2026-11-30
Branch under review: `phase-6/pg-role-isolation-20261130` @ `b67b022` (+ AI continuation `5175009`)

## Verdict

The environment-specific role architecture (ADR-0005) satisfies every owner
requirement, verified by real tests on a fresh PostgreSQL 18.4 cluster with
scram-sha-256 password authentication. Two new suites close the remaining
gaps the owner listed: the tenant-context matrix (absent / empty / valid /
invalid / mismatched context, transaction rollback, connection-pool reuse)
and the combined Phase 6 + Phase 7a migration-ordering suite.

## Findings and fixes

### Fixed: Phase 7a migration 0023 reintroduced the bare tenant predicate

`0023_phase7a_intelligence.sql` (AI continuation branch) created the three
`ai_model_run` / `ai_alert` / `ai_feedback` policies with the bare
`current_setting('app.tenant_id', true)::uuid` predicate. On a FRESH combined
install, migration 0030 would have re-wrapped them; but on the UPGRADE path
where 0030 is already applied (Phase 6 merged first, Phase 7a later) they
would have stayed unwrapped — restoring the PostgreSQL 18 rollback-poisoning
hazard (`''` left behind a rolled-back `set_config` → cast error on the next
uncontexted query).

Fix `5175009` on `phase-7/ai-continuation-20261130`: 0023 now uses the
NULLIF form directly, exactly as the 0030 header mandates for future
migrations. 0023 has never been applied in any authoritative environment
(branch unmerged), so no applied checksum changes. No other migration was
touched; all applied-migration checksums remain byte-identical.

## Evidence

### Tenant-context matrix — new suite `apps/api/test/tenant-context-matrix.integration.test.ts` (8/8 passed)

Runs against a dedicated per-environment login role created by the migration
runner, using a REAL password login (SCRAM) — not SET ROLE:

| Case | Property pinned |
|---|---|
| ABSENT context | every tenant-isolated policy in the schema returns zero rows, no error |
| EMPTY-STRING context | the PG18 rollback poison value fails closed identically |
| INVALID (non-uuid) context | query errors (cast failure) — never silent data |
| VALID context | exactly that tenant's rows; `app_user` pinned 2 vs 1 per tenant |
| MISMATCHED context | cross-tenant INSERT rejected by the policy's WITH CHECK |
| TRANSACTION ROLLBACK | next uncontexted query on the same socket sees nothing (PG18 regression case) |
| CONNECTION-POOL REUSE | sockets leased after a rolled-back context stay fail-closed across repeated leases |
| SCHEMA INVARIANT | NO policy anywhere references `app.tenant_id` without the NULLIF wrapper — guards every future migration regardless of apply order |

### Combined Phase 6 + Phase 7a migration ordering — new suite (2/2 passed)

Throwaway verification branch `test/combined-phase6-phase7` (merge of the
role-isolation branch and the AI continuation branch, commit `58ea99f`):

- **From-zero combined install** — applies 0001…0021, 0022 (phase 6),
  0023-0025 (phase 7a), 0030 in filename order; full-stack rerun is
  `skipped-identical` for every file (idempotent).
- **Upgrade with 0030 already applied** — with 0023-0025 deferred, the
  phase-6 stack applies; restoring the Phase 7a files and re-running applies
  exactly the three new files (`applied`), while 0022/0030 report
  `skipped-identical`; the resulting schema passes the same bare-predicate
  scan (zero policies without the NULLIF wrapper).
- Also green in the combined tree: `pg-role-isolation` 14/14 (after build),
  `migrations.integration` 6/6 (from-zero + idempotent), `tenant-context-matrix` 8/8.
- No migration content was rewritten; `0030` remains additive.

### Role architecture checklist (existing suite `pg-role-isolation` 14/14)

| Owner requirement | Evidence |
|---|---|
| Existing installation upgrades from original LOGIN role topology | migration runner provisions env login roles idempotently; re-run is `skipped-identical` |
| Dedicated environment login credentials | `idepot_app_dev/staging/prod` derived names; per-suite roles authenticate independently |
| NOLOGIN group-role grants and membership security | membership test + "owns nothing" test |
| Two environments operating concurrently | interleaved-transaction test on one cluster |
| Independent credential rotation | rotating env A's password never rewrites env B or the group role |
| No cross-environment database access | cross-password logins rejected |
| Actual SCRAM-authenticated runtime connections | every suite logs in with password (not SET ROLE) |
| No privileged credentials in API/web runtime | runtime-DI removal tests + compiled-bundle scan |
| No RLS bypass / schema modification by the app role | `rolsuper/createrole/createdb/bypassrls` all false; DDL attempts rejected |
| Safe role provisioning under concurrent migrations | distinct per-environment role names; idempotent provisioning |
| SECURITY DEFINER ownership and permissions | pinned search_path, migration-role ownership, PUBLIC revoked, redefinition rejected |
| PostgreSQL 16 and 18 compatibility | 18.4 verified live in this round; PG16 semantics identical by construction (NULLIF form) and remains gated by the CI embedded-PG16 job once pushes resume |

## Notes

- The combined-worktree API build initially failed with TS2305 on
  `INTELLIGENCE_RULE_CATALOG` — diagnosed as the shared node_modules symlink
  resolving `@idepot/domain` to the main checkout, NOT a merge defect: the
  merged `packages/domain/src/intelligence.ts` and
  `packages/auth/src/permissions.ts` both retain the Phase 7a additions
  byte-for-byte.
- Test-run JSON artifacts are preserved in the Directive 009 package
  (`p2-*.json`).
