# iDepot VPS storage and release retention policy

## Scope and authority

Canonical source: christianagbotah/idepot. All active work targets owner PR #20, branch review/phase6-deploy-20261130. No fork builds, releases or deployments. Lightworld Central CI/CD is the authorized build channel; GitHub is the durable source and published-release store. Do not change visibility or enable GitHub-hosted Actions. Native artifacts require authorized compatible platform runners. Production VPS consumes verified runtime-only archives, not development trees or dependency compilation caches.

The historical legacy depot application has no immutable release layout and is strictly protected. This retention implementation is limited to the explicitly provisioned next-generation staging root. Do not point it at legacy or another project. A future production deployment needs its own independently scoped, reviewed root, lock, health markers and recovery evidence before automatic cleanup can be enabled.

## Retention and safe removal

Retain the current release and previous known-good release for each environment; no age-based rollback selection. Additional releases are retained if an active investigation, migration, dependency, absent health marker, missing artifact, incomplete recovery proof or other uncertainty prevents safe pruning. Unknown files are never silently discarded. Never delete backup sets, databases, transaction history, documents, media, uploads, financial data, configuration, credentials, active dependencies, models, unique local changes or source history as part of release retention.

The staging deploy, rollback, backup and restore scripts share an exclusive nonblocking directory-inode flock. Staging retention runs automatically after successful health checks and releases/reacquires the lock, so a competing deployment blocks cleanup. Dry-run is the default:

    sudo python3 scripts/deploy/staging-retention.py

Execution (only after approval and on an actual provisioned staging host):

    sudo python3 scripts/deploy/staging-retention.py --execute

The implementation requires the exact root, root-managed non-writable release directories, a matching current link/state, and two known-good health markers. Each candidate must be an immutable SHA-named directory with complete matching per-file checksums, no unsafe symlink, no nested mount or open reference, and no other staging symlink referencing it. A private root-managed receipt under .retention-evidence/<short-sha>.json must attest that the exact canonical GitHub release archive was restore-tested, external service/configuration/scheduled-job/CI references reviewed, and backup and rollback capability verified. The receipt is created by the authorized release/recovery operator after checking the full manifest and actual archive restoration; do not fabricate or auto-approve receipts. Required fields: repository, commit (full SHA), tag, asset (release-<short-sha>.tar.gz), archive_sha256, manifest_sha256, restore_verified, external_references_reviewed, backup_and_rollback_verified. The last three fields must be true only after evidence exists. The script streams the published release from GitHub and checks its SHA-256 before deletion. Temporary Actions artifacts and historical fork releases do not qualify.

If the recovery/ownership/health check is incomplete, cleanup refuses the candidate and reports a nonzero status. No forced pruning, global Docker prune, unscoped recursive deletion, or database expiration. Audit records are private JSON lines under the staging root; coordinate rotation/compression with the existing central log policy after verified off-server preservation. Do not install an independent server-wide timer. The existing central storage watcher is advisory; run the project dry-run as part of its reviewed maintenance intake and execute only when all gates pass. Current and prior release must be independently recoverable before any future production cutover.

## Storage thresholds

Below 65% healthy; 65–75% monitor; 75–85% warning; 85–90% mandatory verified cleanup; 90% and above critical. Respect central resource admission and defer discretionary builds at critical utilization. No deletion of protected data merely to reach a threshold.

## Backup and rollback verification

The staging backup script never expires backup files by count or age. A separate approved backup lifecycle requires checksums, restoration proof, off-server availability and authorized retention. The restore checker fails on restore errors or a zero-tenant result, and its scratch database is cleaned on all exit paths. Rollback uses the recorded known-good release, verifies its checksums in the real staging environment and never deletes releases. Record exact-SHA health, database, worker, authentication, media, business workflow, restore and rollback evidence before claiming release certification.

## Evidence and current limitations

Project-specific audit and exact filesystem paths, bytes, checksums, historical artifacts and operational details remain in restricted VPS evidence, not this public repository. No next-generation deployment or published canonical release was present at the initial policy audit. Legacy HTTP/TLS availability is not full authenticated application or backup certification. The policy implementation and synthetic retention tests do not certify a real deployment; Central CI onboarding and full regression, real artifact recovery and rollback rehearsal remain mandatory.
