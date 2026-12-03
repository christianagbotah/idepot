#!/usr/bin/env bash
# Package an iDepot staging release OFF the VPS (docs/staging/staging-runbook.md
# CAPACITY GATE: the VPS must not run the monorepo build).
#
#   scripts/deploy/package-release.sh <git-sha> [--execute] [--skip-tests] [--skip-install]
#
# --skip-install reuses the already-installed node_modules (hermetic packaging
# tests run the packager inside the test suite, where a mid-suite npm ci would
# race the parallel test files; the runbook's real release ALWAYS clean-installs).
# Produces, next to the repo (or --out-dir):
#   release-<short-sha>.tar.gz      — self-contained release
#   release-<short-sha>.SHA256SUMS  — per-file checksums
#   release-<short-sha>.PROVENANCE  — sha, git describe, builder, node/npm
#
# The tarball layout (what lands under releases/<sha>/ on the VPS):
#   api/dist                      — compiled NestJS API
#   api/package.json              — for runtime reference (deps are pre-installed)
#   api/node_modules/             — PRUNED production dependencies (no dev tools)
#   api/seed-staging.ts           — synthetic tenant seeder (runs with pinned tsx)
#   api/DEPLOY_SHA                — release identity read by /api/health
#   web/                          — Next.js standalone build (server.js, .next/static, public)
#   web/DEPLOY_SHA                — release identity for the web process
#   migrations/                   — infra/migrations SQL + runner (for tsx)
#   runner/                       — pinned tsx runtime for migrations/seeder
#   pm2/idepot-staging.ecosystem.config.cjs
#   deploy/                       — preflight/deploy/smoke/rollback/backup scripts
#   PROVENANCE.txt
#
# DRY-RUN by default (prints the plan); --execute builds.
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
# owner review 5901466828 P0-1: this script uses say/plan/warn/die — source the
# shared helpers instead of calling commands that do not exist in this shell.
source "$DIR/lib.sh"

cd "$DIR/../.."

SHA=""
EXECUTE=0
SKIP_TESTS=0
SKIP_INSTALL=0
OUT_DIR="$PWD/dist/releases"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --execute) EXECUTE=1 ;;
    --skip-tests) SKIP_TESTS=1 ;;
    --skip-install) SKIP_INSTALL=1 ;;
    --out-dir) OUT_DIR="${2:-}"; [[ -n "$OUT_DIR" ]] || die "--out-dir needs a value"; shift ;;
    -h|--help) sed -n '2,28p' "$0"; exit 0 ;;
    --*) die "unknown flag: $1 (supported: --execute --skip-tests --skip-install --out-dir DIR)" ;;
    *) [[ -n "$SHA" ]] && die "unexpected extra argument: $1 (one <git-sha> only)"
       SHA="$1" ;;
  esac
  shift
done
[[ -n "$SHA" ]] || { usage_banner >&2; sed -n '2,28p' "$0" >&2; echo "usage: $0 <git-sha> [--execute] [--skip-tests] [--out-dir DIR]" >&2; exit 2; }

# resolve + verify the SHA exists in this checkout's object store
FULL_SHA="$(git rev-parse --verify "$SHA^{commit}")" || { echo "unknown commit: $SHA" >&2; exit 2; }
SHORT_SHA="$(git rev-parse --short=12 "$FULL_SHA")"
DESCRIBE="$(git describe --tags --always --dirty=-dirty "$FULL_SHA" 2>/dev/null || echo "$SHORT_SHA")"

say "iDepot release packaging"
say "  commit : $FULL_SHA ($DESCRIBE)"
say "  output : $OUT_DIR"
say "  tests  : $([[ $SKIP_TESTS -eq 1 ]] && echo SKIPPED || echo full-verification)"

if [[ $EXECUTE -ne 1 ]]; then
  say ""
  plan "verify working tree is clean at $SHORT_SHA"
  plan "npm ci (clean-room install from package-lock.json)"
  plan "verification: lint, typecheck:clean, build, unit tests, integration tests, migration smoke"
  plan "assemble release tree: api dist + pruned prod node_modules, web standalone, migrations, seed, deploy scripts, pm2 config"
  plan "write PROVENANCE + SHA256SUMS; tar.gz the tree"
  say ""
  say "re-run with --execute to build."
  exit 0
fi

