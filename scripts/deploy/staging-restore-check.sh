#!/usr/bin/env bash
# iDepot staging RESTORE CHECK — proves the newest backup is usable WITHOUT
# touching the live staging DB: restores into a scratch database, counts core
# tables, drops the scratch. DRY-RUN by default; --execute to act.
#
#   scripts/deploy/staging-restore-check.sh [--execute]
#
# owner review 5901466828 P1: the scratch database is dropped on EVERY exit
# path (trap) — a failed pg_restore used to leak the scratch database.
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=lib.sh
source "$DIR/lib.sh"
lib_parse_args "$@"
acquire_deployment_lock

NEWEST_DUMP="$(ls -1t "$IDEPOT_BACKUP_ROOT"/db-*.dump 2>/dev/null | head -1 || true)"
[[ -n "$NEWEST_DUMP" ]] || die "no db backup found in $IDEPOT_BACKUP_ROOT — run staging-backup.sh first"
SCRATCH_DB="idepot_staging_restorecheck_$(date +%s)"

say "iDepot staging restore check (dry-run: $([[ $DRY_RUN -eq 1 ]] && echo yes || echo no))"
say "  backup : $NEWEST_DUMP ($(du -h "$NEWEST_DUMP" | cut -f1))"
say "  scratch: $SCRATCH_DB (dropped on every exit path; live $IDEPOT_PG_DB untouched)"

# cleanup trap: in EXECUTE mode the scratch database is ALWAYS dropped — on
# success AND on failure (review P1). In dry-run nothing was created.
SCRATCH_CREATED=0
cleanup_scratch() {
  if [[ $SCRATCH_CREATED -eq 1 && $DRY_RUN -eq 0 ]]; then
    sudo -u postgres dropdb "$SCRATCH_DB" >/dev/null 2>&1 || warn "could not drop scratch db $SCRATCH_DB — remove it manually (it is OUR scratch, never live data)"
  fi
}
trap 'cleanup_scratch; release_deployment_lock' EXIT

if [[ $DRY_RUN -eq 0 ]]; then
  sudo -u postgres createdb "$SCRATCH_DB"
  SCRATCH_CREATED=1
else
  plan "create isolated scratch database $SCRATCH_DB"
fi

if [[ $DRY_RUN -eq 0 ]]; then
  sudo -u postgres pg_restore --no-owner --dbname="$SCRATCH_DB" "$NEWEST_DUMP" \
    || die "pg_restore failed — restore is NOT verified (scratch cleanup trap will run)"
  COUNTS="$(sudo -u postgres psql -Atc "
    SELECT 'tenant='||count(*) FROM tenant UNION ALL
    SELECT 'app_user='||count(*) FROM app_user UNION ALL
    SELECT 'product='||count(*) FROM product UNION ALL
    SELECT 'invoice='||count(*) FROM invoice UNION ALL
    SELECT 'journal_entry='||count(*) FROM journal_entry" "$SCRATCH_DB")"
  say "$COUNTS" | sed 's/^/  /'
  if echo "$COUNTS" | grep -qx "tenant=0"; then die "restored backup has zero tenants — restore is not verified"; fi
  ok "restore verified into scratch DB"
else
  plan "restore + row counts + drop scratch (dry-run)"
fi
ok "restore check complete"
