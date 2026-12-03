#!/usr/bin/env bash
# Shared helpers for the iDepot staging deploy scripts.
# Design rules (docs/staging/staging-runbook.md):
#   * dry-run by default; --execute required for any state change
#   * never `git reset --hard`, never rm -rf an ACTIVE release, never touch
#     other apps' files, never edit Webuzo's managed vhost config, never
#     delete backups
#   * every decision is printed before it is made
#   * a command whose text contains a secret is NEVER echoed — not even in
#     dry-run (owner review 5901466828 P0-5); use doit_secret for those
#
# shellcheck disable=SC2034  # constants are consumed by the SOURCING scripts
set -euo pipefail

# ---------------------------------------------------------------- constants
IDEPOT_APP_ROOT="${IDEPOT_APP_ROOT:-/home/lightworld/webapps/idepot-staging}"
IDEPOT_BACKUP_ROOT="${IDEPOT_BACKUP_ROOT:-/home/lightworld/backups/idepot-staging}"
IDEPOT_RELEASES_DIR="$IDEPOT_APP_ROOT/releases"
IDEPOT_CURRENT_LINK="$IDEPOT_APP_ROOT/current"
IDEPOT_DEPLOY_STATE="$IDEPOT_APP_ROOT/.deploy-state"
IDEPOT_PM2_API="idepot-staging-api"
IDEPOT_PM2_WEB="idepot-staging-web"
IDEPOT_WEB_PORT="${IDEPOT_WEB_PORT:-4310}"
IDEPOT_API_PORT="${IDEPOT_API_PORT:-4311}"
IDEPOT_PG_ROLE="${IDEPOT_PG_ROLE:-idepot_staging}"
IDEPOT_PG_DB="${IDEPOT_PG_DB:-idepot_staging}"
# ADR-0005 (owner Round 008): the HTTP runtime pool uses an ENVIRONMENT-SCOPED
# login role, provisioned by the migration runner as a member of the NOLOGIN
# group role idepot_app. Two environments sharing one cluster therefore keep
# independent credentials (idepot_app_staging / idepot_app_prod / ...); the
# cluster-global idepot_app role itself is never given a password by deploys.
IDEPOT_APP_LOGIN_ROLE="${IDEPOT_APP_LOGIN_ROLE:-idepot_app_staging}"
IDEPOT_PG_HOST="${IDEPOT_PG_HOST:-127.0.0.1}"
IDEPOT_PG_PORT="${IDEPOT_PG_PORT:-5432}"
IDEPOT_RELEASES_KEEP=2  # current and verified previous only; exceptions fail closed
IDEPOT_BACKUPS_KEEP="${IDEPOT_BACKUPS_KEEP:-14}"
# CAPACITY GATE (staging-runbook.md): the 2026-11-12 inspection found the VPS
# at 90% disk with swap exhausted. Both must clear these thresholds.
IDEPOT_MIN_FREE_GB="${IDEPOT_MIN_FREE_GB:-20}"
IDEPOT_MAX_DISK_PCT="${IDEPOT_MAX_DISK_PCT:-85}"
IDEPOT_DEPOT1_DIR="${IDEPOT_DEPOT1_DIR:-/home/lightworld/webapps/depot1}"
# PM2 dotenv-based env-file support (needed by the ecosystem config) landed
# in PM2 5.2.0 — the preflight gate enforces this minimum.
IDEPOT_MIN_PM2_MAJOR=5
IDEPOT_MIN_PM2_MINOR=2

# ------------------------------------------------------------------ helpers
DRY_RUN=1

say()  { printf '%s\n' "$*"; }
plan() { printf '[PLAN] %s\n' "$*"; }
doit() { if [[ $DRY_RUN -eq 1 ]]; then printf '[DRY-RUN] %s\n' "$*"; else printf '[EXEC] %s\n' "$*"; eval "$*"; fi }
# Run a command whose TEXT contains a secret (generated passwords, JWTs,
# connection URLs). The command is executed but NEVER printed — dry-run
# prints only the label. This is the ONLY safe way to run such commands
# (owner review 5901466828 P0-5: doit echoed generated secrets).
#   usage: doit_secret "<safe label>" "<command text>"
doit_secret() {
  local LABEL="$1" CMD="$2"
  if [[ $DRY_RUN -eq 1 ]]; then
    printf '[DRY-RUN] (secret command suppressed: %s)\n' "$LABEL"
  else
    printf '[EXEC] (secret command suppressed: %s)\n' "$LABEL"
    eval "$CMD"
  fi
}
ok()   { printf '[OK] %s\n' "$*"; }
warn() { printf '[WARN] %s\n' "$*" >&2; }
die()  { printf '[FAIL] %s\n' "$*" >&2; exit 1; }

