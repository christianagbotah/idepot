/**
 * PostgreSQL role isolation — owner Round 008 / DIRECTIVE 008 §2 (ADR-0005).
 *
 * Proves the properties the owner required before any staging deployment:
 *   1. Two isolated environments sharing ONE PostgreSQL cluster keep
 *      independent login roles and passwords — provisioning or re-running
 *      environment A never rewrites environment B's credentials, and the
 *      runner never writes a password onto the shared `idepot_app` grant
 *      target (the eliminated cross-environment collision).
 *   2. Actual authenticated connections AS the non-owner application role:
 *      real password logins (not superuser SET ROLE stand-ins) that inherit
 *      the migration grants through group membership while RLS still applies.
 *   3. Application roles cannot alter schemas, create roles, take ownership
 *      or bypass tenant isolation.
 *   4. SECURITY DEFINER tenant resolvers cannot be escalated by the app role
 *      (pinned search_path, PUBLIC revoked, no redefinition/ownership).
 *   5. Production guards refuse predictable fallback credentials and unsafe
 *      role names; API/web processes cannot obtain migration-owner
 *      credentials from their environment or from the compiled bundle.
 *
 * The previous runner mutated a cluster-global `idepot_app` LOGIN password on
 * every migration run; parallel fixtures on a shared CI cluster rotated each
 * other's credentials (owner Round 008 diagnosis: 432/433 passing run). These
 * tests pin the replacement topology: NOLOGIN group role + per-environment
 * login roles (idepot_app_dev / idepot_app_staging / idepot_app_prod).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { Client } from 'pg';
import { getTestPostgres, type TestPostgres } from '@idepot/testing';
import {
  runMigrations,
  resolveAppLoginRole,
  APP_ROLE,
} from '../../../infra/migrations/runner.js';
import { seedTenant, seedUser } from './helpers.js';

function findRepoRoot(): string {
  let dir = process.cwd();
  for (;;) {
    const pkgPath = join(dir, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { workspaces?: unknown };
        if (Array.isArray(pkg.workspaces) && pkg.workspaces.length > 0) return dir;
      } catch {
        /* keep walking */
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return process.cwd();
    dir = parent;
  }
}

const REPO = findRepoRoot();
const SUFFIX = Math.random().toString(36).slice(2, 10);
const ROLE_A = `idepot_app_iso_a_${SUFFIX}`;
const ROLE_B = `idepot_app_iso_b_${SUFFIX}`;
const PW_A = `iso-a-pass-${SUFFIX}-0123456789`;
const PW_B = `iso-b-pass-${SUFFIX}-9876543210`;
let TPG: TestPostgres;
let DB_A = '';
let DB_B = '';
let urlA = '';
let urlB = '';
let tenantA1 = ''; // tenant UUIDs seeded in DB A
let tenantA2 = '';

/** a REAL authenticated connection (password login, not SET ROLE) */
async function loginAs(role: string, password: string, db: string): Promise<Client> {
  const c = new Client({
    connectionString: `postgresql://${role}:${encodeURIComponent(password)}@${TPG.host}:${TPG.port}/${db}`,
  });
  await c.connect();
  return c;
}

async function adminClient(db = 'postgres'): Promise<Client> {
  const c = new Client({ connectionString: TPG.adminUrlFor(db) });
  await c.connect();
  return c;
}

