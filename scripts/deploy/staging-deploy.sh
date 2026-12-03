#!/usr/bin/env bash
# iDepot staging DEPLOY — run ON the VPS against an off-VPS-built release
# tarball (see package-release.sh). DRY-RUN by default; --execute to act
# (explicitly parsed by lib_parse_args — owner review 5901466828 P0-2).
#
#   scripts/deploy/staging-deploy.sh release-<sha>.tar.gz [--execute]
#
# What it does (all printed first):
#   1. verifies the tarball checksum file (if provided) and SHA256SUMS inside
#   2. capacity re-check (preflight must have passed today)
#   3. provisions the SEPARATE PostgreSQL role + database (never the legacy
#      MariaDB; never another app's DB) — secrets via stdin/file only
#   4. extracts to releases/<sha>/ (never over an existing release)
#   5. applies idempotent migrations via the pinned runner (URL from a
#      chmod-600 file, never in argv)
#   6. writes chmod-600 .env.api/.env.web/.env.seed with freshly generated
#      secrets (only when absent — redeploys keep existing secrets by design)
#   7. seeds the synthetic demo tenant — FAILS CLOSED (owner review
#      5901466828 P0-6: a failed seed used to continue)
#   8. atomically flips `current` -> releases/<sha> and records the prior
#      release in .deploy-state for staging-rollback.sh (review P1)
#   9. registers/reloads PM2 apps (startOrReload — first deploy AND redeploy)
#  10. health-checks the new release on its loopback ports: /api/health must
#      return the EXPECTED sha with database:up (proof the dotenv env files
#      actually loaded — review P0-3/P0-5), web must answer 200, and `ss`
#      must show loopback-only binds (review P0-3); on failure the flip is
#      reverted to the prior release and the deploy dies
#  11. retention: lists releases beyond the newest N (removal is a SEPARATE
#      owner-approved step — nothing is deleted here)
#
# SECRET HANDLING (owner review 5901466828 P0-5): generated passwords, JWTs
# and connection URLs are written through `doit_secret` (never echoed, not
# even in dry-run), live only in chmod-600 files under umask 077, and are
# passed to psql/node via stdin or a file — never in argv, never in a
# printed command, never in shell history.
#
# NEVER: git reset --hard, rm -rf of active releases, editing Webuzo vhosts,
# touching depot1 or other apps, deleting backups.
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=lib.sh
source "$DIR/lib.sh"

usage_banner() {
  say "Usage: $0 <release.tar.gz> [--execute]"
  say "  <release.tar.gz>  built by package-release.sh (name: release-<sha>.tar.gz)"
  say "  Default is DRY-RUN; --execute performs the deployment."
}