# ---------------------------------------------------------------- 1. clean tree
# Benchmark integration tests rewrite these tracked evidence JSON snapshots.
# They are NOT part of the runtime release artifact. Exclude only these
# precise generated files; any other tracked/untracked change fails closed.
# In particular, never ignore changes in app, migration or deploy source.
NON_BUILD_DIRTY="$(git status --porcelain -- . \
  ':(exclude)benchmarks/phase4-posting/results/latest.json' \
  ':(exclude)benchmarks/sale-posting/results/latest.json' \
  ':(exclude)benchmarks/offline-chaos/results/latest.json')"
if [[ -n "$NON_BUILD_DIRTY" ]]; then
  # Print ONLY modified path names (never contents or secrets). This makes
  # CI-generated output regressions diagnosable while keeping the gate strict.
  printf '[FAIL] non-benchmark modified paths:\n%s\n' "$NON_BUILD_DIRTY" >&2
  die "working tree has non-benchmark modifications — commit or stash before packaging"
fi
[[ "$(git rev-parse HEAD)" == "$FULL_SHA" ]] || die "HEAD is not $FULL_SHA — checkout the exact SHA first (git checkout $FULL_SHA)"

# ---------------------------------------------------------------- 2. install
if [[ $SKIP_INSTALL -eq 1 ]]; then
  warn "--skip-install: reusing the current node_modules (hermetic packaging tests only — the runbook's release ALWAYS clean-installs)"
  [[ -d node_modules ]] || die "--skip-install needs an already-installed tree (npm ci first)"
else
  say "[1/6] clean-room install"
  npm ci
fi

# ---------------------------------------------------------------- 3. verify
if [[ $SKIP_TESTS -eq 1 ]]; then
  warn "--skip-tests: release is NOT test-verified (emergency rebuilds only)"
else
  say "[2/6] full verification (the exact CI sequence)"
  npm run lint
  npm run typecheck:clean
  npm run build
  npm test
  npm run test:integration
  # the migration smoke needs a PostgreSQL legacy_raw target — CI provides the
  # service; a self-contained release build provisions a disposable embedded one
  if [[ -n "${IDEPOT_MIGRATION_PG_ADMIN_URL:-}" ]]; then
    npm run migration:smoke
  else
    node scripts/deploy/run-smoke-embedded.mjs
  fi
fi

# ---------------------------------------------------------------- 4. assemble
say "[3/6] assembling release tree"
STAGE="$(mktemp -d)/release-$SHORT_SHA"
mkdir -p "$STAGE"/{api,web,migrations,pm2,deploy,seed,runner}

# API: dist + manifest, then PRUNED production node_modules
cp -r apps/api/dist "$STAGE/api/dist"
cp apps/api/package.json "$STAGE/api/package.json"
mkdir -p "$STAGE/api/node_modules"
# copy the production dependency closure from the workspace root node_modules;
# the api's runtime imports are @idepot/* workspaces + external prod deps.
node - <<'EOF' > /tmp/prod-deps.txt
// Production dependency closure for the release archive (review 5901466828
// P0-6: the API boots ONLY if every runtime import resolves from the archive).
// - walks node_modules packages (dependencies + the linux-x64-gnu platform
//   optionals that napi-rs packages like @node-rs/argon2 ship their binary in)
// - walks @idepot/* WORKSPACE packages too (their external deps were missing
//   before: @idepot/auth needs @node-rs/argon2 + jsonwebtoken, etc.)
const fs = require('fs');
const path = require('path');
const seen = new Set();
const seenWs = new Set();
const out = new Set();
const pgClosure = new Set();
const wsList = [];
const manifestAt = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
function walkDeps(deps, into) {
  for (const d of Object.keys(deps || {})) {
    if (d.startsWith('@idepot/')) { addWorkspace(d); continue; }
    if (fs.existsSync(path.join('node_modules', d))) add(d, into);
  }
}
function add(pkg, into) {
  if (seen.has(pkg)) return; seen.add(pkg);
  let m;
  try { m = manifestAt(path.join('node_modules', pkg, 'package.json')); } catch { return; }
  out.add(pkg);
  if (into) into.add(pkg);
  walkDeps(m.dependencies, into);
  // platform binaries ship as optionalDependencies — keep only the build
  // platform (linux x64 glibc, what the VPS runs); everything else (darwin,
  // win32, arm...) is dead weight or an npm-install no-op in the archive
  for (const d of Object.keys(m.optionalDependencies || {})) {
    if (d.includes('linux-x64-gnu') && fs.existsSync(path.join('node_modules', d))) add(d, into);
  }
}
function addWorkspace(wsName) {
  if (seenWs.has(wsName)) return; seenWs.add(wsName);
  const ws = wsName.replace('@idepot/', '');
  let m;
  for (const base of ['packages', 'apps']) {
    const p = path.join(base, ws, 'package.json');
    if (fs.existsSync(p)) { m = manifestAt(p); break; }
  }
  if (!m) return;
  wsList.push(ws);
  walkDeps(m.dependencies);
}
// api runtime deps (its own manifest: @idepot/* + external)
const api = manifestAt('apps/api/package.json');
for (const d of Object.keys(api.dependencies || {})) {
  if (d.startsWith('@idepot/')) addWorkspace(d);
  else if (fs.existsSync(path.join('node_modules', d))) add(d);
}
// additional workspaces the release ships by design (owner layout) — walk
// their external deps too so nothing is missing at boot
for (const ws of ['migration', 'config']) addWorkspace('@idepot/' + ws);
// migration runner runtime (tsx lives in the root devDeps; ship it pinned).
// FRESH seen set — pg is also an api dep, so the shared pass above would
// otherwise skip recording its closure.
seen.clear();
for (const d of ['pg', 'dotenv']) if (fs.existsSync(path.join('node_modules', d))) add(d, pgClosure);
// seeder runtime deps (seed-staging.ts runs from api/ via the pinned tsx and
// resolves from api/node_modules — review P0-6: supertest + @nestjs/testing
// are devDependencies and were never shipped, so the release seeder could not
// even import). Only `out` (api/node_modules) — NOT the migrations closure.
seen.clear();
for (const d of ['supertest', '@nestjs/testing']) if (fs.existsSync(path.join('node_modules', d))) add(d);
console.log([...out].sort().join('\n'));
fs.writeFileSync('/tmp/pg-deps.txt', [...pgClosure].sort().join('\n') + '\n');
fs.writeFileSync('/tmp/ws-deps.txt', [...new Set(wsList)].sort().join('\n') + '\n');
EOF
# NOTE: -rL everywhere below — the release tree must be SYMLINK-FREE. npm
# workspaces install @idepot/* and some hoisted deps as RELATIVE SYMLINKS
# (../../packages/auth) that cannot resolve inside the extracted tarball
# (owner review 5901466828 P0-6: check runtime symlinks/deps from the archive).
while read -r dep; do
  [[ -z "$dep" || "$dep" == ".."* ]] && continue
  mkdir -p "$STAGE/api/node_modules/$(dirname "$dep")"
  cp -rL "node_modules/$dep" "$STAGE/api/node_modules/$dep"
