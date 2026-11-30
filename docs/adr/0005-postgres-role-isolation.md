# ADR-0005: PostgreSQL environment-scoped role isolation

- **Status:** Accepted (Round 008, 2026-11-30)
- **Deciders:** iDepot engineering (z.ai agent), per owner review follow-up on PR #20
  (CI run `46367768423` verified the prior hardening; this ADR closes the
  remaining owner-named blocker: *"infra/migrations/runner.ts still
  creates/alters cluster-global idepot_app credentials. Before staging, prove a
  dedicated PostgreSQL cluster/role isolation design or implement isolated
  login roles without weakening the existing grants."*)
- **Supersedes:** the runner's pre-008 `ensureRoleSql()` behaviour
  (`ALTER ROLE idepot_app LOGIN PASSWORD ...` on every migration run)
- **Evidence:** `apps/api/test/pg-role-isolation.integration.test.ts` (14 tests)
  + updated `apps/api/test/deployment-hermetic.integration.test.ts`

## Context

The VPS hosts **one PostgreSQL cluster** that will carry several iDepot
environments (staging now, production later) alongside other hosted
applications. The pre-008 migration runner bootstrapped a single cluster-global
`idepot_app` LOGIN role and rewrote its password on **every** migration run.
Consequences:

1. **Cross-environment collision** — a production deploy invalidated staging's
   runtime credentials and vice versa (last writer wins).
2. **Parallel-fixture race** — CI fixtures sharing one cluster rotated the same
   global password concurrently (the owner-diagnosed 432/433 run).
3. **Over-broad shared credential** — every environment shared one runtime
   identity, so per-environment revocation/audit was impossible.

The tenant RLS policies (migration `0001_foundation.sql`) have no `TO` clause
(`TO PUBLIC`) and the table grants target `idepot_app`; this design is correct
and **must not be rewritten** (applied migrations are immutable).

## Decision

Two-layer role topology, provisioned idempotently by the migration runner —
**no applied migration is modified**:

| Layer | Role | Properties |
|---|---|---|
| Grant target (cluster-wide group) | `idepot_app` | **NOLOGIN** on clusters the runner creates it on; owns nothing; the only grant target used by migrations; **the runner never writes its password** |
| Runtime login (per environment) | `idepot_app_dev` / `idepot_app_staging` / `idepot_app_prod` (or explicit `IDEPOT_APP_ROLE_NAME`) | LOGIN with its own password; **member of `idepot_app`** so it inherits every migration grant; provisioned/rotated ONLY by its own environment's runner |

Key rules enforced in `infra/migrations/runner.ts`:

- `resolveAppLoginRole()` derives the login-role name from `NODE_ENV` (or the
  explicit override), validates it against `^[a-z][a-z0-9_]{0,62}$` (it is
  interpolated into `CREATE ROLE` DDL), refuses the cluster-global
  `idepot_app` itself, and refuses `idepot_app_dev` under
  `NODE_ENV=production`.
- No login role is provisioned at all unless an app password is supplied —
  pure CI/fixture migration runs manage their own roles.
- Re-provisioning converges: a role created concurrently by a parallel runner
  (shared CI cluster) falls through to the ALTER path; both writers converge
  on the same configured value for **their own** environment only.
- Legacy clusters where `idepot_app` still exists as LOGIN are left untouched
  (no breakage) and reported once on stderr with the migration path.
- `GRANT idepot_app TO <login>` requires ADMIN OPTION on the group role: fresh
  clusters get this implicitly (the migration role created the group role);
  otherwise the runner fails with the exact remediation statement.
- PG16+ CREATEROLE semantics are respected throughout (creator-implicit ADMIN,
  no superuser attribute propagation).

Deploy tooling (`scripts/deploy/lib.sh`, `staging-deploy.sh`):

- `IDEPOT_APP_LOGIN_ROLE` (default `idepot_app_staging`) drives the runner env,
  the `.env.api` / `.env.seed` URL prefixes, and the fail-closed redeploy
  guards. Pre-008 env files carrying the cluster-global `idepot_app` URL are
  **refused** so operators rotate to the isolated credential.
- The API/web env files still never carry the migration-owner URL; the web
  bundle never carries any DB credential (owner hardening, PR #20).

## PG18 rollback-safety companion fix (migration `0030_pg18_rollback_safe_rls.sql`)

While proving real authenticated logins on the project's PostgreSQL 18.x target
(the VPS runs 18.1), the role-isolation suite found a version-behaviour change:
**PostgreSQL 16** reverts a rolled-back transaction-local `set_config()` to the
UNSET state (`current_setting(..., true)` → NULL → RLS filters all rows), while
**PostgreSQL 18** leaves `''` behind — and the bare
`current_setting('app.tenant_id', true)::uuid` predicate then ERRORS on the
next uncontexted query of that session instead of returning zero rows.

Migration `0030` re-creates every policy whose expression casts
`current_setting('app.tenant_id', true)` to uuid with a rollback-safe
`NULLIF(current_setting('app.tenant_id', true), '')::uuid` wrapper. Semantics
are identical on both versions ("no context → see nothing"); the migration is
additive, idempotent, and numbered **0030** to leave 0023–0029 unused on this
line for the coordinated Phase 7a migrations (0023–0025 after the Round 008
renumbering).

## Consequences

**Positive**

- Two environments sharing one cluster can never overwrite each other's
  credentials; rotation is per-environment.
- Real authenticated logins as the non-owner role are testable end-to-end
  (hermetic suite now boots the API on the exact deployed credential chain).
- Privilege model unchanged for migrations (grants still target `idepot_app`),
  so no applied migration is invalidated.
- Parallel CI fixtures no longer race on any password.
- PG16 and PG18 behave identically for tenant RLS context handling.

**Negative / limits (honest)**

- Cluster-level role isolation does not forbid a compromised staging login
  from *connecting* to a production database on the same cluster; tenant data
  there stays RLS-protected (no context → no rows), but full network-level
  isolation requires either per-environment `pg_hba.conf` rules
  (`host <db> <env-role> … scram-sha-256`) — documented in the staging runbook
  as an owner-side hardening step — or a dedicated cluster for production.
- Legacy `idepot_app` LOGIN sessions on pre-008 clusters keep working until
  the operator converges them to the env-scoped roles.

## Verification (Round 008 evidence)

- `pg-role-isolation.integration.test.ts` — 14/14 PASS on PostgreSQL 18.4
  (scram-sha-256 authenticated logins, NOT superuser `SET ROLE` stand-ins):
  - independent per-env passwords (cross-password logins rejected);
  - re-running env A leaves env B's credential hash and the shared group
    role's hash byte-identical (`pg_authid.rolpassword` comparison);
  - concurrent interleave of both environments;
  - app role: no superuser/CREATEROLE/CREATEDB/BYPASSRLS, owns no relations;
  - schema/role/owner escalation attempts all denied;
  - RLS enforced for the authenticated login (no context → 0 rows; cross-tenant
    write → RLS violation; tenant table invisible without context);
  - SECURITY DEFINER resolvers: pinned `search_path`, PUBLIC revoked (probe
    role proof), no redefine/owner/drop by the app role, grant attempts produce
    no ACL widening;
  - production guards refuse fallback credentials and unsafe role names;
  - compiled API bundle contains no privileged admin-pool env references.
- Full unit + integration suites re-run green on the same cluster (see
  `docs/STATUS.md` Round 008 entry for the exact counts).
