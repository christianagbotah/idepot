# Owner intake — Directive 010 candidate (2026-11-30)

Recovered candidate `ad1ecb9` (documentation child of reported-tested `b1fa55e`). This owner-review branch is NOT release approved. No production changes have been made.

## Corrections prepared for independent review

- Require environment database CONNECT isolation in production migrations: revoke inherited PUBLIC/shared-group CONNECT on the target database, grant the dedicated environment role, reject explicit peer-role access, preserve database ownership. Two-way negative real-password connections added to `pg-role-isolation.integration.test.ts`. This does NOT terminate existing sessions or alter other databases. Every iDepot database sharing a cluster must independently receive the ACL policy before traffic is allowed; separately confirm existing sessions, HBA and privileged role configuration. Prefer dedicated clusters where operators cannot ensure every peer database is isolated.
- Replace in-memory assistant request counters with PostgreSQL reservations in additive migration `0031_ai_assistant_usage.sql`, tenant RLS, transaction-scoped advisory lock and tenant UTC day/user sliding-minute windows. Quota counts requests, not provider tokens or monetary spend. Retention/cleanup policy, token budget and multi-node stress evidence remain outstanding. No edits to earlier migrations.
- Reject image OCR explicitly regardless of text provider configuration; correct the UI text. Pasted invoice text remains a review-only draft. Actual vision/OCR transport, validated image inputs, provenance and consent remain unimplemented.
- Prevent financial intelligence access without `financial-report:read`; assistant cash/profit intents require that permission, and briefing sections independently enforce their source permissions. Procurement-only account regression added.
- Native build workflows use Node 24 consistent with the root CI and engine requirements rather than unsupported Node 20. Native build and signing evidence are still outstanding.

## Verification in this review environment

Source syntax parsing (global TypeScript compiler API), native workflow YAML parsing, `git diff --check` and original archive manifest validation passed. Dependency installation failed (`npm ci --offline`: ENOTCACHED); DNS for GitHub and npm registry unavailable. These are static checks, NOT a complete semantic typecheck, lint, migration run, test execution or security audit. All added regressions MUST run on a clean Node 24/PG16+18 environment before approval. The prior 331 unit / 522 integration records apply only to the contributor's previous head, not this branch.

## Required integration order

1. On an authenticated development workstation, import only the reviewed candidate branch and preserve its original commit IDs. Never publish raw backups or unrelated legacy refs. Scan full candidate history and the new diff for secrets and client data before publication.
2. Fetch current owner main (`09898be` at intake), compare ancestry, merge into a NEW integration branch; never force-push main. The recovered combined candidate is missing that commit. Keep the owner-approved discounted sale/return/reversal regression and reconcile the competing COGS date semantics with authoritative journal/stock evidence, including backdated returns. Do not silently choose either side of an accounting conflict.
3. Run full clean CI, migration ordering (including 0031), PG16/18 RLS and CONNECT, quota concurrency, AI authorization, accounting and native platform gates. Record exact SHA evidence. Further review provider-generated answer fidelity, role-specific alert visibility, actual OCR, offline/hardware real device operation and staging capacity.
4. Only after independent review, publish a draft PR and consider staging. No client-data migration or legacy depot1 changes are authorized by this review.
