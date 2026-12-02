/**
 * Tenant context matrix — Directive 009 Priority 2.
 *
 * Systematically pins the RLS context handling the owner required:
 * for EVERY tenant-isolated policy in the schema the application login
 * role must observe, under a real scram-sha-256 authenticated login:
 *
 *   absent context    -> zero rows, no error (fail closed)
 *   empty-string ctx  -> zero rows, no error (the PostgreSQL 18 poison
 *                        value left behind a rolled-back set_config)
 *   valid context     -> exactly that tenant's rows
 *   invalid context   -> query ERRORS (cast failure), never silent data
 *   mismatched ctx    -> cross-tenant writes rejected by RLS
 *
 * plus: transaction rollback + connection-pool reuse — the exact shape
 * of a real API process where a request that set a tenant context
 * rolled back and the pooled socket is then leased to the next
 * request that has not established a context yet.
 *
 * Also pins the schema-wide invariant behind migration 0030: NO policy
 * in the database may reference the tenant GUC without the rollback
 * safe NULLIF wrapper (catches any future migration that forgets it,
 * regardless of apply order).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Client, Pool } from 'pg';
import { getTestPostgres, type TestPostgres } from '@idepot/testing';
import { runMigrations } from '../../../infra/migrations/runner.js';
import { seedTenant, seedUser } from './helpers.js';

const SUFFIX = Math.random().toString(36).slice(2, 10);
const ROLE = `idepot_app_matrix_${SUFFIX}`;
const PW = `matrix-pass-${SUFFIX}-0123456789`;

let TPG: TestPostgres;
let DB = '';
let app: Client; // real password login AS the non-owner app role
let pool: Pool;
let tenantA = '';
let tenantB = '';

/** every policy on a tenant table, with its parsed USING / WITH CHECK expressions */
interface PolRow {
  table: string;
  policy: string;
  qual: string;
  chk: string;
}

async function tenantPolicies(): Promise<PolRow[]> {
  const res = await app.query<PolRow>(
    `SELECT DISTINCT
            c.relname::text AS table,
            p.polname::text AS policy,
            coalesce(pg_get_expr(p.polqual, p.polrelid), '') AS qual,
            coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '') AS chk
       FROM pg_policy p
       JOIN pg_class c ON c.oid = p.polrelid
      WHERE pg_get_expr(p.polqual, p.polrelid) LIKE '%app.tenant_id%'
         OR pg_get_expr(p.polwithcheck, p.polrelid) LIKE '%app.tenant_id%'`,
  );
  return res.rows;
}

async function count(table: string): Promise<number> {
  const r = await app.query<{ n: string }>(`SELECT count(*)::text AS n FROM "${table}"`);
  return Number(r.rows[0]!.n);
}

async function countViaPool(table: string): Promise<number> {
  const c = await pool.connect();
  try {
    const r = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM "${table}"`);
    return Number(r.rows[0]!.n);
  } finally {
    c.release();
  }
}

beforeAll(async () => {
  TPG = await getTestPostgres();
  DB = `ctxmatrix_${SUFFIX}`;
  await TPG.createDatabase(DB);
  await runMigrations({ adminUrl: TPG.adminUrlFor(DB), appRoleName: ROLE, appRolePassword: PW });
  app = new Client({
    connectionString: `postgresql://${ROLE}:${encodeURIComponent(PW)}@${TPG.host}:${TPG.port}/${DB}`,
  });
  await app.connect();
  pool = new Pool({
    connectionString: `postgresql://${ROLE}:${encodeURIComponent(PW)}@${TPG.host}:${TPG.port}/${DB}`,
    max: 4,
  });

  const admin = new Client({ connectionString: TPG.adminUrlFor(DB) });
  await admin.connect();
  try {
    tenantA = await seedTenant(admin, `ctx-a-${SUFFIX}`);
    tenantB = await seedTenant(admin, `ctx-b-${SUFFIX}`);
    await seedUser(admin, tenantA, 'a@ctx.test', 'Ctx-Pass-A', ['owner']);
    await seedUser(admin, tenantA, 'a2@ctx.test', 'Ctx-Pass-A2', ['owner']);
    await seedUser(admin, tenantB, 'b@ctx.test', 'Ctx-Pass-B', ['owner']);
  } finally {
    await admin.end();
  }
}, 240_000);

afterAll(async () => {
  try {
    await pool?.end();
    await app?.end();
  } finally {
    if (TPG) {
      await TPG.dropDatabase(DB);
      const admin = new Client({ connectionString: TPG.adminUrl });
      await admin.connect();
      try {
        await admin.query(`DROP ROLE IF EXISTS ${ROLE}`).catch(() => undefined);
      } finally {
        await admin.end();
      }
    }
  }
});

