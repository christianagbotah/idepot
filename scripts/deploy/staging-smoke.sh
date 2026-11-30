#!/usr/bin/env bash
# iDepot staging SMOKE — verification automation for the V1/V7/V8 gates in
# docs/staging/staging-runbook.md. Run ON the VPS (or anywhere that can reach
# both the public HTTPS URL and the VPS loopback/PM2/depot1). READ-ONLY.
#
#   scripts/deploy/staging-smoke.sh [https://idepot-staging.lightworldtech.com] \
#          [--depot1-baseline <sha256>]
#
# owner review 5901466828 P1: V8 must actually COMPARE the legacy depot1
# fingerprint against a recorded baseline — printing a fingerprint while
# claiming V8 green was a false claim. The baseline comes from
# staging-preflight.sh's fingerprint output (record it in issue #10), passed
# as --depot1-baseline or IDEPOT_DEPOT1_BASELINE. No baseline -> V8 is
# NOT VERIFIED and the smoke FAILS (never a silent green).
# New: V7b asserts both staging ports are bound to 127.0.0.1 ONLY (ss) —
# a public bind fails the smoke (review P0-3).
#
# V2–V6 (login UI, POS cycle, purchasing, returns, financials) are owner
# walkthroughs — scripted business-workflow checks live in
# scripts/deploy/uat-smoke.ts (run it with the demo credentials).
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=lib.sh
source "$DIR/lib.sh"

usage_banner() {
  say "Usage: $0 [https://idepot-staging.lightworldtech.com] [--depot1-baseline <sha256>]"
  say "  --depot1-baseline  the pre-deploy fingerprint printed by staging-preflight.sh"
  say "                    (or env IDEPOT_DEPOT1_BASELINE). REQUIRED for V8 to verify."
}

# local flag pass: lib_parse_args handles --execute/-h; --depot1-baseline is
# smoke-specific, so parse it here BEFORE lib_parse_args rejects it.
BASE_URL=""
DEPOT1_BASELINE="${IDEPOT_DEPOT1_BASELINE:-}"
SMOKE_ARGS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --depot1-baseline) DEPOT1_BASELINE="${2:-}"; [[ -n "$DEPOT1_BASELINE" ]] || die "--depot1-baseline needs a value"; shift ;;
    *) SMOKE_ARGS+=("$1") ;;
  esac
  shift