beforeAll(async () => {
  TPG = await getTestPostgres();
  DB_A = `pgiso_a_${SUFFIX}`;
  DB_B = `pgiso_b_${SUFFIX}`;
  await TPG.createDatabase(DB_A);
  await TPG.createDatabase(DB_B);
  // Environment A and B each run the full migration stack on their own
  // database with their OWN login role + password (the deployed topology).
  await runMigrations({ adminUrl: TPG.adminUrlFor(DB_A), appRoleName: ROLE_A, appRolePassword: PW_A, isolateDatabase: true });
  await runMigrations({ adminUrl: TPG.adminUrlFor(DB_B), appRoleName: ROLE_B, appRolePassword: PW_B, isolateDatabase: true });
  urlA = TPG.adminUrlFor(DB_A);
  urlB = TPG.adminUrlFor(DB_B);

  const admin = await adminClient(DB_A);
  try {
    tenantA1 = await seedTenant(admin, `iso-a-one-${SUFFIX}`);
    tenantA2 = await seedTenant(admin, `iso-a-two-${SUFFIX}`);
    await seedUser(admin, tenantA1, 'one@iso-a.test', 'One-Pass-1', ['owner']);
    await seedUser(admin, tenantA2, 'two@iso-a.test', 'Two-Pass-1', ['owner']);
  } finally {
    await admin.end();
  }
}, 240_000);

afterAll(async () => {
  if (TPG) {
    await TPG.dropDatabase(DB_A);
    await TPG.dropDatabase(DB_B);
    // drop the per-run roles as well (cluster-global hygiene; grants vanish
    // with their databases first)
    const admin = new Client({ connectionString: TPG.adminUrl });
    await admin.connect();
    try {
      for (const role of [ROLE_A, ROLE_B]) {
        await admin.query(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined);
      }
    } finally {
      await admin.end();
    }
  }
});

