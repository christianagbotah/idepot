/**
 * Hermetic deployment tests — owner review 5901466828 (PR #14) P1 acceptance:
 * "add hermetic deploy command tests to CI (packager dry-run, archive
 * extract/boot, migration/seeder, no-secret-leaks, initial deployment and
 * rollback, offline/live smoke)".
 *
 * Everything real except the OPERATOR-SIDE binaries the VPS owns (sudo/psql/
 * createdb/dropdb/pm2/curl/ss/openssl), which are replaced by PATH-injected
 * recording mocks. The release packager, the tarball, the checksums, the
 * pinned tsx runner, the REAL PostgreSQL migrations, the synthetic seeder,
 * the compiled API and the Next standalone web server all run FOR REAL.
 *
 * Defects pinned (review 5901466828):
 *  P0-1  packager did not source lib.sh — even a dry run died on `say: not found`
 *  P0-2  --execute was silently ignored when a positional argument came first
 *  P0-3  PM2 env names did not reach the API (PORT vs IDEPOT_API_PORT) and the
 *        API bound 0.0.0.0; preflight accepted node 20
 *  P0-4  PM2 started before `current` existed (first deploy could never boot);
 *        health had to prove the EXPECTED release sha
 *  P0-5  deploy echoed generated passwords/JWTs (doit prints) and put the
 *        password in psql argv
 *  P0-6  runner tsx layout was not a real install (broken .bin/tsx), the
 *        seeder path/pipe was wrong, env files were never loaded for it and
 *        seed failure continued the deploy
 *  P1    rollback picked mtime instead of the recorded prior release;
 *        restore-check leaked its scratch DB on failure; smoke claimed V8
 *        green without comparing the depot1 baseline
 *
 * Requires the build output of `npm run build` (api dist + web standalone) —
 * CI runs the build before the integration suite; run it locally too.
 * The packager also requires a CLEAN tree at HEAD (reproducible releases).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  chmodSync,
  statSync,
  rmSync,
  utimesSync,
} from 'node:fs';
import { join, resolve, basename, dirname } from 'node:path';
import { createServer, type AddressInfo } from 'node:net';
import { Client } from 'pg';
import { getTestPostgres, type TestPostgres } from '@idepot/testing';

/** monorepo root (vitest always runs at the root; walk up defensively) */
function findRepoRoot(): string {
  let dir = process.cwd();
  for (;;) {
    const pkgPath = join(dir, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { workspaces?: unknown };
        if (Array.isArray(pkg.workspaces) && pkg.workspaces.length > 0) return dir;
      } catch {
        /* malformed — keep walking */
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return process.cwd();
    dir = parent;
  }
}
const REPO = findRepoRoot();
const DEPLOY = join(REPO, 'scripts/deploy');

/** run a command, capture everything */
function run(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: Record<string, string>; timeoutMs?: number } = {},
): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd ?? REPO,
    encoding: 'utf8',
    timeout: opts.timeoutMs ?? 240_000,
    env: { ...process.env, ...opts.env },
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function freePort(): Promise<number> {
  return new Promise((res) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      res((s.address() as AddressInfo).port);
      s.close();
    });
  });
}

async function httpJson(url: string, tries = 40): Promise<{ code: number; body: string }> {
  let last = { code: 0, body: '' };
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { redirect: 'manual' });
      last = { code: r.status, body: await r.text() };
      if (r.status < 400) return last; // up (2xx or a deliberate redirect)
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return last;
}

/** recursive listing (path + mode + size) for read-only proof */
function snapshot(root: string): string {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      const st = statSync(p);
      out.push(`${p}:${st.isDirectory() ? 'd' : 'f'}${st.mode}`);
      if (e.isDirectory()) walk(p);
    }
  };
  walk(root);
  return out.sort().join('\n');
}

interface Mocks {
  bin: string;
  logDir: string;
  pgSentinel: string;
  jwtSentinel: string;
  env(extra?: Record<string, string>): Record<string, string>;
}

let TPG: TestPostgres;
let SHORT_SHA: string;
let FULL_SHA: string;
let TMP: string;
let OUT_DIR: string;
let TARBALL: string;
let EXTRACTED: string;
let RELEASE_ROOT: string;
let APP_ROOT: string;
let MOCKS: Mocks;
let PG_ROLE: string;
let PG_DB: string;
/** environment-scoped login role lib.sh provisions (unique per suite run —
 *  cluster-level roles outlive the databases, and parallel/repeat runs must
 *  never fight over one fixed name's password; ADR-0005) */
let APP_LOGIN_ROLE: string;
let ROLE_URL: string; // role connection URL with the sentinel password (test knowledge)

const writeMock = (dir: string, name: string, body: string) => {
  writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(join(dir, name), 0o755);
};