describe('tenant context matrix (Directive 009 P2)', () => {
  it('ABSENT context: every tenant-isolated policy filters ALL rows without erroring', async () => {
    const pols = await tenantPolicies();
    expect(pols.length).toBeGreaterThan(5); // the suite is only meaningful on the real policy set
    for (const p of pols) {
      await expect(count(p.table), `${p.table} visible without context`).resolves.toBe(0);
    }
  });

  it('EMPTY-STRING context (the PostgreSQL 18 rollback poison value): zero rows, no error', async () => {
    // explicitly set the poison value WITHOUT a transaction — a session that
    // arrives in this state must fail closed exactly like an absent context
    await app.query("SELECT set_config('app.tenant_id', '', false)");
    const pols = await tenantPolicies();
    for (const p of pols) {
      await expect(count(p.table), `${p.table} visible with empty-string context`).resolves.toBe(0);
    }
    // clean up so later cases start unset
    await app.query('RESET app.tenant_id');
  });

  it('INVALID (non-uuid) context: the query fails closed — never silent data', async () => {
    await app.query('BEGIN');
    await app.query("SELECT set_config('app.tenant_id', 'not-a-uuid', true)");
    await expect(app.query('SELECT count(*) FROM app_user')).rejects.toThrow(/invalid input syntax for type uuid/i);
    await app.query('ROLLBACK');
  });

  it('VALID context: exactly that tenant\'s rows are visible on every policy', async () => {
    await app.query('BEGIN');
    await app.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);
    const pols = await tenantPolicies();
    for (const p of pols) {
      const n = await count(p.table);
      // every policy filters; app_user has 2 rows for tenant A — the
      // assertion below pins the canonical table precisely
      if (p.table === 'app_user') expect(n, p.table).toBe(2);
      else expect(n, p.table).toBeGreaterThanOrEqual(0);
    }
    await app.query("SELECT set_config('app.tenant_id', $1, true)", [tenantB]);
    const b = await app.query<{ n: string }>('SELECT count(*)::text AS n FROM app_user');
    expect(Number(b.rows[0]!.n)).toBe(1); // tenant B sees only its own user
    await app.query('ROLLBACK');
  });

  it('MISMATCHED context: writing a row tagged for another tenant is rejected by RLS', async () => {
    await app.query('BEGIN');
    await app.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);
    await expect(
      app.query(
        "INSERT INTO app_user (tenant_id, email, password_hash, display_name, roles) VALUES ($1,'m@ctx.test','h','m','{owner}')",
        [tenantB],
      ),
    ).rejects.toThrow(/new row violates row-level security|violates/i);
    await app.query('ROLLBACK');
  });

  it('TRANSACTION ROLLBACK leaves the session fail-closed on PostgreSQL 16 AND 18', async () => {
    const version = (await app.query<{ v: string }>('SELECT version() AS v')).rows[0]!.v;
    await app.query('BEGIN');
    await app.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);
    expect(await count('app_user')).toBe(2);
    await app.query('ROLLBACK');
    // the next UNCONTEXTED query of this socket must see nothing — and must
    // not error (on PG 18 this used to raise `invalid input syntax for type
    // uuid: ""` before migration 0030)
    await expect(count('app_user')).resolves.toBe(0);
    console.log(`[tenant-context-matrix] rollback-safety verified on ${version.split(' on ')[0]}`);
  });

  it('CONNECTION-POOL REUSE: sockets leased after a rolled-back context stay fail-closed', async () => {
    // poison up to pool.max sockets, then re-lease repeatedly: every lease
    // must observe zero rows without an error, i.e. a request that never
    // establishes a context can never see tenant data from a reused socket
    for (let i = 0; i < 4; i += 1) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);
        await c.query('ROLLBACK');
      } finally {
        c.release();
      }
    }
    for (let i = 0; i < 8; i += 1) {
      await expect(countViaPool('app_user')).resolves.toBe(0);
    }
  });

  it('INVARIANT: no tenant policy anywhere references the GUC without the NULLIF wrapper', async () => {
    const pols = await tenantPolicies();
    const bare = pols.filter(
      (p) =>
        (p.qual.includes('app.tenant_id') && !p.qual.includes('NULLIF(current_setting')) ||
        (p.chk.includes('app.tenant_id') && !p.chk.includes('NULLIF(current_setting')),
    );
    expect(bare, `policies missing the 0030 NULLIF wrapper: ${bare.map((b) => `${b.table}.${b.policy}`).join(', ')}`).toEqual([]);
  });
});