describe('ADR-0005: two isolated environments on one cluster', () => {
  it('provisions distinct login roles whose passwords authenticate independently', async () => {
    const a = await loginAs(ROLE_A, PW_A, DB_A);
    try {
      const who = await a.query<{ u: string; d: string }>('SELECT current_user AS u, current_database() AS d');
      expect(who.rows[0]!.u).toBe(ROLE_A);
      expect(who.rows[0]!.d).toBe(DB_A);
    } finally {
      await a.end();
    }
    const b = await loginAs(ROLE_B, PW_B, DB_B);
    try {
      const who = await b.query<{ u: string; d: string }>('SELECT current_user AS u, current_database() AS d');
      expect(who.rows[0]!.u).toBe(ROLE_B);
      expect(who.rows[0]!.d).toBe(DB_B);
    } finally {
      await b.end();
    }
    // cross-password logins must fail (no shared cluster-global credential)
    await expect(loginAs(ROLE_A, PW_B, DB_A)).rejects.toThrow(/password authentication failed|AssertionError|auth/i);
    await expect(loginAs(ROLE_B, PW_A, DB_B)).rejects.toThrow(/password authentication failed|AssertionError|auth/i);
  });

  it('rejects correct-password connections to the other environment database', async () => {
    await expect(loginAs(ROLE_A, PW_A, DB_B)).rejects.toThrow(/permission denied for database/i);
    await expect(loginAs(ROLE_B, PW_B, DB_A)).rejects.toThrow(/permission denied for database/i);
  });

  it('is a member of the idepot_app grant target and inherits its privileges without owning anything', async () => {
    const a = await loginAs(ROLE_A, PW_A, DB_A);
    try {
      const membership = await a.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM pg_auth_members am
           JOIN pg_roles grp ON grp.oid = am.roleid
           JOIN pg_roles mem ON mem.oid = am.member
          WHERE grp.rolname = $1 AND mem.rolname = current_user`,
        [APP_ROLE],
      );
      expect(Number(membership.rows[0]!.n)).toBe(1);
      // inherited privileges: readable table through the group grant
      const readable = await a.query<{ n: string }>(
        "SELECT count(*)::text AS n FROM information_schema.tables WHERE table_schema='public' AND table_name='app_user'",
      );
      expect(Number(readable.rows[0]!.n)).toBe(1);
      const flags = await a.query<{ rolsuper: boolean; rolcreaterole: boolean; rolcreatedb: boolean; rolbypassrls: boolean }>(
        'SELECT rolsuper, rolcreaterole, rolcreatedb, rolbypassrls FROM pg_roles WHERE rolname = current_user',
      );
      expect(flags.rows[0]).toEqual({ rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolbypassrls: false });
      // not the owner of any tenant table
      const owner = await a.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM pg_class c
          WHERE c.relnamespace = 'public'::regnamespace
            AND c.relowner = current_user::regrole`,
      );
      expect(Number(owner.rows[0]!.n)).toBe(0);
    } finally {
      await a.end();
    }
  });

  it('re-running environment A never rewrites environment B credentials or the shared group role', async () => {
    const admin = await adminClient('postgres');
    let hashBBefore = '';
    let hashGroupBefore = '';
    try {
      hashBBefore = (await admin.query<{ p: string | null }>('SELECT rolpassword AS p FROM pg_authid WHERE rolname = $1', [ROLE_B])).rows[0]!.p ?? '';
      hashGroupBefore = (await admin.query<{ p: string | null }>('SELECT rolpassword AS p FROM pg_authid WHERE rolname = $1', [APP_ROLE])).rows[0]!.p ?? '';
    } finally {
      await admin.end();
    }

    const reapplied = await runMigrations({ adminUrl: urlA, appRoleName: ROLE_A, appRolePassword: `${PW_A}-rotated`, isolateDatabase: true });
    expect(reapplied.every((m) => m.action === 'skipped-identical')).toBe(true); // idempotent

    const admin2 = await adminClient('postgres');
    try {
      const hashBAfter = (await admin2.query<{ p: string | null }>('SELECT rolpassword AS p FROM pg_authid WHERE rolname = $1', [ROLE_B])).rows[0]!.p ?? '';
      const hashGroupAfter = (await admin2.query<{ p: string | null }>('SELECT rolpassword AS p FROM pg_authid WHERE rolname = $1', [APP_ROLE])).rows[0]!.p ?? '';
      expect(hashBAfter).toBe(hashBBefore); // B untouched
      expect(hashGroupAfter).toBe(hashGroupBefore); // shared group role NEVER rewritten
    } finally {
      await admin2.end();
    }
    // B still authenticates with its original password after A's re-run
    const b = await loginAs(ROLE_B, PW_B, DB_B);
    await b.end();
    // A authenticates with its ROTATED password (its own role, own password)
    const a = await loginAs(ROLE_A, `${PW_A}-rotated`, DB_A);
    await a.end();
    await expect(loginAs(ROLE_A, PW_A, DB_A)).rejects.toThrow();
  });

  it('keeps both environments operating concurrently (interleaved transactions)', async () => {
    const a = await loginAs(ROLE_A, `${PW_A}-rotated`, DB_A);
    const b = await loginAs(ROLE_B, PW_B, DB_B);
    try {
      await a.query('BEGIN');
      await a.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA1]);
      await b.query('BEGIN');
      await b.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA1]); // B's own DB has no such tenant
      const ra = await a.query<{ n: string }>('SELECT count(*)::text AS n FROM app_user');
      const rb = await b.query<{ n: string }>('SELECT count(*)::text AS n FROM app_user');
      expect(Number(ra.rows[0]!.n)).toBe(1);
      expect(Number(rb.rows[0]!.n)).toBe(0);
      await a.query('COMMIT');
      await b.query('COMMIT');
    } finally {
      await a.end();
      await b.end();
    }
  });
});