function buildMocks(tmp: string, pgHost: string, pgPort: number): Mocks {
  const bin = join(tmp, 'mockbin');
  const logDir = join(tmp, 'mocklog');
  mkdirSync(bin, { recursive: true });
  mkdirSync(logDir, { recursive: true });
  const pgSentinel = 'feedfacecafe123feedfacecafe123feedfacecafe123';
  const jwtSentinel = 'deadbeef0123456789abcdefdeadbeef0123456789abcdefdeadbeef00';

  // ---- operator-side VPS binaries (recorded, deterministic) ----
  writeMock(
    bin,
    'sudo',
    `# mock sudo: skip "-u postgres", run the (mocked) command, record the call
if [[ "\${DEPLOY_SUDO_FAIL:-}" == "1" ]]; then echo "sudo: mocked failure" >&2; exit 1; fi
echo "sudo $*" >> "\${DEPLOY_MOCK_LOG}/sudo.args"
shift 2
exec "$@"`,
  );
  writeMock(
    bin,
    'psql',
    `# mock psql: records ARGV ONLY (never stdin — the CREATE ROLE SQL arrives on
# stdin precisely so its password never lands in argv/logs)
printf '%s\\n' "$*" >> "\${DEPLOY_MOCK_LOG}/psql.args"
STDIN="$(cat || true)"
if [[ "$*" == *"pg_roles"* || "$*" == *"pg_database"* ]]; then exit 0; fi
if [[ "$*" == *"count(*)"* ]]; then
  printf 'tenant=1\\napp_user=6\\nproduct=10\\ninvoice=5\\njournal_entry=100\\n'
fi
exit 0`,
  );
  writeMock(
    bin,
    'createdb',
    `printf 'createdb %s\\n' "$*" >> "\${DEPLOY_MOCK_LOG}/createdb.args"; exit 0`,
  );
  writeMock(
    bin,
    'dropdb',
    `printf 'dropdb %s\\n' "$*" >> "\${DEPLOY_MOCK_LOG}/dropdb.args"; exit 0`,
  );
  writeMock(
    bin,
    'pm2',
    `case "$1" in
  --version) echo "5.4.3"; exit 0 ;;
  jlist)
    echo '[{"name":"idepot-staging-api","pm2_env":{"status":"online"}},{"name":"idepot-staging-web","pm2_env":{"status":"online"}}]'
    exit 0 ;;
  logs) exit 0 ;;
esac
printf 'pm2 %s\\n' "$*" >> "\${DEPLOY_MOCK_LOG}/pm2.args"
exit 0`,
  );
  writeMock(
    bin,
    'curl',
    [
      '# mock curl: /api/health answers the EXPECTED_SHA; the web root answers 200',
      'ARG_OUT=""; ARG_W=""; URL=""',
      'while [[ $# -gt 0 ]]; do',
      '  case "$1" in',
      '    -o) ARG_OUT="$2"; shift ;;',
      '    -w) ARG_W="$2"; shift ;;',
      '    -*) : ;;',
      '    *) URL="$1" ;;',
      '  esac',
      '  shift',
      'done',
      'BODY=$(printf \'{"status":"ok","database":"up","sha":"%s","uptimeSeconds":1}\' "${EXPECTED_SHA:-none}")',
      'if [[ "$URL" != *"/api/health" ]]; then BODY=""; fi',
      'if [[ -n "$ARG_OUT" ]]; then printf \'%s\' "$BODY" > "$ARG_OUT"; fi',
      'if [[ "$ARG_W" == *"redirect_url"* ]]; then',
      '  echo "301 https://${EXPECTED_HOST:-idepot-staging.lightworldtech.com}/api/health"',
      'elif [[ -n "$ARG_W" ]]; then',
      '  echo "${EXPECTED_WEB_CODE:-200}"',
      'else',
      '  printf \'%s\' "$BODY"',
      'fi',
      'exit 0',
    ].join('\n'),
  );

  writeMock(
    bin,
    'ss',
    `# mock ss: loopback listeners by default; SS_PUBLIC=1 simulates a public bind
if [[ "\${SS_PUBLIC:-}" == "1" ]]; then
  echo "LISTEN 0 511 0.0.0.0:\${EXPECTED_PUBLIC_PORT:-4311} 0.0.0.0:* users:((\\"node\\",pid=1,fd=20))"
  exit 0
fi
echo "LISTEN 0 511 127.0.0.1:4311 0.0.0.0:* users:((\\"node\\",pid=1,fd=20))"
echo "LISTEN 0 511 127.0.0.1:4310 0.0.0.0:* users:((\\"node\\",pid=2,fd=20))"
exit 0`,
  );
  writeMock(
    bin,
    'openssl',
    `# mock openssl: KNOWN sentinels so the no-leak assertions can grep for them
if [[ "$1" == "rand" && "$2" == "-hex" && "$3" == "24" ]]; then
  echo "\${PG_SENTINEL:-feedfacecafe123}"; exit 0
fi
if [[ "$1" == "rand" && "$2" == "-hex" && "$3" == "32" ]]; then
  echo "\${JWT_SENTINEL:-deadbeef00}"; exit 0
fi
exec /usr/bin/openssl "$@"`,
  );

  const env = (extra: Record<string, string> = {}) => ({
    DEPLOY_MOCK_LOG: logDir,
    PG_SENTINEL: pgSentinel,
    JWT_SENTINEL: jwtSentinel,
    IDEPOT_APP_ROOT: APP_ROOT,
    IDEPOT_BACKUP_ROOT: join(tmp, 'backups'),
    IDEPOT_DEPOT1_DIR: join(tmp, 'depot1'),
    IDEPOT_PG_HOST: pgHost,
    IDEPOT_PG_PORT: String(pgPort),
    IDEPOT_PG_ROLE: PG_ROLE,
    IDEPOT_PG_DB: PG_DB,
    IDEPOT_APP_LOGIN_ROLE: APP_LOGIN_ROLE,
    IDEPOT_MIN_FREE_GB: '1',
    IDEPOT_MAX_DISK_PCT: '100',
    ...extra,
  });
  return { bin, logDir, pgSentinel, jwtSentinel, env };
}

