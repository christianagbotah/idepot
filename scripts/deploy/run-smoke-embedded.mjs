#!/usr/bin/env node
/**
 * Run the migration smoke against a DISPOSABLE embedded PostgreSQL.
 *
 * Used by scripts/deploy/package-release.sh's full-verification sequence: CI
 * provides a PostgreSQL service via IDEPOT_MIGRATION_PG_ADMIN_URL, but an
 * off-VPS release build machine may not have one — the release build must be
 * self-contained (owner review 5901466828: the packager's verification is the
 * exact CI sequence, and the smoke needs a legacy_raw target database).
 *
 * Usage: node scripts/deploy/run-smoke-embedded.mjs [--dump fixtures/…sql]
 * Boots embedded PostgreSQL, creates the smoke DB, runs
 * `npm run migration:smoke` with IDEPOT_MIGRATION_PG_ADMIN_URL pointing at
 * it (parsed-dump fallback when no MySQL staging URL is provided — same as
 * CI's schema-parity path), then stops the server.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import EmbeddedPostgres from 'embedded-postgres';

const freePort = () =>
  new Promise((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      resolve(s.address().port);
      s.close();
    });
  });

const dataDir = mkdtempSync(join(tmpdir(), 'idepot-release-smoke-'));
const port = await freePort();
const pg = new EmbeddedPostgres({
  databaseDir: dataDir,
  user: 'postgres',
  password: 'postgres_release_smoke',
  port,
  persistent: false,
});

try {
  await pg.initialise();
  await pg.start();
  await pg.createDatabase('idepot_release_smoke');
  const url = `postgresql://postgres:postgres_release_smoke@127.0.0.1:${port}/idepot_release_smoke`;
  console.log(`[release-smoke] embedded PostgreSQL up on 127.0.0.1:${port}`);
  // CI order: apply migrations to the target DB FIRST, then run the smoke
  const mig = spawnSync('npx', ['tsx', 'infra/migrations/run.ts', '--url', url], { stdio: 'inherit' });
  if (mig.status !== 0) {
    throw new Error(`migrations failed (exit ${mig.status})`);
  }
  const dumpIdx = process.argv.indexOf('--dump');
  const dump = dumpIdx >= 0 ? process.argv[dumpIdx + 1] : undefined;
  const args = ['run', 'migration:smoke'];
  if (dump) args.push('--', '--dump', dump);
  const r = spawnSync('npm', args, {
    stdio: 'inherit',
    env: { ...process.env, IDEPOT_MIGRATION_PG_ADMIN_URL: url },
  });
  await pg.stop();
  process.exit(r.status ?? 1);
} catch (err) {
  console.error('[release-smoke] failed:', err instanceof Error ? err.message : String(err));
  try {
    await pg.stop();
  } catch {
    /* already down */
  }
  process.exit(1);
} finally {
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    /* best-effort tmp cleanup */
  }
}