done < /tmp/prod-deps.txt
# workspace packages the api + seeder import at runtime (dist imports
# @idepot/... via api/node_modules) — the WALKER's list (the API's own
# @idepot/* imports plus the by-design migration/config extras), copied as
# dereferenced REAL directories, never broken symlinks
mkdir -p "$STAGE/api/node_modules/@idepot"
while read -r ws; do
  [[ -z "$ws" ]] && continue
  if [[ -d "node_modules/@idepot/$ws" ]]; then
    cp -rL "node_modules/@idepot/$ws" "$STAGE/api/node_modules/@idepot/$ws"
  else
    die "workspace package node_modules/@idepot/$ws missing — run npm ci first"
  fi
done < /tmp/ws-deps.txt
# release identity read by the API's /api/health at runtime (per-release fact,
# never a stale env var) — owner review 5901466828 P0-4/P0-3
printf '%s\n' "$SHORT_SHA" > "$STAGE/api/DEPLOY_SHA"
printf '%s\n' "$SHORT_SHA" > "$STAGE/web/DEPLOY_SHA"

# pinned tsx runtime for the migration runner + seeder.
# owner review 5901466828 P0-6: the runner must be a REAL install layout —
# runner/node_modules/{tsx,esbuild,get-tsconfig,@esbuild/linux-x64} plus a
# working runner/node_modules/.bin/tsx symlink — so
# `node runner/node_modules/.bin/tsx migrations/run.ts` resolves everything.
TSX_VERSION="$(node -p "require('./node_modules/tsx/package.json').version")"
mkdir -p "$STAGE/runner/node_modules/.bin"
cat > "$STAGE/runner/package.json" <<EOF
{ "name": "idepot-release-runner", "private": true, "type": "module",
  "dependencies": { "tsx": "$TSX_VERSION" } }
EOF
for dep in tsx esbuild get-tsconfig; do
  [[ -d "node_modules/$dep" ]] && cp -rL "node_modules/$dep" "$STAGE/runner/node_modules/$dep"