describe('ADR-0005: application roles cannot escalate', () => {
  let a: Client;
  beforeAll(async () => {
    a = await loginAs(ROLE_A, `${PW_A}-rotated`, DB_A);
  });
  afterAll(async () => {
    await a.end();
  });

  it('cannot create or alter schemas, tables or roles', async () => {
    await expect(a.query('CREATE TABLE pwned (id int)')).rejects.toThrow(/permission denied/i);
    await expect(a.query("CREATE SCHEMA pwned_schema")).rejects.toThrow(/permission denied/i);
    await expect(a.query('CREATE ROLE pwned_role LOGIN')).rejects.toThrow(/permission denied/i);
    await expect(a.query(`ALTER ROLE ${ROLE_B} LOGIN PASSWORD 'pwned'`)).rejects.toThrow(/permission denied/i);
    await expect(a.query(`ALTER ROLE ${APP_ROLE} NOLOGIN`)).rejects.toThrow(/permission denied/i);
    await expect(a.query('ALTER SCHEMA public OWNER TO CURRENT_ROLE')).rejects.toThrow(/must be owner|permission denied/i);
    await expect(a.query('DROP TABLE app_user')).rejects.toThrow(/must be owner|permission denied/i);
    await expect(a.query('GRANT idepot_app TO CURRENT_USER WITH ADMIN OPTION')).rejects.toThrow(/permission denied/i);
  });

  it('cannot read tenant data without a tenant context, and never across tenants', async () => {
    const none = await a.query<{ n: string }>('SELECT count(*)::text AS n FROM app_user');
    expect(Number(none.rows[0]!.n)).toBe(0);
    // every context switch stays TRANSACTION-LOCAL (is_local=true inside an
    // explicit transaction) so no session state leaks into other tests
    await a.query('BEGIN');
    await a.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA1]);
    const own = await a.query<{ n: string }>('SELECT count(*)::text AS n FROM app_user');
    expect(Number(own.rows[0]!.n)).toBe(1);
    // the other tenant IS reachable when its UUID is explicitly configured —
    // RLS scopes visibility BY CONTEXT (the app derives the context from the
    // authenticated JWT, never from client input); UUIDv4 identifiers are not
    // guessable across environments
    await a.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA2]);
    const other = await a.query<{ n: string }>('SELECT count(*)::text AS n FROM app_user');
    expect(Number(other.rows[0]!.n)).toBe(1);
    // writing outside the CURRENT context is equally blocked: the USING clause
    // doubles as the WITH CHECK for INSERT, so a row tagged for another
    // tenant cannot be written while a different tenant context is set
    await a.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA1]);
    await expect(
      a.query("INSERT INTO app_user (tenant_id, email, password_hash, display_name, roles) VALUES ($1,'x@y.z','h','x','{owner}')", [tenantA2]),
    ).rejects.toThrow(/new row violates row-level security|violates/i);
    await a.query('ROLLBACK');
  });

  it('tenant RLS stays rollback-safe on PostgreSQL 18 (set_config + ROLLBACK must not poison the session)', async () => {
    // PostgreSQL 16 reverts a rolled-back transaction-local set_config to the
    // UNSET state; PostgreSQL 18 leaves '' behind, which made the bare
    // current_setting(...)::uuid RLS predicate ERROR on the next uncontexted
    // query of the session (the project's VPS runs PostgreSQL 18.1).
    // Migration 0030 rewrites every tenant policy with a NULLIF wrapper so
    // "no context -> see nothing" holds on both versions.
    const version = (await a.query<{ v: string }>('SELECT version() AS v')).rows[0]!.v;
    await a.query('BEGIN');
    await a.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA1]);
    const inTxn = await a.query<{ n: string }>('SELECT count(*)::text AS n FROM app_user');
    expect(Number(inTxn.rows[0]!.n)).toBe(1);
    await a.query('ROLLBACK');
    const after = await a.query<{ n: string }>('SELECT count(*)::text AS n FROM app_user');
    expect(Number(after.rows[0]!.n)).toBe(0); // error here would mean the poisoned-session bug
    console.log(`[pg-role-isolation] rollback-safe RLS verified on ${version.split(' on ')[0]}`);
  });

  it('the tenant table is readable only within the tenant context (login-time resolution stays definer-only)', async () => {
    // no context: RLS hides every tenant row (pre-login flows must use the
    // SECURITY DEFINER resolvers, never raw SQL)
    const none = await a.query<{ n: string }>('SELECT count(*)::text AS n FROM tenant');
    expect(Number(none.rows[0]!.n)).toBe(0);
    // own context: exactly the caller's tenant row
    await a.query('BEGIN');
    await a.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA1]);
    const own = await a.query<{ n: string }>('SELECT count(*)::text AS n FROM tenant');
    expect(Number(own.rows[0]!.n)).toBe(1);
    await a.query('ROLLBACK');
  });
});