done
lib_parse_args "${SMOKE_ARGS[@]:-}"
[[ ${#LIB_ARGS[@]} -le 1 ]] || { usage_banner >&2; die "at most one BASE_URL argument expected"; }
BASE_URL="${LIB_ARGS[0]:-https://idepot-staging.lightworldtech.com}"

FAILS=0
step() { printf '\n== %s ==\n' "$*"; }

say "iDepot staging smoke against $BASE_URL — $(date -u +%Y-%m-%dT%H:%M:%SZ)"

# V1: HTTPS /api/health returns pinned SHA + database up
step "V1 health over HTTPS"
HTTP_CODE="$(curl -sS -o /tmp/idepot-health.json -w '%{http_code}' "$BASE_URL/api/health" || echo 000)"
BODY="$(cat /tmp/idepot-health.json 2>/dev/null || true)"
say "  HTTP $HTTP_CODE: $BODY"
[[ "$HTTP_CODE" == "200" ]] || { warn "V1 FAIL: /api/health not 200"; FAILS=$((FAILS+1)); }
[[ "$BODY" == *'"status":"ok"'* ]] || { warn "V1 FAIL: status != ok"; FAILS=$((FAILS+1)); }
[[ "$BODY" == *'"database":"up"'* ]] || { warn "V1 FAIL: database != up"; FAILS=$((FAILS+1)); }
[[ "$BODY" == *'"sha"'* ]] || { warn "V1 FAIL: deployed sha missing from health"; FAILS=$((FAILS+1)); }

# V1b: HTTP -> HTTPS redirect
step "V1b HTTP->HTTPS redirect"
REDIR="$(curl -sS -o /dev/null -w '%{http_code} %{redirect_url}' "http://$([ "${BASE_URL#https://}" != "$BASE_URL" ] && echo "${BASE_URL#https://}" || echo "$BASE_URL")/api/health" || true)"
say "  $REDIR"
[[ "$REDIR" == 301\ https://* || "$REDIR" == 308\ https://* ]] || { warn "V1b FAIL: no HTTP->HTTPS redirect ($REDIR)"; FAILS=$((FAILS+1)); }

# V7: PM2 health (only meaningful on the VPS itself)
step "V7 PM2 health"
if command -v pm2 >/dev/null 2>&1; then
  for APP in "$IDEPOT_PM2_WEB" "$IDEPOT_PM2_API"; do
    ST="$(pm2 jlist 2>/dev/null | python3 -c "import json,sys;d=json.load(sys.stdin);print(next((p['pm2_env']['status'] for p in d if p['name']=='$APP'),'missing'))" 2>/dev/null || echo error)"
    say "  $APP: $ST"
    [[ "$ST" == "online" ]] || { warn "V7 FAIL: $APP is $ST"; FAILS=$((FAILS+1)); }
  done
  ERR_TAIL="$(pm2 logs --nostream --lines 30 2>/dev/null | grep -ci 'unhandled\|fatal' || true)"
  say "  fatal/unhandled lines in last logs: $ERR_TAIL"
  (( ERR_TAIL == 0 )) || warn "V7 WARN: error-ish lines in logs — inspect before sign-off"
else
  say "  (pm2 not available here — run on the VPS)"
fi

# V7b: loopback-only binds (review P0-3) — must run on the VPS
step "V7b loopback-only binds (ss)"
if command -v ss >/dev/null 2>&1; then
  for PORT in "$IDEPOT_WEB_PORT" "$IDEPOT_API_PORT"; do
    if ss -lnt | grep -E "127\.0\.0\.1:$PORT\b" | grep -q LISTEN; then
      ok "port $PORT listens on 127.0.0.1"
    else
      warn "V7b FAIL: port $PORT is not listening on 127.0.0.1"; FAILS=$((FAILS+1))
    fi
    if ss -lnt | grep LISTEN | grep -E "(\*|0\.0\.0\.0):$PORT\b" >/dev/null; then
      warn "V7b FAIL: port $PORT is bound on a PUBLIC address (0.0.0.0/*)"; FAILS=$((FAILS+1))
    fi
  done
else
  say "  (ss not available here — run on the VPS)"
fi

# V8: legacy depot1 untouched — COMPARE against the recorded baseline
step "V8 legacy depot1 protection (baseline comparison)"
if [[ -d "$IDEPOT_DEPOT1_DIR" ]]; then
  FINGERPRINT="$(find "$IDEPOT_DEPOT1_DIR" -maxdepth 1 -printf '%T@ %p\n' 2>/dev/null | sort | sha256sum | cut -d' ' -f1)"
  say "  depot1 top-level fingerprint: $FINGERPRINT"
  say "  depot1 perms/mtime: $(stat -c '%A %U:%G %y' "$IDEPOT_DEPOT1_DIR")"
  if [[ -z "$DEPOT1_BASELINE" ]]; then
    warn "V8 FAIL: NO baseline supplied — V8 cannot be verified (pass --depot1-baseline from the preflight record; see issue #10)"
    FAILS=$((FAILS+1))
  elif [[ "$DEPOT1_BASELINE" != "$FINGERPRINT" ]]; then
    warn "V8 FAIL: depot1 fingerprint CHANGED (baseline $DEPOT1_BASELINE != now $FINGERPRINT) — stop and investigate before any sign-off"
    FAILS=$((FAILS+1))
  else
    ok "V8 verified: depot1 fingerprint matches the pre-deploy baseline"
  fi
else
  warn "V8 FAIL: $IDEPOT_DEPOT1_DIR not present on this host — run on the VPS to verify legacy protection"
  FAILS=$((FAILS+1))
fi

step "verdict"
if (( FAILS > 0 )); then
  die "SMOKE FAILED ($FAILS failing checks) — staging must NOT be declared live"
fi
ok "SMOKE PASSED — V1/V1b/V7/V7b/V8 green. Complete V2–V6 via uat-smoke.ts + owner walkthroughs, then record in UAT-EVIDENCE.md"
