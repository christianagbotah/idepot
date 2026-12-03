#!/usr/bin/env node
/**
 * CLI: apply infra/migrations to a database.
 *   tsx infra/migrations/run.ts --url postgresql://postgres:pw@host:5432/db \
 *       [--app-role-password pw] [--app-role-name idepot_app_staging]
 *
 * The runner bootstraps the least-privilege role topology (ADR-0005): the
 * `idepot_app` NOLOGIN group role is the only grant target; each environment
 * provisions its OWN login role (default idepot_app_<env> or
 * IDEPOT_APP_ROLE_NAME) — never a cluster-global password.
 *
 * Secret-safe alternatives (owner review 5901466828 P0-5 — a URL with a
 * password in argv is visible to every `ps` on a shared VPS):
 *   --url-file <path>                 chmod-600 file containing the URL
 *   IDEPOT_MIGRATION_PG_URL_FILE      env pointing at such a file
 *   IDEPOT_MIGRATION_PG_ADMIN_URL     env with the URL itself (env is not argv)
 *   IDEPOT_DATABASE_URL               env fallback (unchanged)
 * Resolution order: --url-file, --url (back-compat), IDEPOT_MIGRATION_PG_URL_FILE,
 * IDEPOT_MIGRATION_PG_ADMIN_URL, IDEPOT_DATABASE_URL.
 */
import { readFileSync } from 'node:fs';
import { runMigrations } from './runner.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function readUrlFile(path: string | undefined): string | undefined {
  if (!path) return undefined;
  try {
    const url = readFileSync(path, 'utf8').trim();
    return url || undefined;
  } catch (err) {
    console.error(`could not read --url-file ${path}: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
}

const url =
  readUrlFile(arg('url-file')) ??
  readUrlFile(process.env.IDEPOT_MIGRATION_PG_URL_FILE) ??
  arg('url') ?? // back-compat (visible in argv; prefer the file/env forms)
  process.env.IDEPOT_MIGRATION_PG_ADMIN_URL ??
  process.env.IDEPOT_DATABASE_URL;
if (!url) {
  console.error(
    'usage: run.ts --url <postgres-url> | --url-file <path> ' +
      '(or env IDEPOT_MIGRATION_PG_URL_FILE / IDEPOT_MIGRATION_PG_ADMIN_URL / IDEPOT_DATABASE_URL)',
  );
  process.exit(2);
}

async function main(): Promise<number> {
  try {
    const applied = await runMigrations({
      adminUrl: url!,
      appRolePassword: arg('app-role-password') ?? process.env.IDEPOT_APP_ROLE_PASSWORD,
      appRoleName: arg('app-role-name') ?? process.env.IDEPOT_APP_ROLE_NAME,
    });
    for (const m of applied) {
      console.log(`  ${m.action === 'applied' ? 'APPLY ' : 'SKIP  '} ${m.name} (${m.checksum.slice(0, 12)})`);
    }
    console.log(`migrations complete: ${applied.length} file(s) considered`);
    return 0;
  } catch (err) {
    console.error(`migrations FAILED: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

main().then((code) => process.exit(code));