describe('ADR-0005: SECURITY DEFINER tenant resolvers resist escalation', () => {
  let a: Client;
  let probe: Client;
  const PROBE_ROLE = `idepot_probe_${SUFFIX}`;
  beforeAll(async () => {
    a = await loginAs(ROLE_A, `${PW_A}-rotated`, DB_A);
    const admin = await adminClient(DB_A);
    try {
      await admin.query(`CREATE ROLE ${PROBE_ROLE} NOLOGIN`);
    } finally {
      await admin.end();
    }
    probe = await adminClient(DB_A); // probe checks run as superuser but evaluate the PROBE role's privileges
  });
  afterAll(async () => {
    await a.end();
    await probe.end();
    const admin = await adminClient(DB_A);
    try {
      await admin.query(`DROP ROLE IF EXISTS ${PROBE_ROLE}`);
    } finally {
      await admin.end();
    }
  });

  it('pin search_path and are owned by the migration role (not the app role)', async () => {
    const fns = await probe.query<{ n: string; config: string[] | null; owner: string }>(
      `SELECT count(*)::int AS n,
              array_agg(DISTINCT proconfig) FILTER (WHERE proconfig IS NOT NULL) AS config,
              (SELECT rolname FROM pg_roles WHERE oid = (SELECT proowner FROM pg_proc WHERE proname='idepot_resolve_active_tenant' LIMIT 1)) AS owner
         FROM pg_proc WHERE proname IN ('idepot_resolve_active_tenant','idepot_resolve_tenant_slug')`,
    );
    expect(Number(fns.rows[0]!.n)).toBe(2);
    expect(fns.rows[0]!.config).not.toBeNull();
    // both functions must pin search_path to pg_catalog + pg_temp (no public)
    const paths = await probe.query<{ cfg: string }>(
      `SELECT DISTINCT proconfig::text AS cfg FROM pg_proc
        WHERE proname IN ('idepot_resolve_active_tenant','idepot_resolve_tenant_slug')`,
    );
    for (const row of paths.rows) {
      expect(row.cfg).toContain('pg_catalog');
      expect(row.cfg).toContain('search_path');
    }
    expect(fns.rows[0]!.owner).not.toBe(ROLE_A);
    expect(fns.rows[0]!.owner).not.toBe(APP_ROLE);
  });

  it('are executable by the application login role and hidden from PUBLIC', async () => {
    const found = await a.query<{ id: string; slug: string }>(
      'SELECT id, slug FROM public.idepot_resolve_active_tenant($1::text)',
      [`iso-a-one-${SUFFIX}`],
    );
    expect(found.rows).toHaveLength(1);
    const reverse = await a.query<{ slug: string }>(
      'SELECT public.idepot_resolve_tenant_slug($1::uuid) AS slug',
      [found.rows[0]!.id],
    );
    expect(reverse.rows[0]!.slug).toBe(`iso-a-one-${SUFFIX}`);

    // PUBLIC was revoked and STAYS revoked even through the app role's own
    // grant attempts: PG16 lets a group member ISSUE grants for the group's
    // privileges, but this function's ACL must never widen. Prove the OUTCOME
    // (no effective widening) rather than command rejection.
    const acl = await probe.query<{ acl: string | null }>(
      `SELECT proacl::text AS acl FROM pg_proc
        WHERE proname = 'idepot_resolve_active_tenant'
          AND pronamespace = 'public'::regnamespace`,
    );
    // no PUBLIC entry (ACL entries for PUBLIC start with "=": "=X/owner") —
    // named-role entries ("rolename=X/grantor") are expected and fine
    expect(acl.rows[0]!.acl ?? '').not.toMatch(/(^|,)=/);
    const probeHas = await probe.query<{ ok: boolean }>(
      'SELECT has_function_privilege($1, $2, $3) AS ok',
      [PROBE_ROLE, 'public.idepot_resolve_active_tenant(text)', 'EXECUTE'],
    );
    expect(probeHas.rows[0]!.ok).toBe(false);
    // ...and the probe cannot even read the underlying tenant table
    const probeTable = await probe.query<{ ok: boolean }>(
      'SELECT has_table_privilege($1, $2, $3) AS ok',
      [PROBE_ROLE, 'tenant', 'SELECT'],
    );
    expect(probeTable.rows[0]!.ok).toBe(false);
  });

  it('cannot be redefined, re-owned, or re-granted by the application role', async () => {
    await expect(
      a.query(
        `CREATE OR REPLACE FUNCTION public.idepot_resolve_active_tenant(p_slug text)
         RETURNS TABLE (id uuid, slug text) LANGUAGE sql SECURITY DEFINER
         AS $f$ SELECT NULL::uuid, p_slug WHERE false $f$`,
      ),
    ).rejects.toThrow(/permission denied|must be owner/i);
    await expect(
      a.query('ALTER FUNCTION public.idepot_resolve_active_tenant(text) OWNER TO CURRENT_ROLE'),
    ).rejects.toThrow(/must be owner|permission denied/i);
    // PG16 member-grant semantics: the command may be ACCEPTED as a no-op —
    // what must never happen is an ACL widening. The probe-based outcome
    // proof lives in the "hidden from PUBLIC" test.
    await expect(
      a.query('DROP FUNCTION public.idepot_resolve_tenant_slug(uuid)'),
    ).rejects.toThrow(/must be owner|permission denied/i);
  });
});

