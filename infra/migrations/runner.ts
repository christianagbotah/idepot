/**
 * Minimal, strict SQL migration runner for infra/migrations.
 * - Applies *.sql files in filename order, one transaction per file.
 * - Records name + sha256 checksum in schema_migration.
 * - Re-run: identical checksum -> skip; drift -> hard error (no silent edits).
 * - Bootstraps the least-privilege role topology first (idempotent):
 *
 * ROLE TOPOLOGY (owner Round 008: cross-environment collision fix)
 *
 *   idepot_app           NOLOGIN group role — the ONLY grant target used by
 *                        migrations (RLS policies are TO PUBLIC, table grants
 *                        are TO idepot_app). It owns nothing and never gets a
 *                        password from the runner.
 *   idepot_app_<env>     per-environment LOGIN role (idepot_app_dev /
 *                        idepot_app_staging / idepot_app_prod — or an explicit
 *                        IDEPOT_APP_ROLE_NAME), a MEMBER of idepot_app so it
 *                        inherits every grant, with its OWN password.
 *
 * The runner therefore NEVER alters a role whose name it was not explicitly
 * given. Two environments sharing one PostgreSQL cluster (the VPS reality)
 * each provision and rotate ONLY their own login role, so a staging deploy can
 * no longer invalidate production credentials or vice versa — this was the
 * cluster-global `ALTER ROLE idepot_app LOGIN PASSWORD ...` collision.
 *
 * RLS semantics: the tenant_isolation policies in 0001_foundation.sql have no
 * TO clause (TO PUBLIC), so they apply to every non-owner session including
 * the login roles; table privileges flow through idepot_app membership.
 * A legacy cluster where `idepot_app` already exists as LOGIN (e.g. a shared
 * test cluster or a pre-008 deploy) is left untouched (LOGIN state preserved,
 * password never read or written) and reported on stderr once.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { Client } from 'pg';

export const APP_ROLE = 'idepot_app';

/** Login-role names are interpolated into DDL — allow only safe identifiers. */
const ROLE_NAME_RE = /^[a-z][a-z0-9_]{0,62}$/;

const DEV_FALLBACK_PASSWORD = 'idepot_app_dev';
const DEV_FALLBACK_ROLE = 'idepot_app_dev';

export interface RunMigrationsOptions {
  adminUrl: string;
  /**
   * Password for the environment-specific application login role. When
   * provided (with or without appRoleName), the runner provisions that login
   * role and its membership in the idepot_app group role. When omitted, only
   * the group role is ensured — CI/test fixtures manage their own app roles.
   */
  appRolePassword?: string;
  /**
   * Explicit environment-scoped LOGIN role name (idepot_app_staging,
   * idepot_app_prod, ...). Defaults derived from NODE_ENV when a password is
   * provided without a name: production -> idepot_app_prod, staging ->
   * idepot_app_staging, anything else -> idepot_app_dev. Never defaults to
   * the cluster-global `idepot_app`, and production refuses `idepot_app_dev`.
   */
  appRoleName?: string;
  /** Lock CONNECT privileges to this database owner and environment login.
   * Required by production runs; explicitly enabled by security fixtures.
   */
  isolateDatabase?: boolean;
  /** Directory containing ordered *.sql migrations. */
  migrationsDir?: string;
}

export interface AppliedMigration {
  name: string;
  checksum: string;
  action: 'applied' | 'skipped-identical';
}

export interface RoleProvisioning {
  /** Group role all migration grants target (NOLOGIN on fresh clusters). */
  groupRole: string;
  /** Per-environment LOGIN role provisioned by this run, if any. */
  loginRole?: string;
  /** True when the login role's password was created/altered by this run. */
  loginPasswordWritten: boolean;
}

/**
 * Resolve the effective per-environment login role name and validate it.
 * Returns undefined when no login role should be provisioned.
 */
export function resolveAppLoginRole(
  opts: Pick<RunMigrationsOptions, 'appRoleName' | 'appRolePassword'>,
): string | undefined {
  const isProduction = process.env.NODE_ENV === 'production';
  let name = opts.appRoleName;
  if (!name && opts.appRolePassword !== undefined) {
    name =
      process.env.NODE_ENV === 'production'
        ? 'idepot_app_prod'
        : process.env.NODE_ENV === 'staging'
          ? 'idepot_app_staging'
          : DEV_FALLBACK_ROLE;
  }
  if (!name) return undefined;
  if (!ROLE_NAME_RE.test(name)) {
    throw new Error(
      `invalid application role name "${name}": must match ${ROLE_NAME_RE} ` +
        '(it is interpolated into CREATE ROLE DDL — quoted identifiers and mixed case are rejected)',
    );
  }
  if (name === APP_ROLE) {
    throw new Error(
      `appRoleName must be an environment-scoped role, not "${APP_ROLE}" itself: ` +
        'provisioning a password on the cluster-global grant-target role is the ' +
        'cross-environment collision this runner exists to prevent',
    );
  }
  if (isProduction && name === DEV_FALLBACK_ROLE) {
    throw new Error(
      'production migrations refuse the development fallback role ' +
        `${DEV_FALLBACK_ROLE}: set IDEPOT_APP_ROLE_NAME to an environment-scoped role`,
    );
  }
  return name;
}

