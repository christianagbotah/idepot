# Lightworld Central CI handoff — iDepot

Current canonical source: christianagbotah/idepot, draft PR #20, review/phase6-deploy-20261130.
GitHub Actions are disabled at repository level. Original hosted workflows are archived byte-for-byte under historical-github-actions/ for porting their gate definitions only. Do not activate them, and do not use the historic fork release.

## Enrollment requirements (not yet implemented or executed)

The Central CI control plane at https://ci.lightworldtech.com currently admits Python-only fixed profiles and has no registered iDepot project. Do not label a Python or documentation-only job an iDepot build. The central administrator must provision a reviewed fixed Node 24/npm workspace profile and compatible isolated database test services before enrollment. Use a dedicated non-root executor, a root-controlled immutable exact-SHA checkout, verified source archive and lockfile-keyed offline dependency store; no deployment credentials, host PostgreSQL socket, production application mounts, arbitrary privileged repository hooks or uncontrolled network access. Keep existing host capacity and concurrency policy intact; a job must remain queued when there are no admissible slots.

## Mandatory exact-head gates

1. Confirm canonical repo and immutable candidate SHA, check Git history and complete inventory; require no undisclosed changes to applied migrations. Scan full history with pinned checksum-verified gitleaks and reviewed allowlists; no unreviewed findings.
2. Node 24, clean npm ci from the pinned lockfile, approve only reviewed postinstall binaries (esbuild, embedded-postgres platform binary, swc as applicable). Check schema parity using scripts/schema_diff.py, 66/66 expected.
3. Run npm run lint, npm run typecheck:clean, npm run build, npm test, npm run test:integration, npm run migration:smoke. Retain complete test JSON and per-file inventory; reconcile counts against 331/522 D010 historical evidence and all subsequent additions, never reduce coverage or disable tests.
4. Execute full regression against isolated PostgreSQL 16 and 18 (IDEPOT_TEST_PG_ADMIN_URL for external test server; no production databases). Validate 27 migration files from zero and idempotent rerun, and prior 0030 upgrade ordering; checksum drift hard-fails. Verify two-way real authenticated environment CONNECT denial, RLS, empty/absent/malformed tenant context, role upgrade and pooled reuse, all financial settlement and reconciliation invariants, and deployment hermetic regression. Synthetic isolated MySQL staging fixture; never use customer data.
5. Dependency audit policy: runtime high/critical hard-fail; all chains critical hard-fail; triage all high dev findings with expiry. Use an approved current advisory feed and fail if unavailable; do not pass by using stale offline audit results.
6. Exact-SHA verified runtime-only artifact with manifest, SHA256 checksums, build provenance, tests and rollback evidence, only following successful gates. No production/staging deployment until owner-approved capacity, DNS, restore rehearsal and UAT; current+one verified rollback release per independently deployed service.
7. Windows/macOS and Android/iOS builds require separately authorized matching native runners; use the archived recipes for toolchain and signing requirements. Central Linux is not evidence of macOS/iOS or physical POS hardware testing. No GitHub-hosted runners or claims without actual artifacts.

Review the full archived verification recipes and existing scripts/deploy/ before implementing the trusted central profile. This contract describes required gates; it is not a runnable trusted profile, an enrollment record, or CI evidence.

Storage-policy gate: run `python3 scripts/deploy/test_staging_retention.py -v` in an isolated test container (synthetic temporary fixtures only; tests mock trusted UID to the non-root runner), and check all changed shell scripts with bash -n. Real artifact downloads/restore receipts and the deployment lock must be independently exercised before staging certification. Do not execute the staging retention script against another application.