beforeAll(async () => {
  FULL_SHA = run('git', ['rev-parse', 'HEAD'], { cwd: REPO }).stdout.trim();
  SHORT_SHA = run('git', ['rev-parse', '--short=12', 'HEAD'], { cwd: REPO }).stdout.trim();

  // build prerequisites (CI order: build -> unit -> integration)
  if (!existsSync(join(REPO, 'apps/api/dist/main.js'))) {
    throw new Error('apps/api/dist/main.js missing — run `npm run build` before this suite');
  }
  if (!existsSync(join(REPO, 'apps/web/.next/standalone/apps/web/server.js'))) {
    throw new Error('apps/web/.next/standalone/apps/web/server.js missing — run `npm run build` before this suite');
  }

  TPG = await getTestPostgres();

  TMP = join(process.env.IDEPOT_DEPLOY_TEST_TMP ?? '/tmp', `idepot-deploy-test-${Date.now()}`);
  APP_ROOT = join(TMP, 'app-root');
  mkdirSync(APP_ROOT, { recursive: true });
  OUT_DIR = join(TMP, 'releases-out');
  EXTRACTED = join(TMP, 'extracted');

  // unique cluster-level role/db per suite run (parallel-safe on shared PG)
  const suffix = Math.random().toString(36).slice(2, 10);
  PG_ROLE = `deploy_herm_${suffix}`;
  PG_DB = `deploy_herm_${suffix}`;
  APP_LOGIN_ROLE = `idepot_app_herm_${suffix}`;

  const admin = new Client({ connectionString: TPG.adminUrl });
  await admin.connect();
  try {
    await admin.query(`CREATE ROLE ${PG_ROLE} LOGIN CREATEROLE PASSWORD 'PLACEHOLDER-CHANGED-BELOW'`);
  } finally {
    await admin.end();
  }

  MOCKS = buildMocks(TMP, TPG.host, TPG.port);

  // the deploy script must generate the SAME password its mocked openssl hands
  // out, so pre-set the role password to the sentinel the script will "generate".
  // ADMIN OPTION over idepot_app stands in for the VPS reality where the
  // staging role CREATES idepot_app itself on the first deploy (the shared test
  // PG already has idepot_app, created by its superuser for other fixtures —
  // without the grant, PG16+ CREATEROLE cannot ALTER a role it does not admin).
  const setPasswords = new Client({ connectionString: TPG.adminUrl });
  await setPasswords.connect();
  try {
    await setPasswords.query(`ALTER ROLE ${PG_ROLE} PASSWORD '${MOCKS.pgSentinel}'`);
    await setPasswords.query(`GRANT idepot_app TO ${PG_ROLE} WITH ADMIN OPTION`);
    await setPasswords.query(`CREATE DATABASE ${PG_DB} OWNER ${PG_ROLE}`);
  } finally {
    await setPasswords.end();
  }
  ROLE_URL = `postgresql://${PG_ROLE}:${MOCKS.pgSentinel}@${TPG.host}:${TPG.port}/${PG_DB}`;

  // package HEAD for real (P0-1 packager + P0-6 layout under test)
  const pkg = run(
    'bash',
    [join(DEPLOY, 'package-release.sh'), 'HEAD', '--execute', '--skip-tests', '--skip-install', '--out-dir', OUT_DIR],
    { cwd: REPO },
  );
  if (pkg.status !== 0) {
    throw new Error(`packager failed in beforeAll:\n${pkg.stdout}\n${pkg.stderr}`);
  }
  TARBALL = join(OUT_DIR, `release-${SHORT_SHA}.tar.gz`);

  // extract once for the layout/boot/seeder tests (the tarball root dir is
  // release-<sha>; keep it intact — no re-copying that would mangle symlinks)
  mkdirSync(EXTRACTED, { recursive: true });
  const ex = run('tar', ['-xzf', TARBALL, '-C', EXTRACTED]);
  if (ex.status !== 0) throw new Error(`tar extract failed: ${ex.stderr}`);
  RELEASE_ROOT = join(EXTRACTED, `release-${SHORT_SHA}`);
  if (!existsSync(RELEASE_ROOT)) throw new Error(`extracted release root missing: ${RELEASE_ROOT}`);
}, 300_000);

afterAll(async () => {
  if (TMP && existsSync(TMP)) rmSync(TMP, { recursive: true, force: true });
});

