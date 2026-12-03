#!/usr/bin/env bash
# iDepot staging ROLLBACK — flip `current` back to the previous release and
# restart PM2. DRY-RUN by default; --execute to act.
#
#   scripts/deploy/staging-rollback.sh [--execute]
#
# Rules: never deletes any release; never touches the database schema
# (migrations are additive-only by policy); health-checks the rollback target
# — INCLUDING its release sha in /api/health — before committing to it;
# picks the target from the RECORDED prior release in .deploy-state written
# by staging-deploy.sh, not from directory mtime (owner review 5901466828
# P1: mtime ordering is not a rollback mechanism).
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=lib.sh
source "$DIR/lib.sh"
# review 5901466828 P0-2: explicit flag parsing — --execute must never be
# silently ignored (caught by the hermetic suite: the rollback ran dry).
lib_parse_args "$@"
[[ ${#LIB_ARGS[@]} -eq 0 ]] || { usage_banner >&2; die "rollback takes no positional arguments"; }

acquire_deployment_lock
trap release_deployment_lock EXIT
say "iDepot staging rollback (dry-run: $([[ $DRY_RUN -eq 1 ]] && echo yes || echo no))"

[[ -d "$IDEPOT_RELEASES_DIR" ]] || die "no releases directory at $IDEPOT_RELEASES_DIR"
CURRENT_TARGET="$(readlink "$IDEPOT_CURRENT_LINK" 2>/dev/null || true)"
CURRENT_SHA="$(basename "${CURRENT_TARGET:-none}")"
say "  current : $CURRENT_SHA"

# ---------------------------------------------------------------- target
# Priority 1: the RECORDED prior release (written by the deploy script).
# Priority 2 (fallback, warned): newest-by-mtime release that is not current
# — only for state files written before this mechanism existed.
PREV=""
PREV_SOURCE=""
if [[ -f "$IDEPOT_DEPLOY_STATE" ]]; then
  RECORDED_PREV="$(sed -n 's/^previous=//p' "$IDEPOT_DEPLOY_STATE" | head -1)"
  if [[ -n "$RECORDED_PREV" && "$RECORDED_PREV" != "none" && -d "$IDEPOT_RELEASES_DIR/$RECORDED_PREV" ]]; then
    PREV="$RECORDED_PREV"
    PREV_SOURCE="recorded in $IDEPOT_DEPLOY_STATE"
  fi
fi
if [[ -z "$PREV" ]]; then
  [[ "$IDEPOT_APP_ROOT" != /home/lightworld/webapps/idepot-staging ]] || die "no recorded previous known-good release; refusing mtime fallback"
  warn "no usable recorded prior release in $IDEPOT_DEPLOY_STATE — falling back to newest-by-mtime (informational ordering only)"
  for d in "$IDEPOT_RELEASES_DIR"/*/; do
    d_name="$(basename "$d")"
    [[ "$d_name" == "$CURRENT_SHA" ]] && continue
    if [[ -z "$PREV" || "$d" -nt "$IDEPOT_RELEASES_DIR/$PREV/" ]]; then PREV="$d_name"; fi
  done
  PREV_SOURCE="mtime fallback (no deploy-state record)"
fi
[[ -n "$PREV" ]] || die "no previous release to roll back to (only $CURRENT_SHA exists)"
[[ "$PREV" != "$CURRENT_SHA" ]] || die "recorded prior release IS the current release ($CURRENT_SHA) — refusing a no-op rollback"
say "  target  : $PREV ($PREV_SOURCE)"

# health-check the target's static integrity before switching
if [[ $DRY_RUN -eq 0 ]]; then
  if [[ "$IDEPOT_APP_ROOT" == /home/lightworld/webapps/idepot-staging ]]; then
    MARKER="$IDEPOT_APP_ROOT/.verified-releases/$PREV"
    [[ -f "$MARKER" && ! -L "$MARKER" && "$(stat -c %u "$MARKER")" == 0 && "$(cat "$MARKER")" == "$PREV" ]] || die "rollback target is not independently health-verified"
    (cd "$IDEPOT_RELEASES_DIR/$PREV" && sha256sum -c SHA256SUMS --quiet) || die "rollback checksum mismatch"
  fi
  [[ -f "$IDEPOT_RELEASES_DIR/$PREV/api/dist/main.js" ]] || die "rollback target has no api/dist/main.js — refusing"
  [[ -f "$IDEPOT_RELEASES_DIR/$PREV/web/apps/web/server.js" ]] || die "rollback target has no web/apps/web/server.js — refusing"
fi

plan "flip current: $CURRENT_SHA -> $PREV"
doit "ln -sfn '$IDEPOT_RELEASES_DIR/$PREV' '${IDEPOT_CURRENT_LINK}.tmp' && mv -Tf '${IDEPOT_CURRENT_LINK}.tmp' '$IDEPOT_CURRENT_LINK'"
doit "pm2 restart $IDEPOT_PM2_WEB $IDEPOT_PM2_API"
record_deploy_state "$PREV" "$CURRENT_SHA"

if [[ $DRY_RUN -eq 0 ]]; then
  RESP=""
  for _ in $(seq 1 30); do
    RESP="$(curl -fsS "http://127.0.0.1:$IDEPOT_API_PORT/api/health" 2>/dev/null || true)"
    [[ "$RESP" == *'"status":"ok"'* ]] && break
    sleep 2
  done
  # review P0-4/P1: the rollback must be PROVEN — status ok AND the target
  # release's own sha in the response (the serving process is really $PREV).
  if [[ "$RESP" != *'"status":"ok"'* || "$RESP" != *"$PREV"* ]]; then
    die "rollback health check FAILED (got: ${RESP:-none}; expected ok + sha $PREV) — investigate immediately (services may be down)"
  fi
  ok "rolled back to $PREV — health: $RESP"
  say "NOTE: schema stays at the newest migration set (additive-only policy, documented in the runbook)."
  say "      $CURRENT_SHA is NOT deleted; it can be re-flipped after diagnosis."
else
  say "dry-run complete — re-run with --execute to roll back"
fi