lib_parse_args "$@"
[[ ${#LIB_ARGS[@]} -eq 1 ]] || { usage_banner >&2; die "exactly one <release.tar.gz> argument required (got ${#LIB_ARGS[@]})"; }
TARBALL="${LIB_ARGS[0]}"
[[ -f "$TARBALL" ]] || die "tarball not found: $TARBALL"

# derive the short sha from the tarball name (release-<sha>.tar.gz)
SHORT_SHA="$(basename "$TARBALL" .tar.gz)"
SHORT_SHA="${SHORT_SHA#release-}"
[[ "$SHORT_SHA" =~ ^[0-9a-f]{7,40}$ ]] || die "cannot derive sha from $(basename "$TARBALL")"
RELEASE_DIR="$IDEPOT_RELEASES_DIR/$SHORT_SHA"
[[ -e "$RELEASE_DIR" ]] && die "release already exists: $RELEASE_DIR (redeploys must use a NEW sha; never overwrite)"

SAY_PREFIX="deploy $SHORT_SHA"

say "== $SAY_PREFIX =="
say "  tarball  : $TARBALL"
say "  target   : $RELEASE_DIR"
say "  ports    : web 127.0.0.1:$IDEPOT_WEB_PORT / api 127.0.0.1:$IDEPOT_API_PORT"
say "  database : $IDEPOT_PG_ROLE/$IDEPOT_PG_DB @ $IDEPOT_PG_HOST:$IDEPOT_PG_PORT (separate instance-role; legacy MariaDB untouched)"
say "  mode     : $([[ $DRY_RUN -eq 1 ]] && echo DRY-RUN || echo EXECUTE)"

# ---------------------------------------------------------------- 1. verify
say ""
say "[1/11] checksums"
if [[ -f "$TARBALL.sha256" ]]; then
  ( cd "$(dirname "$TARBALL")" && sha256sum -c "$(basename "$TARBALL").sha256" ) || die "tarball checksum mismatch"
else
  warn "no .sha256 sidecar for the tarball — proceeding (operator supplied out-of-band)"
fi

# ---------------------------------------------------------------- 2. capacity
say "[2/11] capacity re-check"
FREE_GB="$(df -P /home | tail -1 | awk '{print int($4/1024/1024)}')"
(( FREE_GB >= IDEPOT_MIN_FREE_GB )) || die "only ${FREE_GB} GiB free (< ${IDEPOT_MIN_FREE_GB}) — run staging-preflight.sh and the runbook's disk analysis first"

# ---------------------------------------------------------------- 3. extract
acquire_deployment_lock
trap release_deployment_lock EXIT
[[ ! -e "$RELEASE_DIR" && ! -L "$RELEASE_DIR" ]] || die "release already exists after lock acquisition"
say "[3/11] extract to $RELEASE_DIR"
doit "mkdir -p '$IDEPOT_RELEASES_DIR'"
doit "tar -xzf '$TARBALL' -C '$IDEPOT_RELEASES_DIR'"
# the tarball root directory is release-<sha>; normalize to releases/<sha>
doit "mv '$IDEPOT_RELEASES_DIR/release-$SHORT_SHA' '$RELEASE_DIR'"
if [[ $DRY_RUN -eq 0 ]]; then
  ( cd "$RELEASE_DIR" && sha256sum -c SHA256SUMS --quiet ) || die "release content checksums mismatch — aborting before any service change"
  [[ -f "$RELEASE_DIR/api/dist/main.js" ]] || die "release is missing api/dist/main.js — packaging defect"
  [[ -f "$RELEASE_DIR/web/apps/web/server.js" ]] || die "release is missing web/apps/web/server.js (monorepo standalone layout) — packaging defect"
fi

# ---------------------------------------------------------------- 4. database
say "[4/11] PostgreSQL role/db (separate from every other app)"
PG_PASSWORD_FILE="$IDEPOT_APP_ROOT/.pgpassword"
PG_URL_FILE="$IDEPOT_APP_ROOT/.pgadminurl"
APP_PASSWORD_FILE="$IDEPOT_APP_ROOT/.app-role-password"
if sudo -u postgres psql -Atc "SELECT 1 FROM pg_roles WHERE rolname='$IDEPOT_PG_ROLE'" | grep -q 1; then
  say "  role $IDEPOT_PG_ROLE exists (redeploy)"
else
  # review P0-5: the generated password is written via doit_secret (never
  # echoed) and passed to psql over stdin — never in a printed command and
  # never in psql's argv. CREATEROLE is required because the migration
  # runner bootstraps the least-privilege idepot_app role and the migrations
  # GRANT it access to every table (a plain LOGIN role cannot deploy).
  umask 077
  PG_PASS="$(openssl rand -hex 24)"
  doit "mkdir -p '$IDEPOT_APP_ROOT'"
  doit_secret "write $PG_PASSWORD_FILE (chmod 600, generated password suppressed)" \
    "printf '%s' '$PG_PASS' > '$PG_PASSWORD_FILE' && chmod 600 '$PG_PASSWORD_FILE'"
  doit_secret "CREATE ROLE $IDEPOT_PG_ROLE (CREATEROLE; password via psql stdin, not argv)" \
    "sudo -u postgres psql <<< \"CREATE ROLE $IDEPOT_PG_ROLE LOGIN CREATEROLE PASSWORD '\$PG_PASS'\""
  say "  (password written to $PG_PASSWORD_FILE, chmod 600 — never to Git, never to logs)"
fi
if sudo -u postgres psql -Atc "SELECT 1 FROM pg_database WHERE datname='$IDEPOT_PG_DB'" | grep -q 1; then
  say "  database $IDEPOT_PG_DB exists (redeploy — migrations are idempotent)"
else
  run_sudo "-u postgres createdb -O $IDEPOT_PG_ROLE $IDEPOT_PG_DB"
fi

# ---------------------------------------------------------------- app-role credentials
# The HTTP application's PG_POOL MUST use the ENVIRONMENT-SCOPED login role
# ($IDEPOT_APP_LOGIN_ROLE, default idepot_app_staging), which is neither the
# migration-table owner nor a CREATEROLE/BYPASSRLS account. The migration
# runner provisions it as a MEMBER of the idepot_app NOLOGIN group role, so
# it inherits every migration grant while keeping its OWN password: a
# production deploy sharing this cluster provisions idepot_app_prod and can
# never invalidate staging credentials (ADR-0005, owner Round 008).
say "[4b/11] provision separate, non-owner, environment-scoped PostgreSQL application credential ($IDEPOT_APP_LOGIN_ROLE)"
if [[ -f "$APP_PASSWORD_FILE" ]]; then
  APP_PASS_ACTUAL="$(cat "$APP_PASSWORD_FILE")"
  [[ -n "$APP_PASS_ACTUAL" ]] || die "empty application-role password file (refusing weak default)"
else
  APP_PASS_ACTUAL="$(openssl rand -hex 24)"
  doit "mkdir -p '$IDEPOT_APP_ROOT'"
  doit_secret "write $APP_PASSWORD_FILE (independent random app password; chmod 600)" \
    "printf '%s' '$APP_PASS_ACTUAL' > '$APP_PASSWORD_FILE' && chmod 600 '$APP_PASSWORD_FILE'"
fi

# ---------------------------------------------------------------- 5. migrations
say "[5/11] apply migrations (idempotent, additive-only 0001..0020+; URL from chmod-600 file — never argv)"
say "  app login role: $IDEPOT_APP_LOGIN_ROLE (environment-scoped; group grant target idepot_app is NEVER given a password — ADR-0005)"
PG_PASS_ACTUAL="$( [[ -f "$PG_PASSWORD_FILE" ]] && cat "$PG_PASSWORD_FILE" || echo '')"
if [[ $DRY_RUN -eq 1 ]]; then
  # dry-run prints the plan WITHOUT touching secrets: the password file only
  # exists in execute mode (doit_secret does not write on a dry run)
  plan "read the role password from $PG_PASSWORD_FILE (exists only after --execute)"
  plan "write $PG_URL_FILE (chmod 600; connection URL suppressed) and run migrations via the pinned runner"
else
  if [[ -z "$PG_PASS_ACTUAL" ]]; then
    die "no stored role password at $PG_PASSWORD_FILE (first deploy writes it — rerun without deleting it)"
  fi
  umask 077
  printf '%s' "postgresql://$IDEPOT_PG_ROLE:${PG_PASS_ACTUAL}@${IDEPOT_PG_HOST}:${IDEPOT_PG_PORT}/$IDEPOT_PG_DB" > "$PG_URL_FILE" && chmod 600 "$PG_URL_FILE"
  # IDEPOT_APP_ROLE_NAME pins THIS environment's login role: a production
  # deploy sharing this cluster can never overwrite staging's credentials
  # (owner Round 008: cross-environment role/password collisions eliminated).
  ( cd "$RELEASE_DIR" && NODE_ENV=production IDEPOT_APP_ROLE_NAME="$IDEPOT_APP_LOGIN_ROLE" IDEPOT_APP_ROLE_PASSWORD="$APP_PASS_ACTUAL" node runner/node_modules/.bin/tsx migrations/run.ts --url-file "$PG_URL_FILE" ) \
    || die "migrations failed — release left in place (NOT switched to current; nothing serving it yet)"
fi

# ---------------------------------------------------------------- 6. env files
say "[6/11] env files (chmod 600, outside Git; generated only when absent)"
# Distinct, independently rotated URLs: the user-facing API PG_POOL uses the
# NON-OWNER, ENVIRONMENT-SCOPED login role (RLS applies); the administrative
# pool uses the staging migration role. Never give DB secrets or signing keys
# to the web app.
APP_URL="postgresql://$IDEPOT_APP_LOGIN_ROLE:$APP_PASS_ACTUAL@$IDEPOT_PG_HOST:$IDEPOT_PG_PORT/$IDEPOT_PG_DB"
ADMIN_URL="postgresql://$IDEPOT_PG_ROLE:$PG_PASS_ACTUAL@$IDEPOT_PG_HOST:$IDEPOT_PG_PORT/$IDEPOT_PG_DB"
umask 077
if [[ -f "$IDEPOT_APP_ROOT/.env.api" ]]; then
  # Fail closed when upgrading from an unsafe old env file. Owner action:
  # rotate/reprovision rather than silently serving with a table-owner pool.
  # ADR-0005: the pool must be THIS environment's login role — the cluster-global
  # idepot_app URL of pre-008 deploys is refused so credentials get isolated.
  grep -q "^IDEPOT_DATABASE_URL=postgresql://$IDEPOT_APP_LOGIN_ROLE:" "$IDEPOT_APP_ROOT/.env.api" \
    || die ".env.api exists but PG_POOL is not the $IDEPOT_APP_LOGIN_ROLE RLS login role; rotate to the environment-scoped role (ADR-0005) and redeploy"
  if grep -q '^IDEPOT_DATABASE_ADMIN_URL=' "$IDEPOT_APP_ROOT/.env.api"; then
    die ".env.api contains a privileged database URL; refuse insecure redeploy"
  fi
  say "  .env.api exists — preserving previously provisioned credentials"
else
  JWT="$(openssl rand -hex 32)"
  doit_secret "write API env (RLS-subject app URL and JWT only; values suppressed; chmod 600)" \
    "printf 'IDEPOT_DATABASE_URL=%s\nIDEPOT_JWT_SECRET=%s\nPORT=%s\n' '$APP_URL' '$JWT' '$IDEPOT_API_PORT' > '$IDEPOT_APP_ROOT/.env.api' && chmod 600 '$IDEPOT_APP_ROOT/.env.api'"
fi
if [[ -f "$IDEPOT_APP_ROOT/.env.web" ]]; then
  if grep -Eq '^IDEPOT_(DATABASE|JWT_SECRET)' "$IDEPOT_APP_ROOT/.env.web"; then
    die ".env.web contains database/signing secrets — refuse insecure redeploy; rotate after review"
  fi
  say "  .env.web exists — preserving non-secret web configuration"
else
  doit "printf 'PORT=%s\n' '$IDEPOT_WEB_PORT' > '$IDEPOT_APP_ROOT/.env.web' && chmod 600 '$IDEPOT_APP_ROOT/.env.web'"
fi
if [[ -f "$IDEPOT_APP_ROOT/.env.seed" ]]; then
  grep -q "^IDEPOT_DATABASE_URL=postgresql://$IDEPOT_APP_LOGIN_ROLE:" "$IDEPOT_APP_ROOT/.env.seed" \
    || die ".env.seed lacks the environment-scoped least-privilege application connection; refuse insecure seed"
  say "  .env.seed exists — preserving separate administrative and app URLs"
else
  doit_secret "write seed env (distinct administrative and RLS-subject URLs; values suppressed; chmod 600)" \
    "printf 'IDEPOT_SEED_DB_URL=%s\nIDEPOT_DATABASE_ADMIN_URL=%s\nIDEPOT_DATABASE_URL=%s\nIDEPOT_SEED_CREDS=%s\n' '$ADMIN_URL' '$ADMIN_URL' '$APP_URL' '$IDEPOT_APP_ROOT/staging-credentials.txt' > '$IDEPOT_APP_ROOT/.env.seed' && chmod 600 '$IDEPOT_APP_ROOT/.env.seed'"
fi

# ---------------------------------------------------------------- 7. seed
say "[7/11] seed the synthetic demo tenant (idempotent) — FAILS CLOSED before any flip"
if [[ $DRY_RUN -eq 1 ]]; then
  plan "cd '$RELEASE_DIR' && set -a; . .env.seed; set +a; node runner/node_modules/.bin/tsx api/seed-staging.ts"
else
  # review P0-6: the seeder lives at api/seed-staging.ts (packager layout) and
  # its env file is actually LOADED (set -a sourcing) — the old script ran
  # seed/seed-staging.ts with no env at all and continued on failure.
  ( cd "$RELEASE_DIR" && set -a && . "$IDEPOT_APP_ROOT/.env.api" && . "$IDEPOT_APP_ROOT/.env.seed" && set +a \
      && node runner/node_modules/.bin/tsx api/seed-staging.ts ) \
    || die "seed FAILED — release left in place (NOT switched to current; nothing serving it yet)"
fi

# ---------------------------------------------------------------- 8. flip
say "[8/11] atomically switch current -> releases/$SHORT_SHA (PM2's cwd resolves through current/)"
PRIOR_TARGET="$(readlink "$IDEPOT_CURRENT_LINK" 2>/dev/null || true)"
PRIOR_SHA="$(basename "${PRIOR_TARGET:-none}")"
say "  prior release: $PRIOR_SHA"
doit "ln -sfn '$RELEASE_DIR' '${IDEPOT_CURRENT_LINK}.tmp' && mv -Tf '${IDEPOT_CURRENT_LINK}.tmp' '$IDEPOT_CURRENT_LINK'"
# review P1: record the pinned prior release for staging-rollback.sh (mtime
# ordering is NOT a rollback mechanism)
record_deploy_state "$SHORT_SHA" "$PRIOR_SHA"

# ---------------------------------------------------------------- 9. pm2
say "[9/11] PM2 startOrReload (loopback-only; memory-capped; log rotation)"
# review P0-4: PM2 starts AFTER the current symlink exists (its cwd is
# current/api + current/web) — the old script started PM2 before creating
# current, so the first deploy could never boot.
doit "pm2 startOrReload '$RELEASE_DIR/pm2/idepot-staging.ecosystem.config.cjs' --update-env"
doit "pm2 save"

# ---------------------------------------------------------------- 10. health
say "[10/11] health-check the new release on loopback (sha must match, env-load proof, loopback-only binds)"
revert_flip() {
  if [[ -n "$PRIOR_TARGET" ]]; then
    warn "reverting current -> $PRIOR_SHA (the prior release keeps serving)"
    ln -sfn "$PRIOR_TARGET" "${IDEPOT_CURRENT_LINK}.tmp" && mv -Tf "${IDEPOT_CURRENT_LINK}.tmp" "$IDEPOT_CURRENT_LINK"
    pm2 restart "$IDEPOT_PM2_WEB" "$IDEPOT_PM2_API" >/dev/null 2>&1 || true
    record_deploy_state "$PRIOR_SHA" ""
  else
    warn "first deploy failed after flip — no prior release to revert to; removing current and deleting the PM2 entries (staging simply not deployed)"
    pm2 delete "$IDEPOT_PM2_WEB" "$IDEPOT_PM2_API" >/dev/null 2>&1 || true
    rm -f "$IDEPOT_CURRENT_LINK"
  fi
}
if [[ $DRY_RUN -eq 0 ]]; then
  API_RESP=""
  for _ in $(seq 1 30); do
    API_RESP="$(curl -fsS "http://127.0.0.1:$IDEPOT_API_PORT/api/health" 2>/dev/null || true)"
    [[ "$API_RESP" == *'"status":"ok"'* && "$API_RESP" == *'"database":"up"'* ]] && break
    sleep 2
  done
  if [[ "$API_RESP" != *'"status":"ok"'* || "$API_RESP" != *'"database":"up"'* || "$API_RESP" != *"$SHORT_SHA"* ]]; then
    revert_flip || true
    die "api health check failed (got: ${API_RESP:-none}) — expected ok + database:up + sha $SHORT_SHA. current reverted; nothing half-serving."
  fi
  ok "api health: $API_RESP"
  # the sha in the response proves: the new release's DEPLOY_SHA file is live
  # AND the dotenv env file (DB URL) actually loaded — database:up requires
  # .env.api's IDEPOT_DATABASE_URL (review P0-3/P0-5 evidence, not a claim).
  WEB_CODE="$(curl -fsS -o /dev/null -w '%{http_code}' "http://127.0.0.1:$IDEPOT_WEB_PORT/" 2>/dev/null || echo 000)"
  [[ "$WEB_CODE" == 200 || "$WEB_CODE" == 307 || "$WEB_CODE" == 308 ]] || { revert_flip || true; die "web health check failed (HTTP $WEB_CODE) — current reverted"; }
  ok "web answered HTTP $WEB_CODE on 127.0.0.1:$IDEPOT_WEB_PORT"
  # loopback-only bind assertion (review P0-3): no public bind may exist
  for PORT in "$IDEPOT_WEB_PORT" "$IDEPOT_API_PORT"; do
    ss -lntp | grep -E "127\.0\.0\.1:$PORT\b" | grep -q LISTEN || { revert_flip || true; die "port $PORT not listening on 127.0.0.1 (ss) — current reverted"; }
    if ss -lntp | grep -E "LISTEN" | grep -E "(\*|0\.0\.0\.0):$PORT\b" >/dev/null; then
      revert_flip || true; die "port $PORT is bound on a PUBLIC address (0.0.0.0/*) — staging must be loopback-only; current reverted"
    fi
  done
  ok "ss: both staging ports listen on 127.0.0.1 only (no public bind)"
fi

# ---------------------------------------------------------------- 11. retention
say "[11/11] retention: preserve verified current + previous; require durable recovery proof"
if [[ $DRY_RUN -eq 0 ]]; then
  mark_verified_release "$SHORT_SHA"
  release_deployment_lock
  if [[ "$IDEPOT_APP_ROOT" == /home/lightworld/webapps/idepot-staging ]]; then
    # The retention process reacquires the same directory lock. A new deploy
    # winning the race blocks cleanup, which is safe.
    python3 "$DIR/staging-retention.py" --execute || warn "retention blocked; see protected audit output; no forced deletion"
  fi
else
  plan "verify pinned current and previous, immutable manifest, inactivity and canonical release recovery before pruning"
fi
say ""
ok "DEPLOYED $SHORT_SHA (dry-run: $([[ $DRY_RUN -eq 1 ]] && echo yes || echo no))"
[[ $DRY_RUN -eq 1 ]] && plan "re-run with --execute to deploy"
say "Next: staging-smoke.sh https://idepot-staging.lightworldtech.com --depot1-baseline <fingerprint-from-preflight>"