describe('hermetic deployment toolchain (owner review 5901466828)', () => {
  it('P0-1: packager dry-run prints the plan, builds nothing, and no helper is missing', () => {
    const outDir = join(TMP, 'dryrun-out');
    const r = run('bash', [join(DEPLOY, 'package-release.sh'), 'HEAD', '--out-dir', outDir]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('[PLAN]');
    expect(r.stdout).toContain(SHORT_SHA);
    expect(r.stdout).not.toContain('command not found'); // P0-1: say/plan/die undefined
    expect(existsSync(outDir)).toBe(false); // dry-run builds NOTHING
  });

  it('P0-1: packager --execute produces the tarball + checksum sidecars that verify', () => {
    expect(existsSync(TARBALL)).toBe(true);
    expect(existsSync(`${TARBALL}.sha256`)).toBe(true);
    expect(existsSync(join(OUT_DIR, `release-${SHORT_SHA}.SHA256SUMS`))).toBe(true);
    const prov = readFileSync(join(OUT_DIR, `release-${SHORT_SHA}.PROVENANCE.txt`), 'utf8');
    expect(prov).toContain(FULL_SHA);
    expect(prov).toContain('SKIPPED (--skip-tests)');
    const check = run('sha256sum', ['-c', `${basename(TARBALL)}.sha256`], { cwd: OUT_DIR });
    expect(check.status).toBe(0);
    expect(check.stdout).toContain('OK');
  });

  it('P0-6: release layout is deployable (runner tsx install, DEPLOY_SHA, seeder, migrations, pm2, deploy scripts)', () => {
    expect(existsSync(join(RELEASE_ROOT, 'api/dist/main.js'))).toBe(true);
    expect(existsSync(join(RELEASE_ROOT, 'api/package.json'))).toBe(true);
    expect(existsSync(join(RELEASE_ROOT, 'api/seed-staging.ts'))).toBe(true);
    expect(existsSync(join(RELEASE_ROOT, 'api/node_modules/@idepot/domain'))).toBe(true);
    expect(readFileSync(join(RELEASE_ROOT, 'api/DEPLOY_SHA'), 'utf8').trim()).toBe(SHORT_SHA);
    expect(readFileSync(join(RELEASE_ROOT, 'web/DEPLOY_SHA'), 'utf8').trim()).toBe(SHORT_SHA);
    expect(existsSync(join(RELEASE_ROOT, 'web/apps/web/server.js'))).toBe(true); // monorepo standalone layout
    expect(existsSync(join(RELEASE_ROOT, 'web/node_modules'))).toBe(true); // traced root deps
    expect(existsSync(join(RELEASE_ROOT, 'web/apps/web/.next/static'))).toBe(true);
    // public/ is shipped only when the app actually has one
    expect(existsSync(join(RELEASE_ROOT, 'web/apps/web/public'))).toBe(existsSync(join(REPO, 'apps/web/public')));
    const migrations = readdirSync(join(RELEASE_ROOT, 'migrations')).filter((f) => f.endsWith('.sql'));
    expect(migrations.length).toBeGreaterThanOrEqual(21);
    expect(existsSync(join(RELEASE_ROOT, 'migrations/run.ts'))).toBe(true);
    expect(existsSync(join(RELEASE_ROOT, 'pm2/idepot-staging.ecosystem.config.cjs'))).toBe(true);
    for (const s of ['lib.sh', 'staging-deploy.sh', 'staging-rollback.sh', 'staging-smoke.sh', 'staging-preflight.sh']) {
      expect(existsSync(join(RELEASE_ROOT, 'deploy', s))).toBe(true);
    }
    // P0-6: the runner is a REAL install layout — tsx resolvable from .bin
    expect(existsSync(join(RELEASE_ROOT, 'runner/node_modules/tsx/dist/cli.mjs'))).toBe(true);
    expect(existsSync(join(RELEASE_ROOT, 'runner/node_modules/esbuild'))).toBe(true);
    expect(existsSync(join(RELEASE_ROOT, 'runner/node_modules/@esbuild'))).toBe(true);
    const check = run('sha256sum', ['-c', 'SHA256SUMS', '--quiet'], { cwd: RELEASE_ROOT });
    expect(check.status).toBe(0);
  });

  it('P0-6: the pinned runner tsx executes from the extracted archive', () => {
    const r = run('node', ['runner/node_modules/.bin/tsx', '--version'], { cwd: RELEASE_ROOT });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toMatch(/^tsx/);
  });

  it('P0-3/P0-6: archive API boots on 127.0.0.1, reports its DEPLOY_SHA and a live database', { timeout: 180_000 }, async () => {
    // fresh database owned by the deploy role; migrations via the archive runner.
    // Round 008 (ADR-0005): the runner provisions an environment-scoped login
    // role and the API boots with THAT role's URL — the real deployed
    // credential chain (never the migration owner) end to end.
    const admin = new Client({ connectionString: TPG.adminUrl });
    await admin.connect();
    const bootDb = `deploy_boot_${Math.random().toString(36).slice(2, 10)}`;
    await admin.query(`CREATE DATABASE ${bootDb} OWNER ${PG_ROLE}`);
    await admin.end();
    const urlFile = join(TMP, 'boot.pgurl');
    writeFileSync(urlFile, `postgresql://${PG_ROLE}:${MOCKS.pgSentinel}@${TPG.host}:${TPG.port}/${bootDb}\n`);
    chmodSync(urlFile, 0o600);
    const urlFileAbs = resolve(urlFile);
    const bootRole = `idepot_app_boot_${Math.random().toString(36).slice(2, 8)}`;
    const bootPass = 'boot-app-role-pass-0123456789abcdef';
    const mig = run(
      'node',
      ['runner/node_modules/.bin/tsx', 'migrations/run.ts', '--url-file', urlFileAbs],
      {
        cwd: RELEASE_ROOT,
        env: { NODE_ENV: 'production', IDEPOT_APP_ROLE_NAME: bootRole, IDEPOT_APP_ROLE_PASSWORD: bootPass },
      },
    );
    expect(mig.status).toBe(0);
    expect(mig.stdout).toContain('migrations complete');

    const port = await freePort();
    const bootDbUrl = `postgresql://${bootRole}:${bootPass}@${TPG.host}:${TPG.port}/${bootDb}`;
    const child = spawn('node', ['dist/main.js'], {
      cwd: join(RELEASE_ROOT, 'api'),
      env: {
        ...process.env,
        IDEPOT_DATABASE_URL: bootDbUrl,
        // HTTP API must boot without an injectable privileged admin pool.
        IDEPOT_DATABASE_ADMIN_URL: '',
        IDEPOT_JWT_SECRET: 'deployment-boot-test-secret-0123456789abcdef',
        IDEPOT_API_PORT: String(port),
        // NO IDEPOT_API_HOST and NO IDEPOT_DEPLOY_SHA: prove the defaults
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.on('data', (d: Buffer) => {
      stdout += d.toString();
    });
    try {
      const resp = await httpJson(`http://127.0.0.1:${port}/api/health`);
      expect(resp.code).toBe(200);
      const body = JSON.parse(resp.body) as { status: string; database: string; sha: string };
      expect(body.status).toBe('ok');
      expect(body.database).toBe('up');
      expect(body.sha).toBe(SHORT_SHA); // from the per-release DEPLOY_SHA file
      expect(stdout).toContain(`listening on 127.0.0.1:${port}`); // loopback default bind
    } finally {
      child.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 500));
      if (!child.killed) child.kill('SIGKILL');
    }
  });

  it('P0-6: archive web standalone server boots and serves the app', { timeout: 120_000 }, async () => {
    const port = await freePort();
    const child = spawn('node', ['apps/web/server.js'], {
      cwd: join(RELEASE_ROOT, 'web'),
      env: { ...process.env, PORT: String(port), HOSTNAME: '127.0.0.1' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    try {
      const resp = await httpJson(`http://127.0.0.1:${port}/`);
      expect([200, 307, 308]).toContain(resp.code); // up: content or deliberate redirect
    } finally {
      child.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 500));
      if (!child.killed) child.kill('SIGKILL');
    }
  });

  it('P0-6: synthetic seeder runs from the archive (via the runner) and is idempotent', { timeout: 180_000 }, () => {
    const creds = join(TMP, 'creds.txt');
    const seed = (extra: Record<string, string>) =>
      run('node', ['runner/node_modules/.bin/tsx', 'api/seed-staging.ts'], {
        cwd: RELEASE_ROOT,
        env: {
          IDEPOT_SEED_DB_URL: ROLE_URL,
          IDEPOT_DATABASE_ADMIN_URL: ROLE_URL,
          IDEPOT_SEED_CREDS: creds,
          ...extra,
        },
      });
    const first = seed({});
    if (first.status !== 0) {
      throw new Error(`seeder failed:\n${(first.stdout + first.stderr).slice(0, 2500)}`);
    }
    expect(first.status).toBe(0);
    expect(existsSync(creds)).toBe(true);
    expect((statSync(creds).mode & 0o777) & 0o077).toBe(0); // chmod 600 — group/other bits clear
    const second = seed({}); // idempotent
    expect(second.status).toBe(0);
  });

  it('P0-2/P0-5: deploy dry-run is read-only, validates flags, and never prints secrets', { timeout: 120_000 }, () => {
    // unknown flag must FAIL (P0-2: no silent ignores)
    const bad = run('bash', [join(DEPLOY, 'staging-deploy.sh'), TARBALL, '--execut'], {
      env: { PATH: `${MOCKS.bin}:${process.env.PATH}`, ...MOCKS.env() },
    });
    expect(bad.status).not.toBe(0);
    expect(bad.stderr + bad.stdout).toContain('unknown flag');

    // correct dry-run: nothing changes in the DEPLOY-MANAGED tree, nothing
    // secret in the output (the mock log dir is expected to record calls —
    // that is the mocks' own instrumentation, not deploy state)
    const before = snapshot(APP_ROOT);
    const r = run('bash', [join(DEPLOY, 'staging-deploy.sh'), TARBALL], {
      env: { PATH: `${MOCKS.bin}:${process.env.PATH}`, ...MOCKS.env() },
    });
    if (r.status !== 0) {
      throw new Error(`deploy dry-run failed:\n${(r.stdout + r.stderr).slice(0, 2500)}`);
    }
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('DRY-RUN');
    expect(r.stdout).not.toContain('EXEC]');
    expect(r.stdout).not.toContain(MOCKS.pgSentinel);
    expect(r.stdout).not.toContain(MOCKS.jwtSentinel);
    expect(r.stdout).toContain('secret command suppressed'); // doit_secret used
    expect(snapshot(APP_ROOT)).toBe(before); // READ-ONLY — not even env files were written
  });

  it('P0-2/P0-4/P0-5/P0-6: deploy --execute performs the full first deployment (real migrations + seeder, mocked VPS)', { timeout: 240_000 }, async () => {
    rmSync(join(MOCKS.logDir), { recursive: true, force: true });
    mkdirSync(MOCKS.logDir, { recursive: true });
    const r = run('bash', [join(DEPLOY, 'staging-deploy.sh'), TARBALL, '--execute'], {
      env: {
        PATH: `${MOCKS.bin}:${process.env.PATH}`,
        ...MOCKS.env({ EXPECTED_SHA: SHORT_SHA }),
      },
    });
    const fullOutput = r.stdout + r.stderr;
    if (r.status !== 0) {
      throw new Error(`deploy --execute failed:\n${fullOutput.slice(0, 4000)}`);
    }
    // P0-4: current exists BEFORE pm2 started; health had to match the sha
    expect(existsSync(join(APP_ROOT, 'current'))).toBe(true);
    const linkTarget = run('readlink', [join(APP_ROOT, 'current')]).stdout.trim();
    expect(linkTarget).toBe(join(APP_ROOT, 'releases', SHORT_SHA));
    // P1: the recorded prior release (none on first deploy)
    const state = readFileSync(join(APP_ROOT, '.deploy-state'), 'utf8');
    expect(state).toContain(`current=${SHORT_SHA}`);
    expect(state).toContain('previous=none');
    // P0-5: secrets in files with 0600, never in output
    for (const f of ['.env.api', '.env.web', '.env.seed', '.pgpassword', '.pgadminurl', '.app-role-password']) {
      const p = join(APP_ROOT, f);
      expect(existsSync(p)).toBe(true);
      expect(statSync(p).mode & 0o077).toBe(0); // no group/other access
    }
    const envApi = readFileSync(join(APP_ROOT, '.env.api'), 'utf8');
    expect(envApi).toContain('IDEPOT_DATABASE_URL=postgresql://');
    expect(envApi).toContain('IDEPOT_JWT_SECRET=');
    // Owner review 6107460957 + Round 008 (ADR-0005): the app must run as the
    // ENVIRONMENT-SCOPED login role — neither the migration/table owner nor
    // the cluster-global idepot_app grant target.
    expect(envApi).toContain(`IDEPOT_DATABASE_URL=postgresql://${APP_LOGIN_ROLE}:`);
    expect(envApi).not.toContain('IDEPOT_DATABASE_ADMIN_URL=');
    const envSeed = readFileSync(join(APP_ROOT, '.env.seed'), 'utf8');
    expect(envSeed).toContain(`IDEPOT_DATABASE_ADMIN_URL=postgresql://${PG_ROLE}:`);
    // Migration/seed-only owner credentials must never reach PM2's API/web env.
    const envWeb = readFileSync(join(APP_ROOT, '.env.web'), 'utf8');
    expect(envWeb).not.toContain('IDEPOT_DATABASE_URL=');
    expect(envWeb).not.toContain('IDEPOT_DATABASE_ADMIN_URL=');
    expect(envWeb).not.toContain('IDEPOT_JWT_SECRET=');
    const appPassword = readFileSync(join(APP_ROOT, '.app-role-password'), 'utf8').trim();
    expect(appPassword.length).toBeGreaterThanOrEqual(12);
    // Round 008 (ADR-0005): authenticate AS the environment-scoped login role
    // the runner provisioned — a REAL authenticated login, not a superuser SET
    // ROLE stand-in. This proves the exact credential chain the deployed API
    // will use: idepot_app_staging LOGIN -> member of idepot_app -> inherits
    // every migration grant; RLS applies because it is not the table owner.
    // Other parallel integration fixtures may rotate cluster-global passwords;
    // this role's password belongs to this environment alone.
    const appUrl = `postgresql://${APP_LOGIN_ROLE}:${appPassword}@${TPG.host}:${TPG.port}/${PG_DB}`;
    const appDb = new Client({ connectionString: appUrl });
    await appDb.connect();
    try {
      const who = await appDb.query<{ role: string }>('SELECT current_user AS role');
      expect(who.rows[0]!.role).toBe(APP_LOGIN_ROLE);
      const role = await appDb.query<{ rolsuper: boolean; rolcreaterole: boolean; rolcreatedb: boolean; rolbypassrls: boolean; relowner: string }>(
        "SELECT r.rolsuper, r.rolcreaterole, r.rolcreatedb, r.rolbypassrls, (SELECT relowner::regrole::text FROM pg_class WHERE relname='app_user') AS relowner FROM pg_roles r WHERE r.rolname = current_user",
      );
      expect(role.rows[0]!.rolsuper).toBe(false);
      expect(role.rows[0]!.rolcreaterole).toBe(false);
      expect(role.rows[0]!.rolcreatedb).toBe(false);
      expect(role.rows[0]!.rolbypassrls).toBe(false);
      expect(role.rows[0]!.relowner).not.toBe(APP_LOGIN_ROLE);
      // Direct raw SQL without tenant context must see zero rows under RLS.
      const noTenant = await appDb.query<{ n: string }>('SELECT count(*)::text AS n FROM app_user');
      expect(Number(noTenant.rows[0]!.n)).toBe(0);
      // Pre-login tenant resolution is restricted to these two definer
      // functions; ordinary app SQL still cannot read the tenant table.
      const found = await appDb.query<{ id: string; slug: string }>(
        'SELECT id, slug FROM public.idepot_resolve_active_tenant($1::text)',
        ['demo'],
      );
      expect(found.rows).toHaveLength(1);
      expect(found.rows[0]!.slug).toBe('demo');
      const reverse = await appDb.query<{ slug: string }>(
        'SELECT public.idepot_resolve_tenant_slug($1::uuid) AS slug',
        [found.rows[0]!.id],
      );
      expect(reverse.rows[0]!.slug).toBe('demo');
      await appDb.query('BEGIN');
      await appDb.query("SELECT set_config('app.tenant_id', $1, true)", ['00000000-0000-4000-8000-000000000000']);
      const otherTenant = await appDb.query<{ n: string }>('SELECT count(*)::text AS n FROM app_user');
      expect(Number(otherTenant.rows[0]!.n)).toBe(0);
      await appDb.query('ROLLBACK');
    } finally {
      await appDb.end();
    }
    expect(fullOutput).not.toContain(MOCKS.pgSentinel);
    expect(fullOutput).not.toContain(MOCKS.jwtSentinel);
    // P0-5: no password ever reached a mock's argv (psql records argv only)
    if (existsSync(join(MOCKS.logDir, 'psql.args'))) {
      const psqlArgs = readFileSync(join(MOCKS.logDir, 'psql.args'), 'utf8');
      expect(psqlArgs).not.toContain(MOCKS.pgSentinel);
      expect(psqlArgs).not.toContain('PASSWORD'); // CREATE ROLE arrives on stdin
    }
    // P0-4: PM2 was told to startOrReload AFTER the flip (recorded call)
    const pm2Args = readFileSync(join(MOCKS.logDir, 'pm2.args'), 'utf8');
    expect(pm2Args).toContain('startOrReload');
    expect(pm2Args).toContain('save');
    // the seeder really ran THROUGH the deploy script: demo tenant in the deploy DB
    const c = new Client({ connectionString: ROLE_URL });
    await c.connect();
    try {
      const tenants = await c.query("SELECT count(*)::int AS n FROM tenant WHERE slug = 'demo'");
      expect(tenants.rows[0]!.n).toBeGreaterThanOrEqual(1);
      const users = await c.query(
        "SELECT count(*)::int AS n FROM app_user u JOIN tenant t ON t.id = u.tenant_id WHERE t.slug = 'demo'",
      );
      expect(users.rows[0]!.n).toBeGreaterThanOrEqual(6);
    } finally {
      await c.end();
    }
  });

  it('P1: rollback pins the RECORDED prior release (not mtime) and proves the target sha', { timeout: 120_000 }, () => {
    // build a decoy release with the NEWEST mtime — mtime-based rollback would
    // pick it; the recorded prior release must win (review P1)
    const priorSha = 'aaaa1111aaaa1111aaaa';
    const decoySha = 'bbbb2222bbbb2222bbbb';
    for (const sha of [priorSha, decoySha]) {
      const d = join(APP_ROOT, 'releases', sha);
      mkdirSync(join(d, 'api/dist'), { recursive: true });
      mkdirSync(join(d, 'web/apps/web'), { recursive: true }); // monorepo standalone layout
      writeFileSync(join(d, 'api/dist/main.js'), '// stub prior release\n');
      writeFileSync(join(d, 'web/apps/web/server.js'), '// stub prior web\n');
    }
    const now = Date.now() / 1000;
    utimesSync(join(APP_ROOT, 'releases', decoySha), now + 1000, now + 1000); // newest by far
    utimesSync(join(APP_ROOT, 'releases', priorSha), now - 5000, now - 5000); // clearly older
    // record the prior release the deploy would have pinned
    writeFileSync(
      join(APP_ROOT, '.deploy-state'),
      `current=${SHORT_SHA}\nprevious=${priorSha}\ndeployed_at=2026-11-30T00:00:00Z\n`,
    );
    const r = run('bash', [join(DEPLOY, 'staging-rollback.sh'), '--execute'], {
      env: {
        PATH: `${MOCKS.bin}:${process.env.PATH}`,
        ...MOCKS.env({ EXPECTED_SHA: priorSha }),
      },
    });
    if (r.status !== 0) {
      throw new Error(`rollback --execute failed:\n${(r.stdout + r.stderr).slice(0, 2000)}`);
    }
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(priorSha);
    const target = run('readlink', [join(APP_ROOT, 'current')]).stdout.trim();
    if (target !== join(APP_ROOT, 'releases', priorSha)) {
      throw new Error(`rollback did not land on the recorded prior release:\n${r.stdout}\n${r.stderr}`);
    }
    expect(target).toBe(join(APP_ROOT, 'releases', priorSha));
    expect(target).not.toContain(decoySha); // mtime decoy NOT chosen
    // the rollback really restarted PM2 against the target
    const pm2Args = readFileSync(join(MOCKS.logDir, 'pm2.args'), 'utf8');
    expect(pm2Args).toContain('restart idepot-staging-web idepot-staging-api');
    const state = readFileSync(join(APP_ROOT, '.deploy-state'), 'utf8');
    expect(state).toContain(`current=${priorSha}`);
    expect(state).toContain(`previous=${SHORT_SHA}`);
  });

  it('P1: restore-check drops its scratch database even when pg_restore fails', { timeout: 120_000 }, () => {
    const backups = join(TMP, 'backups');
    mkdirSync(backups, { recursive: true });
    writeFileSync(join(backups, 'db-20261130T000000Z-abc123def456.dump'), 'not a real dump');
    rmSync(join(MOCKS.logDir), { recursive: true, force: true });
    mkdirSync(MOCKS.logDir, { recursive: true });
    // pg_restore mock: fails (the scratch db must STILL be dropped by the trap)
    writeMock(MOCKS.bin, 'pg_restore', `printf 'pg_restore %s\\n' "$*" >> "\${DEPLOY_MOCK_LOG}/pg_restore.args"; exit 1`);
    const r = run('bash', [join(DEPLOY, 'staging-restore-check.sh'), '--execute'], {
      env: { PATH: `${MOCKS.bin}:${process.env.PATH}`, ...MOCKS.env() },
    });
    // Restore failure is a failed recovery gate; the scratch must still be dropped.
    expect(r.status).not.toBe(0);
    expect(r.stderr + r.stdout).toContain("restore is NOT verified");
    const dropdb = readFileSync(join(MOCKS.logDir, 'dropdb.args'), 'utf8');
    expect(dropdb).toMatch(/idepot_staging_restorecheck_/); // trap fired
    const createdb = readFileSync(join(MOCKS.logDir, 'createdb.args'), 'utf8');
    expect(createdb).toMatch(/idepot_staging_restorecheck_/);
  });

  it('P1: smoke verifies V8 against the depot1 baseline (match / mismatch / missing)', { timeout: 120_000 }, () => {
    // depot1 fixture + its true fingerprint (find|sha256sum, same recipe as the scripts)
    const depot1 = join(TMP, 'depot1');
    mkdirSync(depot1, { recursive: true });
    writeFileSync(join(depot1, 'legacy-app.php'), '<?php // untouched legacy app ?>');
    const fp = run('bash', [
      '-c',
      `find "${depot1}" -maxdepth 1 -printf '%T@ %p\\n' 2>/dev/null | sort | sha256sum | cut -d' ' -f1`,
    ]).stdout.trim();

    const smokeEnv = (extra: Record<string, string> = {}) => ({
      PATH: `${MOCKS.bin}:${process.env.PATH}`,
      ...MOCKS.env({ EXPECTED_SHA: SHORT_SHA }),
      ...extra,
    });

    // match -> PASS
    const okRun = run('bash', [join(DEPLOY, 'staging-smoke.sh'), 'https://idepot-staging.lightworldtech.com', '--depot1-baseline', fp], {
      env: smokeEnv(),
    });
    if (okRun.status !== 0) {
      throw new Error(`smoke (baseline match) failed:\n${okRun.stdout}\n${okRun.stderr}`);
    }
    expect(okRun.status).toBe(0);
    expect(okRun.stdout).toContain('V8 verified: depot1 fingerprint matches');

    // mismatch -> FAIL, never a silent green
    const mismatch = run('bash', [join(DEPLOY, 'staging-smoke.sh'), 'https://idepot-staging.lightworldtech.com', '--depot1-baseline', '0'.repeat(64)], {
      env: smokeEnv(),
    });
    expect(mismatch.status).not.toBe(0);
    expect(mismatch.stderr + mismatch.stdout).toContain('fingerprint CHANGED');

    // missing baseline -> FAIL (V8 NOT VERIFIED, not claimed green)
    const missing = run('bash', [join(DEPLOY, 'staging-smoke.sh'), 'https://idepot-staging.lightworldtech.com'], {
      env: smokeEnv(),
    });
    expect(missing.status).not.toBe(0);
    expect(missing.stderr + missing.stdout).toContain('NO baseline supplied');

    // public bind (0.0.0.0) -> V7b FAIL (P0-3)
    const publicBind = run('bash', [join(DEPLOY, 'staging-smoke.sh'), 'https://idepot-staging.lightworldtech.com', '--depot1-baseline', fp], {
      env: smokeEnv({ SS_PUBLIC: '1', EXPECTED_PUBLIC_PORT: '4311' }),
    });
    expect(publicBind.status).not.toBe(0);
    expect(publicBind.stderr + publicBind.stdout).toContain('bound on a PUBLIC address');
  });

  it('P0-3: preflight enforces node >= 22 (engines parity) and pm2 >= 5.2 (dotenv support)', { timeout: 120_000 }, () => {
    // fake node version via a PATH shim (preflight calls `node --version`)
    const nodeBin = join(TMP, 'node20bin');
    mkdirSync(nodeBin, { recursive: true });
    writeMock(nodeBin, 'node', `echo "\${FAKE_NODE_VERSION:-v20.19.0}"; exit 0`);
    const preflightEnv = (extra: Record<string, string> = {}) => ({
      PATH: `${nodeBin}:${MOCKS.bin}:${process.env.PATH}`,
      ...MOCKS.env(),
      ...extra,
    });
    const old = run('bash', [join(DEPLOY, 'staging-preflight.sh')], {
      env: preflightEnv({ FAKE_NODE_VERSION: 'v20.19.0' }),
    });
    expect(old.status).not.toBe(0);
    expect(old.stdout + old.stderr).toContain('node too old');
    expect(old.stdout).toContain('need >= 22');

    const fine = run('bash', [join(DEPLOY, 'staging-preflight.sh')], {
      env: preflightEnv({ FAKE_NODE_VERSION: 'v22.11.0' }),
    });
    expect(fine.stdout + fine.stderr).not.toContain('node too old');
    expect(fine.stdout + fine.stderr).not.toContain('pm2 too old');
    expect(fine.stdout).toContain('dotenv env-file support present');
  });
});