/** Escape a string for safe interpolation as a single-quoted SQL literal. */
function sqlLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

interface ProvisionResult {
  loginRole?: string;
  loginPasswordWritten: boolean;
}

/**
 * Ensure the idepot_app group role exists (NOLOGIN on clusters we create it
 * on) and, when requested, the environment-scoped LOGIN role with membership.
 * Every statement is idempotent; nothing outside the given login role is ever
 * altered.
 */
async function provisionRoles(client: Client, opts: RunMigrationsOptions): Promise<ProvisionResult> {
  const out: ProvisionResult = { loginPasswordWritten: false };

  // ---- 1. the group role (grant target of every migration) ----
  const group = await client.query<{ rolcanlogin: boolean }>(
    'SELECT rolcanlogin FROM pg_roles WHERE rolname = $1',
    [APP_ROLE],
  );
  if (group.rowCount === 0) {
    await client.query(`CREATE ROLE ${APP_ROLE} NOLOGIN`);
  } else if (group.rows[0]!.rolcanlogin) {
    // Legacy topology (shared test clusters, pre-008 deploys). The runner must
    // not break existing sessions: leave LOGIN as-is, never touch its
    // password, and tell the operator how to converge on the new topology.
    console.error(
      `[migrations] WARNING: role ${APP_ROLE} exists as LOGIN (legacy topology). ` +
        'The runner no longer provisions passwords on the shared group role; ' +
        'runtime connections should migrate to an environment-scoped login role ' +
        '(idepot_app_dev/idepot_app_staging/idepot_app_prod) and the group role ' +
        'can then be made NOLOGIN manually.',
    );
  }

  // ---- 2. the per-environment LOGIN role ----
  const loginRole = resolveAppLoginRole(opts);
  if (!loginRole) return out;
  out.loginRole = loginRole;

  const existing = await client.query<{ rolcanlogin: boolean }>(
    'SELECT rolcanlogin FROM pg_roles WHERE rolname = $1',
    [loginRole],
  );
  let createdHere = false;
  if (existing.rowCount === 0) {
    // IN ROLE = grant membership so the login inherits every migration grant.
    // The migration role needs ADMIN OPTION on idepot_app to grant membership
    // (implicit when it created the group role itself, e.g. fresh clusters).
    const passwordClause = opts.appRolePassword !== undefined
      ? ` PASSWORD ${sqlLiteral(opts.appRolePassword)}`
      : '';
    try {
      await client.query(
        `CREATE ROLE ${loginRole} LOGIN${passwordClause} IN ROLE ${APP_ROLE}`,
      );
      createdHere = true;
      out.loginPasswordWritten = opts.appRolePassword !== undefined;
    } catch (err) {
      const code = (err as { code?: string }).code;
      const msg0 = err instanceof Error ? err.message : String(err);
      if (code !== '42710' && !/already exists/i.test(msg0)) {
        if (/permission denied|must have admin option/i.test(msg0)) {
          throw new Error(
            `could not provision ${loginRole}: the migration role needs ADMIN ` +
              `OPTION on ${APP_ROLE} (fresh clusters get this automatically; ` +
              'otherwise run as a superuser: ' +
              `GRANT ${APP_ROLE} TO <migration_role> WITH ADMIN OPTION). Underlying error: ${msg0}`,
          );
        }
        throw err;
      }
      // Parallel worker/runner created the same role between our SELECT and
      // CREATE (shared CI clusters). Fall through to the convergence path —
      // both writers converge on the SAME configured value for THEIR OWN
      // environment role, so the password race the old design suffered
      // (cluster-global idepot_app) cannot resurface here.
    }
  }
  if (!createdHere) {
    const current = await client.query<{ rolcanlogin: boolean }>(
      'SELECT rolcanlogin FROM pg_roles WHERE rolname = $1',
      [loginRole],
    );
    if (current.rowCount === 0) {
      throw new Error(`application login role ${loginRole} does not exist after provisioning`);
    }
    if (!current.rows[0]!.rolcanlogin) {
      await client.query(`ALTER ROLE ${loginRole} LOGIN`);
    }
    if (opts.appRolePassword !== undefined) {
      // THIS environment's own role only — never another environment's role,
      // never the shared group role (the eliminated collision).
      await client.query(
        `ALTER ROLE ${loginRole} LOGIN PASSWORD ${sqlLiteral(opts.appRolePassword)}`,
      );
      out.loginPasswordWritten = true;
    }
    // Membership is idempotent — a role created before this check but outside
    // the group (e.g. hand-made) still converges onto the grant model.
    const member = await client.query(
      `SELECT 1 FROM pg_auth_members am
         JOIN pg_roles grp ON grp.oid = am.roleid
         JOIN pg_roles mem ON mem.oid = am.member
        WHERE grp.rolname = $1 AND mem.rolname = $2`,
      [APP_ROLE, loginRole],
    );
    if (member.rowCount === 0) {
      try {
        await client.query(`GRANT ${APP_ROLE} TO ${loginRole}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/permission denied|must have admin option/i.test(msg)) {
          throw new Error(
            `could not grant ${APP_ROLE} membership to ${loginRole}: the migration ` +
              'role needs ADMIN OPTION on the group role (see the runner header ' +
              'for the remediation GRANT). Underlying error: ' + msg,
          );
        }
        throw err;
      }
    }
  }
  return out;
}

/** Restrict ONLY the database named in this migration connection. We never
 * alter other databases' ACLs or terminate sessions. Every iDepot database
 * in a shared cluster must be configured this way before any serves traffic.
 */
async function isolateDatabaseConnect(client: Client, loginRole: string): Promise<void> {
  const identity = await client.query<{ db: string; owner: string }>(
    `SELECT current_database() AS db, pg_get_userbyid(datdba) AS owner
       FROM pg_database WHERE datname = current_database()`,
  );
  const { db, owner } = identity.rows[0]!;
  if (owner === loginRole || owner === APP_ROLE) {
    throw new Error('database must be owned by a separate migration role');
  }
  const ident = (v: string) => '"' + v.replace(/"/g, '""') + '"';
  await client.query('BEGIN');
  try {
    await client.query(`REVOKE CONNECT ON DATABASE ${ident(db)} FROM PUBLIC, ${ident(APP_ROLE)}`);
    await client.query(`GRANT CONNECT ON DATABASE ${ident(db)} TO ${ident(loginRole)}`);
    const unsafe = await client.query<{ rolname: string }>(
      `SELECT r.rolname FROM pg_roles r
        WHERE r.rolcanlogin AND NOT r.rolsuper AND r.rolname::text <> $1::text AND r.rolname::text <> $2::text
          AND (r.rolname::text = $3::text OR pg_has_role(r.oid, ($3::text)::regrole, 'MEMBER'))
          AND has_database_privilege(r.oid, current_database(), 'CONNECT')`,
      [loginRole, owner, APP_ROLE],
    );
    if (unsafe.rows.length > 0) {
      throw new Error('database CONNECT is still granted to other iDepot roles; owner must remove explicit grants before deployment');
    }
    const access = await client.query<{ allowed: boolean }>(
      `SELECT has_database_privilege($1::name, current_database(), 'CONNECT') AS allowed`, [loginRole],
    );
    if (!access.rows[0]?.allowed) throw new Error('environment application login lacks database CONNECT');
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  }
}

export async function runMigrations(opts: RunMigrationsOptions): Promise<AppliedMigration[]> {
  const dir = opts.migrationsDir ?? new URL('.', import.meta.url).pathname;
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const client = new Client({ connectionString: opts.adminUrl });
  await client.connect();
  const applied: AppliedMigration[] = [];
  try {
    // Development fixture fallback must NEVER provision a deployed service
    // with a globally predictable database password.
    if (process.env.NODE_ENV === 'production' &&
        (!opts.appRolePassword || opts.appRolePassword === DEV_FALLBACK_PASSWORD)) {
      throw new Error('production migration requires an independently generated IDEPOT_APP_ROLE_PASSWORD');
    }
    const roles = await provisionRoles(client, opts);
    if (roles.loginRole) {
      console.error(
        `[migrations] app login role: ${roles.loginRole} ` +
          `(group grant target: ${APP_ROLE}; password ${roles.loginPasswordWritten ? 'provisioned' : 'untouched'})`,
      );
    }
    if (opts.isolateDatabase || process.env.NODE_ENV === 'production') {
      if (!roles.loginRole) throw new Error('database isolation requires a dedicated application login');
      await isolateDatabaseConnect(client, roles.loginRole);
    }
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migration (
      name text PRIMARY KEY,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);

    for (const file of files) {
      const sql = readFileSync(join(dir, file), 'utf8');
      const checksum = createHash('sha256').update(sql).digest('hex');
      const existing = await client.query<{ checksum: string }>(
        'SELECT checksum FROM schema_migration WHERE name = $1',
        [file],
      );
      if (existing.rowCount) {
        if (existing.rows[0]!.checksum !== checksum) {
          throw new Error(
            `migration ${file} has changed on disk (checksum drift). ` +
              'Applied migrations are immutable; add a new file instead.',
          );
        }
        applied.push({ name: file, checksum, action: 'skipped-identical' });
        continue;
      }
      const tx = await client.query('BEGIN');
      void tx;
      try {
        await client.query(sql);
        await client.query(
          'INSERT INTO schema_migration (name, checksum) VALUES ($1, $2)',
          [file, checksum],
        );
        await client.query('COMMIT');
        applied.push({ name: file, checksum, action: 'applied' });
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(
          `migration ${basename(file)} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  } finally {
    await client.end();
  }
  return applied;
}