require_root_or_sudo() {
  if [[ $EUID -ne 0 && -z "$(command -v sudo || true)" ]]; then
    die "need root or sudo for this step (run as the deploy user with sudo)"
  fi
}

# sudo wrapper that stays a no-op dry-run print
run_sudo() {
  doit "sudo $*"
}

# Explicit, validated argument parsing shared by every staging script
# (owner review 5901466828 P0-2: the old source-time `[[ $1 == --execute ]]`
# heuristic silently ignored --execute when a positional argument came
# first — staging-deploy.sh release-X.tar.gz --execute stayed a dry run).
#
#   lib_parse_args "$@"    — call once, AFTER sourcing this file
#
# Sets:  DRY_RUN (0 only when --execute is passed explicitly)
#        LIB_ARGS (array of the positional arguments, in order)
# Fails: unknown flag  → usage + non-zero exit (never silently ignored)
#        -h | --help   → usage + exit 0
# Scripts may override `usage_banner` (dynamic dispatch picks theirs).
lib_parse_args() {
  DRY_RUN=1
  LIB_ARGS=()
  local want_help=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --execute) DRY_RUN=0 ;;
      -h|--help) want_help=1 ;;
      --*) die "unknown flag: $1 (supported: --execute; see -h)" ;;
      *) LIB_ARGS+=("$1") ;;
    esac
    shift
  done
  if (( want_help )); then usage_banner; exit 0; fi
}

# usage header shared by all staging scripts (scripts override for specifics)
usage_banner() {
  say "Usage: $0 [--execute]"
  say "  Default is DRY-RUN: prints the plan and exits 0 without changing anything."
  say "  --execute  actually perform the steps (requires operator confirmation)."
}

# record the deploy state (no secrets — sha lineage + timestamp only) so
# staging-rollback.sh can pin the PRIOR release by record, not by mtime
# (owner review 5901466828 P1)
record_deploy_state() {
  local CURRENT_SHA="$1" PREVIOUS_SHA="$2"
  if [[ $DRY_RUN -eq 1 ]]; then
    plan "record deploy state: current=$CURRENT_SHA previous=${PREVIOUS_SHA:-none}"
  else
    printf 'current=%s\nprevious=%s\ndeployed_at=%s\n' \
      "$CURRENT_SHA" "${PREVIOUS_SHA:-none}" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$IDEPOT_DEPLOY_STATE"
    printf '[EXEC] record deploy state -> %s (current=%s previous=%s)\n' \
      "$IDEPOT_DEPLOY_STATE" "$CURRENT_SHA" "${PREVIOUS_SHA:-none}"
  fi
}

# Serialize deploy, rollback, backup, restore and retention using the same
# directory inode lock. No lock or directory creation occurs during dry-run.
acquire_deployment_lock() {
  [[ $DRY_RUN -eq 0 ]] || return 0
  [[ "$IDEPOT_APP_ROOT" == /* && ! -L "$IDEPOT_APP_ROOT" ]] || die "unsafe application root"
  mkdir -p -- "$IDEPOT_APP_ROOT"
  [[ "$(realpath -- "$IDEPOT_APP_ROOT")" == "$IDEPOT_APP_ROOT" ]] || die "noncanonical application root"
  exec {IDEPOT_LOCK_FD}<"$IDEPOT_APP_ROOT"
  flock -n "$IDEPOT_LOCK_FD" || die "another deployment, backup or maintenance job holds the iDepot lock"
}
release_deployment_lock() {
  [[ $DRY_RUN -eq 0 ]] || return 0
  [[ -n "\${IDEPOT_LOCK_FD:-}" ]] || return 0
  flock -u "$IDEPOT_LOCK_FD"
  exec {IDEPOT_LOCK_FD}<&-
  unset IDEPOT_LOCK_FD
}

mark_verified_release() {
  # Only the real staging environment writes trusted health markers.
  [[ "$IDEPOT_APP_ROOT" == /home/lightworld/webapps/idepot-staging ]] || return 0
  [[ $EUID -eq 0 ]] || { warn "no root-managed health marker; retention blocked"; return 0; }
  local sha="$1" dir="$IDEPOT_APP_ROOT/.verified-releases" temp
  [[ "$sha" =~ ^[0-9a-f]{7,40}$ ]] || die "invalid verified release SHA"
  [[ ! -L "$dir" ]] || die "unsafe health marker directory"
  install -d -m 0700 -- "$dir"
  [[ "$(realpath -- "$dir")" == "$dir" && "$(stat -c %u "$dir")" == 0 ]] || die "untrusted marker directory"
  temp="$(mktemp "$dir/.marker-XXXXXX")"
  printf '%s\n' "$sha" > "$temp"
  chmod 600 "$temp"
  mv -Tf -- "$temp" "$dir/$sha"
}