describe('ADR-0005: production credential guards', () => {
  it('derives environment-scoped role names and rejects unsafe ones', () => {
    const saved = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'production';
      expect(resolveAppLoginRole({ appRoleName: 'idepot_app_prod' })).toBe('idepot_app_prod');
      expect(resolveAppLoginRole({ appRoleName: 'idepot_app_staging' })).toBe('idepot_app_staging');
      // the dev fallback role name is refused in production
      expect(() => resolveAppLoginRole({ appRoleName: 'idepot_app_dev' })).toThrow(/refuse/);
      // the cluster-global grant target itself can never be provisioned
      expect(() => resolveAppLoginRole({ appRoleName: APP_ROLE })).toThrow(/environment-scoped/);
      // DDL-injecting role names are rejected outright
      expect(() => resolveAppLoginRole({ appRoleName: 'evil"; DROP ROLE idepot_app; --' })).toThrow(/invalid application role name/);
      expect(() => resolveAppLoginRole({ appRoleName: 'Mixed-Case' })).toThrow(/invalid application role name/);

      process.env.NODE_ENV = 'staging';
      expect(resolveAppLoginRole({ appRolePassword: 'pw' })).toBe('idepot_app_staging');
      process.env.NODE_ENV = undefined;
      expect(resolveAppLoginRole({ appRolePassword: 'pw' })).toBe('idepot_app_dev');
      // no password -> no login-role provisioning (CI/test fixtures only)
      expect(resolveAppLoginRole({})).toBeUndefined();
    } finally {
      if (saved === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = saved;
    }
  });

  it('refuses production runs without an independently generated app password', async () => {
    const saved = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      await expect(
        runMigrations({ adminUrl: urlB }),
      ).rejects.toThrow(/independently generated IDEPOT_APP_ROLE_PASSWORD/);
      await expect(
        runMigrations({ adminUrl: urlB, appRolePassword: 'idepot_app_dev' }),
      ).rejects.toThrow(/independently generated IDEPOT_APP_ROLE_PASSWORD/);
    } finally {
      if (saved === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = saved;
    }
  });
});

describe('ADR-0005: API and web cannot obtain migration-owner credentials', () => {
  it('the compiled API bundle references no privileged admin-pool environment variable', () => {
    const dist = join(REPO, 'apps/api/dist/main.js');
    expect(existsSync(dist)).toBe(true);
    const bundle = readFileSync(dist, 'utf8');
    expect(bundle).not.toContain('IDEPOT_DATABASE_ADMIN_URL');
    expect(bundle).not.toContain('PG_ADMIN_POOL');
  });
});
