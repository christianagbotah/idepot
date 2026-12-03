-- 0022_phase6_tenancy_lookup.sql
-- Security: remove table-owner/migration DB connections from HTTP auth.
-- Only allow the RLS-subject application role to call narrowly scoped,
-- SECURITY DEFINER tenant resolvers; never allow arbitrary owner SQL.
-- This is additive and does not modify earlier immutable migrations.

CREATE OR REPLACE FUNCTION public.idepot_resolve_active_tenant(p_slug text)
RETURNS TABLE (id uuid, slug text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT t.id, t.slug
  FROM public.tenant AS t
  WHERE t.slug = p_slug AND t.status = 'active'
  LIMIT 1
$function$;

CREATE OR REPLACE FUNCTION public.idepot_resolve_tenant_slug(p_tenant_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT t.slug
  FROM public.tenant AS t
  WHERE t.id = p_tenant_id
  LIMIT 1
$function$;

REVOKE ALL ON FUNCTION public.idepot_resolve_active_tenant(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.idepot_resolve_tenant_slug(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.idepot_resolve_active_tenant(text) TO idepot_app;
GRANT EXECUTE ON FUNCTION public.idepot_resolve_tenant_slug(uuid) TO idepot_app;

COMMENT ON FUNCTION public.idepot_resolve_active_tenant(text) IS
  'Limited pre-login resolution of active tenant UUID/slug; owned by migration role. Never grants direct tenant table owner access to HTTP runtime.';
COMMENT ON FUNCTION public.idepot_resolve_tenant_slug(uuid) IS
  'Limited tenant slug lookup for refresh tokens; all user/role authorization still runs in the RLS-subject UnitOfWork.';
