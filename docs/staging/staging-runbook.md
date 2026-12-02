# Staging Runbook — idepot-staging.lightworldtech.com

Task C of [legacy/intake/2026-11-06/ZAI_HANDOFF.md](../../legacy/intake/2026-11-06/ZAI_HANDOFF.md).
Target: user-visible staging of the **merged `main`** (NOT any feature branch)
for owner/UAT testing, tracked in
[issue #10](https://github.com/christianagbotah/idepot/issues/10).

## Current status (2026-11-30): NOT APPROVED FOR DEPLOY — infrastructure and RLS security gates remain

| Gate | Status |
|---|---|
| DNS control of `lightworldtech.com` (A/AAAA record for the staging subdomain) | **Not verifiable from the build environment** — requires owner/VPS action |
| VPS reachability (SSH), ports, disk/RAM/swap headroom | **Preflight script prepared; owner must run it** — see capacity gate below |
| Webuzo Nginx/TLS and coexistence with existing services | **Vhost snippet prepared** ([webuzo-vhost.conf.example](webuzo-vhost.conf.example)) — must be applied through Webuzo, never by editing managed config directly |
| Application build & deploy assets (this repo) | **Ready** — `scripts/deploy/` (package off-VPS → preflight → deploy → smoke → rollback), all dry-run by default |
| Legacy client under `/home/lightworld/webapps/depot1` | **Must not be touched** — preserved read-only; verified before/after by the smoke script |

The z.ai build environment has no route to the VPS and holds no VPS
credentials (and must not hold them in Git). Deployment therefore requires
either (a) the owner executing this runbook, or (b) a separately agreed
deployment channel. **No staging claim may be made until the verification
section below is completed and independently checked over HTTPS.**

### Updated staging safety evidence (2026-11-30)

- Latest owner-authorized VPS read-only check: **83% disk usage / ~55 GiB free**, but **swap 3 GiB/3 GiB occupied** and only about **1.8 GiB RAM available**. Staging DNS and installation remain absent.
- The previously published `dc0dfd3` release archive is **not approved**: it configured the HTTP API pool as the migration/table-owner role, bypassing ordinary PostgreSQL RLS.
- Owner draft PR #20 now eliminates the privileged runtime pool: migration 0022 creates narrowly scoped `SECURITY DEFINER` tenant ID/slug lookup functions; HTTP authentication uses `PG_POOL` as non-owner `idepot_app`. Admin role credentials belong only to standalone migrations/seeding, never to PM2 API/web env.
- **ADR-0005 (Round 008, implemented):** the cluster-global `idepot_app` role is now a NOLOGIN group grant target that the runner never gives a password to. Each environment provisions and rotates ONLY its own environment-scoped login role (`idepot_app_staging` / `idepot_app_prod`, override via `IDEPOT_APP_LOGIN_ROLE`) as a member of `idepot_app` — two environments sharing one cluster can no longer overwrite each other's credentials. `staging-deploy.sh` fail-closes on pre-008 `idepot_app:` URLs. Owner-side hardening (optional, recommended): per-environment `pg_hba.conf` rules (`host <db> <env-role> 127.0.0.1/32 scram-sha-256`) or a dedicated production cluster for full network-level isolation.
- **PG18 rollback-safe RLS (migration 0030):** PostgreSQL 18 leaves `''` after a rolled-back transaction-local `set_config` (PG16 reverts to UNSET); every tenant policy now uses `NULLIF(current_setting('app.tenant_id', true), '')::uuid` so "no tenant context -> see nothing" holds identically on PG16 and PG18 (verified on the project's real PG 18.4 target; the VPS runs 18.1).
- Verify latest CI + 13 hermetic deployment tests, fresh real-PostgreSQL RLS negative cases, 22 migrations from zero + idempotent rerun, correct off-VPS release checksums/boot evidence before any `--execute` command.

## CAPACITY GATE (HARD — read first, 2026-11-12 preflight facts)

The earlier 2026-11-12 read-only owner-authorized inspection found (historical baseline):

- **Disk: 313 GB total, 279 GB used, only ~32 GB free (90% used).**
- **RAM ~7 GiB available; 3 GiB swap — fully occupied (0 free).**
- The VPS co-hosts other Lightworld businesses and the live legacy depot
  client. **Every existing installation is protected.**

Consequences and REQUIRED headroom before any server-side build or large
DB restore:

1. **No server-side `npm ci`/build of the full monorepo.** The release is
   packaged OFF-VPS by `scripts/deploy/package-release.sh` (pinned SHA,
   `npm ci`, full verification, standalone web build, pruned production
   dependencies, checksums + provenance) and shipped as a single tarball
   (~an order of magnitude smaller than a source checkout + build tree).
2. **Minimum free-space gate before deploy: 20 GB free AND < 85% used**
   (the tarball, extracted release, PG staging DB, WAL growth and PM2 logs
   must all fit with margin). The deploy script REFUSES to proceed below
   the gate. Freeing space is an owner decision — see the read-only
   analysis commands below. **Never delete production DB backups, uploaded
   media, active releases of other apps, or any customer data.**
3. **Swap exhaustion is an abort condition.** With 0 free swap and ~7 GiB
   RAM shared with other live services, `npm ci`/build on the VPS would
   OOM-kill or evict other tenants' processes. Node/PM2 services we start
   are memory-capped (see ecosystem config) and PostgreSQL work_mem stays
   at defaults. If swap is still exhausted at deploy time, the operator
   must first establish headroom (owner decision) and record evidence in
   #10.
4. **Log rotation is mandatory** from the first deploy (PM2 `max_size`/
   `retain` in the ecosystem file) — unrotated logs on a 90%-full disk are
   how depots die.

### Read-only disk analysis (owner runs; nothing is deleted by these)

```bash
# 1. biggest directories under the webapps root (where releases live)
du -xh --max-depth=2 /home/lightworld/webapps 2>/dev/null | sort -rh | head -30
# 2. unreferenced OLD release directories of OTHER apps (candidate cleanup — OWNER APPROVAL ONLY):
#    a release dir is "unreferenced" when no symlink (e.g. .../current) points at it
#    and no PM2 process cwd lies inside it. LIST ONLY:
for app in /home/lightworld/webapps/*/; do
  echo "== $app"; ls -ld "$app"current 2>/dev/null
  find "$app"releases -mindepth 1 -maxdepth 1 -type d 2>/dev/null | while read -r r; do
    ref=$(readlink -f "$app"current 2>/dev/null)
    [ "$ref" = "$(readlink -f "$r")" ] || echo "  unreferenced-candidate: $r ($(du -sh "$r" 2>/dev/null | cut -f1))"
  done
  pm2 jlist 2>/dev/null | python3 -c "import json,sys;[print('  pm2-cwd:',p['pm2_env'].get('pm_cwd')) for p in json.load(sys.stdin)]" 2>/dev/null
done
# 3. caches (npm/yarn — safe to clean ONLY with owner approval)
du -sh ~/.npm ~/.cache /root/.npm /usr/local/share/.cache 2>/dev/null
# 4. rotated/compressed logs and journals (candidates — OWNER APPROVAL ONLY)
find /var/log -type f \( -name '*.gz' -o -name '*.1' -o -name '*.old' \) -size +10M -printf '%s %p\n' 2>/dev/null | sort -rn | head -20
journalctl --disk-usage 2>/dev/null
# 5. PG/WAL and backup footprint (report only — NEVER delete backups)
sudo -u postgres psql -Atc "SELECT pg_size_pretty(pg_database_size(datname)), datname FROM pg_database ORDER BY pg_database_size(datname) DESC"
du -sh /var/lib/postgresql/*/main/pg_wal 2>/dev/null
# 6. free-space trend so a deploy can be scheduled with margin
df -h /; df -i /
```

Record outputs (with timestamps) in issue #10 before proceeding. Cleanup of
anything found is an explicit owner-approved action; this runbook and its
scripts NEVER delete anything automatically.

## Pre-flight (owner, read-only, ~10 min)

Run `scripts/deploy/staging-preflight.sh` (read-only by design) or the
equivalent manual steps:

```bash
ssh <user>@vps
# 1. capacity — see CAPACITY GATE above for thresholds
free -m; df -h /home; df -i /home; nproc; swapon --show
# 2. ports in use (pick two free loopback ports, e.g. 4310 web / 4311 api)
ss -tlnp | grep -E ':(80|443|4310|4311)\b'
# 3. existing services (do not disturb)
pm2 list; systemctl list-units --type=service --state=running | grep -Ei 'nginx|webuzo|mysql|postgres'
# 4. confirm the legacy app is untouched throughout
ls -ld /home/lightworld/webapps/depot1
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1/ -H 'Host: <legacy-host>' || true
# 5. node/pm2 versions (must satisfy engines in package.json; LTS only)
node --version; npm --version; pm2 --version
```

Record outputs in issue #10 before proceeding.

## Deployment (owner or agreed channel)

All scripts live in `scripts/deploy/`, are **dry-run by default**, and print
exactly what they would do. Each destructive or service-affecting step
requires the explicit `--execute` flag. Nothing runs `git reset --hard`,
nothing `rm -rf`s an active release, nothing edits Webuzo's managed vhost
files, and nothing deletes backups.

1. **Package the release OFF-VPS** (build machine with repo access):
   ```bash
   scripts/deploy/package-release.sh <sha>          # dry-run plan
   scripts/deploy/package-release.sh <sha> --execute
   # → release-<sha>.tar.gz + release-<sha>.SHA256SUMS + PROVENANCE.txt
   ```
   Pins the SHA, `npm ci`, runs lint/typecheck/build/unit/integration, builds
   the Next.js standalone bundle + NestJS dist, prunes production deps,
   embeds the SHA (`IDEPOT_DEPLOY_SHA` / `NEXT_PUBLIC_GIT_SHA`), and writes
   checksums + provenance (git describe, builder host, node/npm versions).
   Upload the tarball to the VPS (owner channel).

2. **Preflight ON the VPS** (read-only): `scripts/deploy/staging-preflight.sh`
   — enforces the CAPACITY GATE (free space, swap, inode), checks ports,
   **node >= 22 (package.json engines parity) and pm2 >= 5.2 (the ecosystem
   config's `dotenv` env-file support landed in 5.2)**, PostgreSQL, and prints
   a depot1 before-fingerprint. Must exit 0 before deploying.
   **Record the depot1 fingerprint** — staging-smoke.sh later verifies V8
   against it (`--depot1-baseline <sha256>` or `IDEPOT_DEPOT1_BASELINE`).

3. **Deploy ON the VPS**:
   ```bash
   scripts/deploy/staging-deploy.sh release-<sha>.tar.gz            # plan (read-only)
   scripts/deploy/staging-deploy.sh release-<sha>.tar.gz --execute
   ```
   Order (owner review 5901466828 corrections — the old flow started PM2
   before `current` existed and continued past a failed seed):
   1. verifies the tarball + in-archive SHA256SUMS, capacity re-check
   2. extracts to `/home/lightworld/webapps/idepot-staging/releases/<sha>/`
      (never over an existing release)
   3. provisions the **separate** PostgreSQL role/DB `idepot_staging`
      (CREATEROLE — the migration runner bootstraps the least-privilege
      `idepot_app` role; never the legacy MariaDB) — generated password via
      psql **stdin** into a `chmod 600` `.pgpassword`, never printed, never
      in argv
   4. applies idempotent migrations via the pinned `runner/node_modules/.bin/tsx`,
      reading the connection URL from a `chmod 600` file (`--url-file`), never
      argv
   5. writes `chmod 600` `.env.api`/`.env.web`/`.env.seed` (umask 077) with
      freshly generated random secrets (only when absent)
   6. seeds the synthetic demo tenant (`api/seed-staging.ts` with `.env.seed`
      actually sourced) — **fail-closed**: a seed failure aborts BEFORE any
      flip, so nothing half-serving is exposed
   7. atomically flips `current` → the new release and records the prior
      release in `.deploy-state` (the rollback pins it by record, not mtime)
   8. `pm2 startOrReload` — the FIRST deploy and redeploys are the same
      command (PM2's cwd resolves through `current/`, so it can only start
      after the flip)
   9. health-gates the new release: `/api/health` on 127.0.0.1:4311 must
      return `status:ok` + `database:up` + **the release's own sha** (this
      also proves PM2's dotenv actually loaded `.env.api` — the DB URL only
      comes from there), the web root must answer on 127.0.0.1:4310, and
      `ss` must show **loopback-only binds** — on any failure the flip is
      automatically reverted to the prior release and the deploy dies
   10. retention: releases beyond the newest N (default 5) are LISTED only
   (removal is a separate owner-approved step)

   Release layout notes (P0-6): the web process runs `web/apps/web/server.js`
   (monorepo Next standalone traces the workspace root), the migration
   runner and seeder run with the pinned `runner/` tsx, and the API reports
   its identity from the per-release `api/DEPLOY_SHA` file — it can never
   misreport like a stale env var.

4. **Reverse proxy + TLS (through Webuzo, not by editing its files)** —
   apply [webuzo-vhost.conf.example](webuzo-vhost.conf.example) via the
   Webuzo panel: HTTP→HTTPS redirect, certificate for
   `idepot-staging.lightworldtech.com`, `/api` → 127.0.0.1:4311, `/` →
   127.0.0.1:4310. DNS: an A record (and AAAA if the VPS has IPv6) for
   `idepot-staging.lightworldtech.com` → VPS IP must be created by whoever
   controls the `lightworldtech.com` zone. **Until DNS + TLS verify, there
   is no public staging URL and none may be claimed.**

5. **Smoke + UAT**: `scripts/deploy/staging-smoke.sh
   https://idepot-staging.lightworldtech.com --depot1-baseline <fingerprint>
   (V1/V7/V7b/V8 automation — V8 COMPARES the depot1 fingerprint against the
   baseline from preflight; without a baseline V8 fails, never a silent
   green; V7b asserts loopback-only binds via ss. V2–V6 are owner
   walkthroughs recorded in [UAT-EVIDENCE.md](UAT-EVIDENCE.md) with
   screenshots).

## Verification (must ALL pass before claiming staging live)

| # | Check | Evidence to attach in issue #10 |
|---|---|---|
| V1 | `https://idepot-staging.lightworldtech.com/api/health` returns the pinned SHA + `database: up` | curl output (automated in staging-smoke.sh) |
| V2 | HTTPS login as demo cashier works; HTTP redirects to HTTPS | screenshot |
| V3 | Full cycle on synthetic data: POS sale → invoice → receipt print → payment | screenshots |
| V4 | GRN → supplier invoice → payment → AP aging reflects it | screenshots |
| V5 | Return → credit note → refund/store credit decomposition | screenshots |
| V6 | TB balanced; P&L/BS/CF render with figures tying to the cycle | screenshots |
| V7 | PM2 health: both services online after `pm2 restart`; no error storm in logs | pm2 list + log tail (automated in staging-smoke.sh) |
| V7b | Both staging ports bind 127.0.0.1 ONLY (no public bind) | `ss -lntp` output (automated in staging-smoke.sh) |
| V8 | Legacy site `depot1` unchanged — fingerprint MATCHES the preflight baseline | before/after fingerprints (staging-smoke.sh --depot1-baseline) |
| V9 | Rollback rehearsed: previous release symlink/PM2 revert restores service | `scripts/deploy/staging-rollback.sh --execute` log |

## Rollback

Releases directory layout: `releases/<sha>/` + `current` symlink.
`scripts/deploy/staging-rollback.sh` (dry-run default, `--execute` to act)
selects the previous release **from the recorded `.deploy-state` written by
the deploy** (directory mtime is only a warned fallback — owner review
5901466828 P1), health-checks the target's static integrity, flips `current`
and restarts the two PM2 apps, then proves the target is serving by
asserting **the target release's own sha** in `/api/health`. Database
migrations are additive-only by policy; a rollback never rolls back the
schema (documented, accepted — staging data is synthetic). No release is
ever deleted by a rollback.

## Backup & restore check

`scripts/deploy/staging-backup.sh` (dry-run default): `pg_dump -Fc` of the
staging DB + tar of the current release into
`/home/lightworld/backups/idepot-staging/` with date-stamped names and a
retention count (default 14 — oldest beyond retention are listed, and
removed ONLY with `--execute`). **Production backups of other apps are
never touched.** `scripts/deploy/staging-restore-check.sh` restores the
newest backup into a scratch DB, verifies row counts + health, and **drops
the scratch DB on every exit path** (cleanup trap — owner review 5901466828
P1), proving the backup is usable without touching the live staging DB.

## Security constraints (hard)

- No raw `depot.zip`/`depot.sql`, credentials, logs or client PII in this
  public repo or on the staging domain.
- The staging DB contains **synthetic data only** until a separately
  authorized full-data rehearsal (issue #9) is approved.
- The legacy production app, its database and its vhost are untouched.
- Secrets only in `chmod 600` env files outside Git; rotate on every
  redeploy decision; demo credentials shared over a side channel.
