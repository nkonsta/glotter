-- Optimize read-path RLS policies for translations, translation_keys, and
-- project_languages so Postgres evaluates caller permissions once per query
-- (via STABLE set-returning InitPlans) instead of calling SECURITY DEFINER
-- helpers for every candidate row. Preserves same-project key/language scope
-- integrity and all existing authorization guarantees.
-- Designed for Supabase/Postgres.

BEGIN;

-- Set-returning helpers evaluated once per statement for the current user.
-- Pinned empty search_path with fully-qualified names (Supabase lint 0011).
CREATE OR REPLACE FUNCTION public.user_accessible_project_ids()
RETURNS SETOF UUID
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = ''
AS $$
  SELECT p.id
  FROM public.projects p
  WHERE EXISTS (
    SELECT 1
    FROM public.platform_admins pa
    WHERE pa.user_id = (SELECT auth.uid())
  )
  UNION
  SELECT pm.project_id
  FROM public.project_members pm
  WHERE pm.user_id = (SELECT auth.uid());
$$;

CREATE OR REPLACE FUNCTION public.user_viewable_project_language_ids()
RETURNS SETOF UUID
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = ''
AS $$
  SELECT pl.id
  FROM public.project_languages pl
  WHERE EXISTS (
    SELECT 1
    FROM public.platform_admins pa
    WHERE pa.user_id = (SELECT auth.uid())
  )
  OR EXISTS (
    SELECT 1
    FROM public.project_members pm
    WHERE pm.project_id = pl.project_id
      AND pm.user_id = (SELECT auth.uid())
      AND (
        pm.role = 'owner'
        OR (pm.view_languages IS NOT NULL AND pl.language_code = ANY(pm.view_languages))
      )
  );
$$;

REVOKE EXECUTE ON FUNCTION public.user_accessible_project_ids() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.user_viewable_project_language_ids() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.user_accessible_project_ids() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.user_viewable_project_language_ids() TO authenticated, service_role;

-- Project Languages: evaluate SELECT membership once and scope owner mutations
-- to write commands so SELECT does not redundantly invoke is_project_owner().
DROP POLICY IF EXISTS view_project_languages ON public.project_languages;
CREATE POLICY view_project_languages ON public.project_languages
  FOR SELECT
  TO authenticated
  USING (project_id IN (SELECT * FROM public.user_accessible_project_ids()));

DROP POLICY IF EXISTS owners_manage_languages ON public.project_languages;
DROP POLICY IF EXISTS owners_insert_languages ON public.project_languages;
DROP POLICY IF EXISTS owners_update_languages ON public.project_languages;
DROP POLICY IF EXISTS owners_delete_languages ON public.project_languages;
CREATE POLICY owners_insert_languages ON public.project_languages
  FOR INSERT
  TO authenticated
  WITH CHECK (public.is_project_owner(project_id));
CREATE POLICY owners_update_languages ON public.project_languages
  FOR UPDATE
  TO authenticated
  USING (public.is_project_owner(project_id))
  WITH CHECK (public.is_project_owner(project_id));
CREATE POLICY owners_delete_languages ON public.project_languages
  FOR DELETE
  TO authenticated
  USING (public.is_project_owner(project_id));

-- Translation Keys: evaluate SELECT membership once and scope owner mutations
-- to write commands so SELECT does not redundantly invoke is_project_owner().
DROP POLICY IF EXISTS view_translation_keys ON public.translation_keys;
CREATE POLICY view_translation_keys ON public.translation_keys
  FOR SELECT
  TO authenticated
  USING (project_id IN (SELECT * FROM public.user_accessible_project_ids()));

DROP POLICY IF EXISTS owners_manage_keys ON public.translation_keys;
DROP POLICY IF EXISTS owners_insert_keys ON public.translation_keys;
DROP POLICY IF EXISTS owners_update_keys ON public.translation_keys;
DROP POLICY IF EXISTS owners_delete_keys ON public.translation_keys;
CREATE POLICY owners_insert_keys ON public.translation_keys
  FOR INSERT
  TO authenticated
  WITH CHECK (public.is_project_owner(project_id));
CREATE POLICY owners_update_keys ON public.translation_keys
  FOR UPDATE
  TO authenticated
  USING (public.is_project_owner(project_id))
  WITH CHECK (public.is_project_owner(project_id));
CREATE POLICY owners_delete_keys ON public.translation_keys
  FOR DELETE
  TO authenticated
  USING (public.is_project_owner(project_id));

-- Translations: check viewable language via an uncorrelated InitPlan while
-- preserving the same-project key/language scope guarantee.
DROP POLICY IF EXISTS view_translations ON public.translations;
CREATE POLICY view_translations ON public.translations
  FOR SELECT
  TO authenticated
  USING (
    project_language_id IN (SELECT * FROM public.user_viewable_project_language_ids())
    AND EXISTS (
      SELECT 1
      FROM public.translation_keys tk
      JOIN public.project_languages pl
        ON pl.id = translations.project_language_id
       AND pl.project_id = tk.project_id
      WHERE tk.id = translations.key_id
    )
  );

COMMIT;

-- Rollback:
-- Recreate view_project_languages, owners_manage_languages,
-- view_translation_keys, owners_manage_keys, and view_translations using
-- is_project_member(), is_project_owner(), and can_view_language(), then drop
-- public.user_accessible_project_ids() and
-- public.user_viewable_project_language_ids().
