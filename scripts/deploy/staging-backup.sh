#!/usr/bin/env bash
# iDepot staging BACKUP — pg_dump the staging DB + tar the current release.
# DRY-RUN by default; --execute to act. NEVER touches other apps' backups.
#
#   scripts/deploy/staging-backup.sh [--execute]
#
# Output: /home/lightworld/backups/idepot-staging/
#   db-<timestamp>-<sha>.dump      (pg_dump -Fc)
#   release-<sha>.tar.gz           (copy of the current release tarball if present)
# Backup expiration is separately authorized; this script never deletes backups.
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=lib.sh
source "$DIR/lib.sh"
lib_parse_args "$@"
acquire_deployment_lock
trap release_deployment_lock EXIT

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
CURRENT_TARGET="$(readlink "$IDEPOT_CURRENT_LINK" 2>/dev/null || true)"
CURRENT_SHA="$(basename "${CURRENT_TARGET:-norelease}")"

say "iDepot staging backup (dry-run: $([[ $DRY_RUN -eq 1 ]] && echo yes || echo no))"
say "  db     : $IDEPOT_PG_DB as postgres"
say "  release: $CURRENT_SHA"
say "  out    : $IDEPOT_BACKUP_ROOT"

doit "mkdir -p '$IDEPOT_BACKUP_ROOT'"
doit "sudo -u postgres pg_dump -Fc -d '$IDEPOT_PG_DB' -f '$IDEPOT_BACKUP_ROOT/db-$STAMP-$CURRENT_SHA.dump'"
if [[ -e "$CURRENT_TARGET" ]]; then
  doit "tar -czf '$IDEPOT_BACKUP_ROOT/release-$STAMP-$CURRENT_SHA.tar.gz' -C '$IDEPOT_RELEASES_DIR' '$CURRENT_SHA'"
fi

# Backup expiration is NOT release retention. Never delete a database or
# release backup merely because it is old or exceeds a count. Secure off-site
# verification and authorized backup lifecycle management are separate gates.
say "Backup expiration disabled here; review verified off-server recovery evidence under the central backup policy."
ok "BACKUP $STAMP (dry-run: $([[ $DRY_RUN -eq 1 ]] && echo yes || echo no)) complete"