done
if [[ -d node_modules/@esbuild ]]; then
  mkdir -p "$STAGE/runner/node_modules/@esbuild"
  for platform in node_modules/@esbuild/*; do
    [[ -d "$platform" ]] && cp -rL "$platform" "$STAGE/runner/node_modules/@esbuild/$(basename "$platform")"
  done
fi
ln -s ../tsx/dist/cli.mjs "$STAGE/runner/node_modules/.bin/tsx"

# the migration runner lives at migrations/run.ts and imports 'pg' — it needs
# the pg closure resolvable from ITS own directory (review P0-6: the runner
# never reached a working import in the extracted tarball before)
mkdir -p "$STAGE/migrations/node_modules"
while read -r dep; do
  [[ -z "$dep" ]] && continue
  mkdir -p "$STAGE/migrations/node_modules/$(dirname "$dep")"
  cp -rL "$STAGE/api/node_modules/$dep" "$STAGE/migrations/node_modules/$dep" 2>/dev/null || true
done < /tmp/pg-deps.txt

# Web: Next.js standalone in a MONOREPO traces the workspace root — the tree is
# <standalone>/apps/web/server.js (+ .next) with the traced node_modules at
# <standalone>/node_modules (relative resolution must stay intact — review
# 5901466828 P0-6). The whole standalone root is copied as web/ and PM2 runs
# `apps/web/server.js` with cwd = current/web.
if [[ -d apps/web/.next/standalone/apps/web ]]; then
  cp -r apps/web/.next/standalone/. "$STAGE/web/"
  mkdir -p "$STAGE/web/apps/web/.next"
  [[ -d apps/web/.next/static ]] && cp -r apps/web/.next/static "$STAGE/web/apps/web/.next/static"
  [[ -d apps/web/public ]] && cp -r apps/web/public "$STAGE/web/apps/web/public"
else
  die "apps/web/.next/standalone/apps/web missing — did `npm run build` run with output:'standalone'?"
fi

# migrations, seeder (INSIDE api/ so @idepot/* resolve from api/node_modules), deploy scripts, pm2 config
cp -r infra/migrations/*.sql infra/migrations/run.ts infra/migrations/runner.ts "$STAGE/migrations/" 2>/dev/null || true
cp scripts/deploy/seed-staging.ts "$STAGE/api/seed-staging.ts"
cp scripts/deploy/*.sh scripts/deploy/staging-retention.py "$STAGE/deploy/"
cp infra/pm2/idepot-staging.ecosystem.config.cjs "$STAGE/pm2/"

# ---------------------------------------------------------------- 5. provenance
say "[4/6] provenance + checksums"
cat > "$STAGE/PROVENANCE.txt" <<EOF
idepot staging release
  commit      : $FULL_SHA
  describe    : $DESCRIBE
  built-by    : $(id -un)@$(hostname) ($(uname -srm))
  node/npm    : $(node --version) / $(npm --version)
  built-at    : $(date -u +%Y-%m-%dT%H:%M:%SZ)
  verification: $([[ $SKIP_TESTS -eq 1 ]] && echo "SKIPPED (--skip-tests)" || echo "lint + typecheck:clean + build + unit tests + integration tests + migration smoke (the exact CI sequence)")
  install    : $([[ $SKIP_INSTALL -eq 1 ]] && echo "REUSED existing node_modules (--skip-install — hermetic packaging test mode; CI reproduces the clean-room install from package-lock.json on the pushed head)" || echo "clean-room npm ci from package-lock.json")
  policy      : dry-run-default deploy; releases/<sha>/ + current symlink; additive-only migrations
  runner      : tsx $TSX_VERSION pinned under runner/node_modules
EOF
( cd "$STAGE" && find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS )

# ---------------------------------------------------------------- 6. tar
say "[5/6] tarball"
mkdir -p "$OUT_DIR"
TARBALL="$OUT_DIR/release-$SHORT_SHA.tar.gz"
( cd "$(dirname "$STAGE")" && tar -czf "$TARBALL" "$(basename "$STAGE")" )
( cd "$OUT_DIR" && sha256sum "$(basename "$TARBALL")" > "release-$SHORT_SHA.tar.gz.sha256" && cp "$STAGE/PROVENANCE.txt" "release-$SHORT_SHA.PROVENANCE.txt" && cp "$STAGE/SHA256SUMS" "release-$SHORT_SHA.SHA256SUMS" )

say "[6/6] done"
du -sh "$TARBALL"
say "  checksum: $(cut -d' ' -f1 "$OUT_DIR/release-$SHORT_SHA.tar.gz.sha256")"
say ""
say "Next: upload release-$SHORT_SHA.tar.gz to the VPS, then run"
say "  scripts/deploy/staging-preflight.sh          (read-only gate)"
say "  scripts/deploy/staging-deploy.sh release-$SHORT_SHA.tar.gz --execute"
