-- ============================================================
-- 0030_pg18_rollback_safe_rls.sql — PostgreSQL 18 rollback-safe
-- tenant RLS context handling.
--
-- DISCOVERED BY: the ADR-0005 role-isolation suite (Round 008) run
-- against the project's real PostgreSQL 18.x target (the VPS runs
-- PostgreSQL 18.1). PostgreSQL 16 reverts a rolled-back
-- transaction-local set_config() to the UNSET state, so
-- current_setting('app.tenant_id', true) returns NULL and the RLS
-- predicate filters every row (no tenant context -> see nothing).
-- PostgreSQL 18 instead leaves the setting as an EMPTY STRING after
-- the rollback, so the same predicate raises
--   invalid input syntax for type uuid: ""
-- on the first uncontexted query of that session instead of
-- returning zero rows. The intended security property is "no
-- context -> see nothing" on EVERY supported version.
--
-- FIX (additive only, no earlier migration is edited): re-create
-- every policy whose expression casts current_setting('app.tenant_id',
-- true) to uuid with a rollback-safe NULLIF wrapper:
--   NULLIF(current_setting('app.tenant_id', true), '')::uuid
-- Semantics are IDENTICAL on PostgreSQL 16 (NULL -> NULL -> no rows)
-- and 18 ('' -> NULL -> no rows). Future migrations must use the
-- NULLIF form directly.
--
-- NUMBERING: 0030 deliberately leaves 0023-0029 unused here — the
-- unmerged Phase 7a branch owns 0023-0025 after the coordinated
-- renumbering (owner PR #20 took 0022_phase6_tenancy_lookup). Gaps
-- are harmless; migrations apply in filename order and checksums are
-- content-based.
-- ============================================================

DO $do$
DECLARE
  pol       record;
  qual      text;
  chk       text;
  new_qual  text;
  new_chk   text;
  roles_sql text;
  cmd_sql   text;
  needle    constant text := 'current_setting(''app.tenant_id''';
  wrapper   constant text := 'NULLIF(current_setting(''app.tenant_id''';
BEGIN
  FOR pol IN
    SELECT p.oid,
           p.polrelid,
           p.polname,
           p.polcmd,
           p.polroles,
           p.polqual,
           p.polwithcheck
      FROM pg_policy p
  LOOP
    qual := coalesce(pg_get_expr(pol.polqual,    pol.polrelid), '');
    chk  := coalesce(pg_get_expr(pol.polwithcheck, pol.polrelid), '');

    -- only rewrite the unsafe pattern itself; anything already carrying the
    -- NULLIF wrapper (or not referencing the tenant GUC at all) is untouched,
    -- which also makes this migration idempotent
    new_qual := qual;
    new_chk  := chk;
    IF position(needle in new_qual) > 0 AND position(wrapper in new_qual) = 0 THEN
      new_qual := replace(new_qual,
        $e$current_setting('app.tenant_id'::text, true)$e$,
        $n$NULLIF(current_setting('app.tenant_id'::text, true), '')$n$);
    END IF;
    IF position(needle in new_chk) > 0 AND position(wrapper in new_chk) = 0 THEN
      new_chk := replace(new_chk,
        $e$current_setting('app.tenant_id'::text, true)$e$,
        $n$NULLIF(current_setting('app.tenant_id'::text, true), '')$n$);
    END IF;
    CONTINUE WHEN new_qual = qual AND new_chk = chk;

    -- preserve the policy's role list (PUBLIC when polroles = {0})
    IF pol.polroles = ARRAY[0]::oid[] THEN
      roles_sql := '';
    ELSE
      SELECT string_agg(format('%I', r.rolname), ', ')
        INTO roles_sql
        FROM pg_roles r
       WHERE r.oid = ANY (pol.polroles);
    END IF;
    cmd_sql := CASE pol.polcmd
                 WHEN 'r' THEN ' FOR SELECT'
                 WHEN 'a' THEN ' FOR INSERT'
                 WHEN 'w' THEN ' FOR UPDATE'
                 WHEN 'd' THEN ' FOR DELETE'
                 ELSE ''  -- '*' (ALL) renders with no FOR clause
               END;

    EXECUTE format('DROP POLICY %I ON %s', pol.polname, pol.polrelid::regclass);
    EXECUTE format(
      'CREATE POLICY %I ON %s%s%s USING (%s)%s',
      pol.polname,
      pol.polrelid::regclass,
      cmd_sql,
      CASE WHEN roles_sql = '' THEN '' ELSE ' TO ' || roles_sql END,
      new_qual,
      CASE WHEN new_chk = '' THEN '' ELSE ' WITH CHECK (' || new_chk || ')' END
    );
    RAISE NOTICE 'rewrote policy % on % for PG18 rollback safety',
      pol.polname, pol.polrelid::regclass;
  END LOOP;
END
$do$;
