
-- Translation Management System – Full Schema v12
-- Clean install baseline: merges v11 structure + v2 per-language ACL + v12 optimizations
-- Compatible with Supabase (Postgres + Auth)

BEGIN;

--------------------------------------------------------------------------------
-- 1) Core Tables
--------------------------------------------------------------------------------

-- Projects
CREATE TABLE projects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  created_at TIMESTAMP DEFAULT NOW()
);

-- Project Languages
CREATE TABLE project_languages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID REFERENCES projects(id) ON DELETE CASCADE,
  language_code TEXT NOT NULL, -- 'en', 'es', etc.
  language_name TEXT,
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMP DEFAULT NOW(),
  UNIQUE(project_id, language_code)
);

-- Translation Keys
CREATE TABLE translation_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID REFERENCES projects(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  created_at TIMESTAMP DEFAULT NOW(),
  UNIQUE(project_id, key)
);

-- Translations
CREATE TABLE translations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  key_id UUID REFERENCES translation_keys(id) ON DELETE CASCADE,
  project_language_id UUID REFERENCES project_languages(id) ON DELETE CASCADE,
  value TEXT,
  updated_at TIMESTAMP DEFAULT NOW(),
  updated_by UUID REFERENCES auth.users(id),
  UNIQUE(key_id, project_language_id)
);

-- Project Members
CREATE TABLE project_members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID REFERENCES projects(id) ON DELETE CASCADE,
  user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member', -- 'owner', 'member'
  view_languages TEXT[], -- NULL = all (owners/admins)
  edit_languages TEXT[], -- NULL = all (owners/admins)
  created_at TIMESTAMP DEFAULT NOW(),
  UNIQUE(project_id, user_id)
);

-- Platform Admins
CREATE TABLE platform_admins (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id),
  created_at TIMESTAMP DEFAULT NOW()
);

-- Translation History
CREATE TABLE translation_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  translation_id UUID REFERENCES translations(id) ON DELETE CASCADE,
  old_value TEXT,
  new_value TEXT,
  updated_by UUID REFERENCES auth.users(id),
  updated_at TIMESTAMP DEFAULT NOW()
);

-- Project Invites
CREATE TABLE project_invites (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID REFERENCES projects(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  role TEXT NOT NULL,
  view_languages TEXT[],
  edit_languages TEXT[],
  invited_by UUID REFERENCES auth.users(id),
  created_at TIMESTAMP DEFAULT NOW(),
  expires_at TIMESTAMP DEFAULT (NOW() + INTERVAL '7 days'),
  accepted_at TIMESTAMP,
  UNIQUE(project_id, email)
);

-- Project Activity Log
CREATE TABLE project_activity_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID REFERENCES projects(id) ON DELETE CASCADE,
  user_id UUID REFERENCES auth.users(id),
  action TEXT NOT NULL,
  metadata JSONB,
  created_at TIMESTAMP DEFAULT NOW()
);

-- Project API Keys (read-only export; stored as SHA-256 hashes)
CREATE TABLE project_api_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
  key_prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);

--------------------------------------------------------------------------------
-- 2) Constraints for Access Model
--------------------------------------------------------------------------------

ALTER TABLE project_members
  ADD CONSTRAINT owner_full_access CHECK (
    role != 'owner' OR (view_languages IS NULL AND edit_languages IS NULL)
  ),
  ADD CONSTRAINT member_explicit_permissions CHECK (
    role != 'member' OR (view_languages IS NOT NULL AND edit_languages IS NOT NULL)
  ),
  ADD CONSTRAINT edit_subset_of_view CHECK (
    role != 'member' OR edit_languages <@ view_languages
  );

--------------------------------------------------------------------------------
-- 3) Indexes
--------------------------------------------------------------------------------

CREATE INDEX idx_translation_keys_project ON translation_keys(project_id);
CREATE INDEX idx_project_languages_project ON project_languages(project_id);
CREATE INDEX idx_project_languages_project_code ON project_languages(project_id, language_code);
CREATE INDEX idx_translations_key ON translations(key_id);
CREATE INDEX idx_translations_language ON translations(project_language_id);
CREATE INDEX idx_project_members_user ON project_members(user_id, project_id);
CREATE INDEX idx_project_members_project ON project_members(project_id);
CREATE INDEX idx_translation_history_translation ON translation_history(translation_id);
CREATE INDEX idx_project_activity_log_project ON project_activity_log(project_id);
CREATE INDEX idx_project_invites_email ON project_invites(email);
CREATE INDEX idx_project_api_keys_project ON project_api_keys(project_id);

--------------------------------------------------------------------------------
-- 4) Helper Functions
--------------------------------------------------------------------------------

-- All helpers are SECURITY DEFINER with a pinned, empty search_path and
-- fully-qualified names to prevent search_path injection (Supabase lint 0011).

CREATE OR REPLACE FUNCTION is_platform_admin()
RETURNS BOOLEAN LANGUAGE sql SECURITY DEFINER STABLE
SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM public.platform_admins WHERE user_id = auth.uid());
$$;

CREATE OR REPLACE FUNCTION is_project_member(p_project_id UUID)
RETURNS BOOLEAN LANGUAGE sql SECURITY DEFINER STABLE
SET search_path = '' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.project_members
    WHERE project_id = p_project_id AND user_id = auth.uid()
  ) OR public.is_platform_admin();
$$;

CREATE OR REPLACE FUNCTION is_project_owner(p_project_id UUID)
RETURNS BOOLEAN LANGUAGE sql SECURITY DEFINER STABLE
SET search_path = '' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.project_members
    WHERE project_id = p_project_id AND user_id = auth.uid() AND role = 'owner'
  ) OR public.is_platform_admin();
$$;

CREATE OR REPLACE FUNCTION can_view_language(p_project_id UUID, p_lang TEXT)
RETURNS BOOLEAN LANGUAGE sql SECURITY DEFINER STABLE
SET search_path = '' AS $$
  SELECT
    public.is_platform_admin()
    OR EXISTS (
      SELECT 1 FROM public.project_members
      WHERE project_id = p_project_id
        AND user_id = auth.uid()
        AND (
          role = 'owner'
          OR (view_languages IS NOT NULL AND p_lang = ANY(view_languages))
        )
    );
$$;

CREATE OR REPLACE FUNCTION can_edit_language(p_project_id UUID, p_lang TEXT)
RETURNS BOOLEAN LANGUAGE sql SECURITY DEFINER STABLE
SET search_path = '' AS $$
  SELECT
    public.is_platform_admin()
    OR EXISTS (
      SELECT 1 FROM public.project_members
      WHERE project_id = p_project_id
        AND user_id = auth.uid()
        AND (
          role = 'owner'
          OR (edit_languages IS NOT NULL AND p_lang = ANY(edit_languages))
        )
    );
$$;

CREATE OR REPLACE FUNCTION user_accessible_project_ids()
RETURNS SETOF UUID LANGUAGE sql SECURITY DEFINER STABLE
SET search_path = '' AS $$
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

CREATE OR REPLACE FUNCTION user_viewable_project_language_ids()
RETURNS SETOF UUID LANGUAGE sql SECURITY DEFINER STABLE
SET search_path = '' AS $$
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

-- Serialize platform-admin deletions so concurrent requests cannot both remove
-- what each observed as one of multiple remaining admins.
CREATE OR REPLACE FUNCTION serialize_platform_admin_deletes()
RETURNS TRIGGER LANGUAGE plpgsql
SET search_path = '' AS $$
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(194637201, 731945113);
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION ensure_platform_admin_remains()
RETURNS TRIGGER LANGUAGE plpgsql
SET search_path = '' AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.platform_admins) THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'At least one platform admin is required.',
      CONSTRAINT = 'platform_admins_must_not_be_empty';
  END IF;
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION prevent_platform_admin_truncate()
RETURNS TRIGGER LANGUAGE plpgsql
SET search_path = '' AS $$
BEGIN
  RAISE EXCEPTION USING
    ERRCODE = '23514',
    MESSAGE = 'The platform admin table cannot be truncated.',
    CONSTRAINT = 'platform_admins_must_not_be_empty';
END;
$$;

CREATE OR REPLACE FUNCTION set_platform_admin_access(
  p_user_id UUID,
  p_enabled BOOLEAN,
  p_remove_memberships BOOLEAN DEFAULT false
)
RETURNS BOOLEAN LANGUAGE plpgsql
SET search_path = '' AS $$
DECLARE
  affected_rows INTEGER;
BEGIN
  IF p_enabled THEN
    INSERT INTO public.platform_admins (user_id)
    VALUES (p_user_id)
    ON CONFLICT (user_id) DO NOTHING;

    GET DIAGNOSTICS affected_rows = ROW_COUNT;
    RETURN affected_rows > 0;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.platform_admins WHERE user_id = p_user_id
  ) THEN
    RETURN false;
  END IF;

  IF p_remove_memberships THEN
    DELETE FROM public.project_members WHERE user_id = p_user_id;
  END IF;

  DELETE FROM public.platform_admins WHERE user_id = p_user_id;
  RETURN true;
END;
$$;

--------------------------------------------------------------------------------
-- 5) Triggers
--------------------------------------------------------------------------------

CREATE TRIGGER serialize_platform_admin_deletes
  BEFORE DELETE ON public.platform_admins
  FOR EACH STATEMENT EXECUTE FUNCTION public.serialize_platform_admin_deletes();

CREATE TRIGGER ensure_platform_admin_remains
  AFTER DELETE ON public.platform_admins
  FOR EACH ROW EXECUTE FUNCTION public.ensure_platform_admin_remains();

CREATE TRIGGER prevent_platform_admin_truncate
  BEFORE TRUNCATE ON public.platform_admins
  FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_platform_admin_truncate();

REVOKE EXECUTE ON FUNCTION public.serialize_platform_admin_deletes() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.ensure_platform_admin_remains() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prevent_platform_admin_truncate() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.set_platform_admin_access(UUID, BOOLEAN, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_platform_admin_access(UUID, BOOLEAN, BOOLEAN) TO service_role;
REVOKE EXECUTE ON FUNCTION public.is_platform_admin() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.is_project_member(UUID) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.is_project_owner(UUID) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.can_view_language(UUID, TEXT) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.can_edit_language(UUID, TEXT) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.user_accessible_project_ids() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.user_viewable_project_language_ids() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_platform_admin() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_project_member(UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_project_owner(UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.can_view_language(UUID, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.can_edit_language(UUID, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.user_accessible_project_ids() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.user_viewable_project_language_ids() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION log_translation_change()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER
SET search_path = '' AS $$
DECLARE
  audit_actor UUID;
BEGIN
  IF (TG_OP = 'UPDATE' AND OLD.value IS DISTINCT FROM NEW.value) THEN
    -- Data API calls carry the caller in auth.uid(). Service-role backend calls
    -- do not, so retain their server-validated updated_by value as a fallback.
    audit_actor := COALESCE(auth.uid(), NEW.updated_by);
    INSERT INTO public.translation_history (translation_id, old_value, new_value, updated_by)
    VALUES (NEW.id, OLD.value, NEW.value, audit_actor);
  END IF;
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.log_translation_change() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.log_translation_change() TO service_role;

CREATE TRIGGER translation_audit_trigger
  AFTER UPDATE ON translations
  FOR EACH ROW
  EXECUTE FUNCTION log_translation_change();

--------------------------------------------------------------------------------
-- 6) Row-Level Security
--------------------------------------------------------------------------------

ALTER TABLE projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_languages ENABLE ROW LEVEL SECURITY;
ALTER TABLE translation_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE translations ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_admins ENABLE ROW LEVEL SECURITY;
ALTER TABLE translation_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_invites ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_activity_log ENABLE ROW LEVEL SECURITY;
-- No policies: API keys are reachable only through server-side service-role code.
ALTER TABLE project_api_keys ENABLE ROW LEVEL SECURITY;

-- Projects
CREATE POLICY view_own_projects ON projects
  FOR SELECT TO authenticated USING (is_project_member(id));
CREATE POLICY owners_update_projects ON projects
  FOR UPDATE TO authenticated USING (is_project_owner(id));
CREATE POLICY owners_delete_projects ON projects
  FOR DELETE TO authenticated USING (is_project_owner(id));
CREATE POLICY owners_insert_projects ON projects
  FOR INSERT TO authenticated WITH CHECK (is_platform_admin());

-- Project Languages
CREATE POLICY view_project_languages ON project_languages
  FOR SELECT TO authenticated USING (
    project_id IN (SELECT * FROM public.user_accessible_project_ids())
  );
CREATE POLICY owners_insert_languages ON project_languages
  FOR INSERT TO authenticated WITH CHECK (is_project_owner(project_id));
CREATE POLICY owners_update_languages ON project_languages
  FOR UPDATE TO authenticated
  USING (is_project_owner(project_id))
  WITH CHECK (is_project_owner(project_id));
CREATE POLICY owners_delete_languages ON project_languages
  FOR DELETE TO authenticated USING (is_project_owner(project_id));

-- Translation Keys
CREATE POLICY view_translation_keys ON translation_keys
  FOR SELECT TO authenticated USING (
    project_id IN (SELECT * FROM public.user_accessible_project_ids())
  );
CREATE POLICY owners_insert_keys ON translation_keys
  FOR INSERT TO authenticated WITH CHECK (is_project_owner(project_id));
CREATE POLICY owners_update_keys ON translation_keys
  FOR UPDATE TO authenticated
  USING (is_project_owner(project_id))
  WITH CHECK (is_project_owner(project_id));
CREATE POLICY owners_delete_keys ON translation_keys
  FOR DELETE TO authenticated USING (is_project_owner(project_id));

-- Translations (language-aware)
CREATE POLICY view_translations ON translations
  FOR SELECT TO authenticated USING (
    project_language_id IN (SELECT * FROM public.user_viewable_project_language_ids())
    AND EXISTS (
      SELECT 1 FROM translation_keys tk
      JOIN project_languages pl
        ON pl.id = translations.project_language_id
       AND pl.project_id = tk.project_id
      WHERE tk.id = translations.key_id
    )
  );

CREATE POLICY edit_translations ON translations
  FOR UPDATE TO authenticated USING (
    EXISTS (
      SELECT 1 FROM translation_keys tk
      JOIN project_languages pl
        ON pl.id = translations.project_language_id
       AND pl.project_id = tk.project_id
      WHERE tk.id = translations.key_id
        AND can_edit_language(tk.project_id, pl.language_code)
    )
  ) WITH CHECK (
    EXISTS (
      SELECT 1 FROM translation_keys tk
      JOIN project_languages pl
        ON pl.id = translations.project_language_id
       AND pl.project_id = tk.project_id
      WHERE tk.id = translations.key_id
        AND can_edit_language(tk.project_id, pl.language_code)
    )
  );

CREATE POLICY insert_translations ON translations
  FOR INSERT TO authenticated WITH CHECK (
    EXISTS (
      SELECT 1 FROM translation_keys tk
      JOIN project_languages pl
        ON pl.id = translations.project_language_id
       AND pl.project_id = tk.project_id
      WHERE tk.id = translations.key_id
        AND can_edit_language(tk.project_id, pl.language_code)
    )
  );

CREATE POLICY delete_translations ON translations
  FOR DELETE TO authenticated USING (
    EXISTS (
      SELECT 1 FROM translation_keys tk
      WHERE tk.id = translations.key_id
        AND is_project_owner(tk.project_id)
    )
  );

-- Project Members
CREATE POLICY view_project_members ON project_members
  FOR SELECT TO authenticated USING (
    user_id = (SELECT auth.uid()) OR is_project_owner(project_id)
  );
CREATE POLICY owners_manage_members ON project_members
  FOR INSERT TO authenticated WITH CHECK (is_project_owner(project_id));
CREATE POLICY owners_update_members ON project_members
  FOR UPDATE TO authenticated USING (is_project_owner(project_id));
CREATE POLICY owners_delete_members ON project_members
  FOR DELETE TO authenticated USING (is_project_owner(project_id));

-- Platform Admins
CREATE POLICY admins_view_admins ON platform_admins
  FOR SELECT TO authenticated USING (is_platform_admin());
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.platform_admins FROM anon, authenticated;

-- Translation History
CREATE POLICY view_translation_history ON translation_history
  FOR SELECT TO authenticated USING (
    EXISTS (
      SELECT 1 FROM translations t
      JOIN translation_keys tk ON tk.id = t.key_id
      WHERE t.id = translation_history.translation_id
        AND is_project_member(tk.project_id)
    )
  );

-- Project Invites
CREATE POLICY view_project_invites ON project_invites
  FOR SELECT TO authenticated USING (is_project_owner(project_id));
CREATE POLICY owners_manage_invites ON project_invites
  FOR ALL TO authenticated USING (is_project_owner(project_id));

-- Project Activity Log
CREATE POLICY view_activity_log ON project_activity_log
  FOR SELECT TO authenticated USING (is_project_member(project_id));
CREATE POLICY insert_activity_log ON project_activity_log
  FOR INSERT TO authenticated WITH CHECK (is_project_member(project_id));

REVOKE ALL PRIVILEGES ON TABLE
  public.projects,
  public.project_languages,
  public.translation_keys,
  public.translations,
  public.project_members,
  public.platform_admins,
  public.translation_history,
  public.project_invites,
  public.project_activity_log,
  public.project_api_keys
FROM anon, authenticated, service_role;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.projects,
  public.project_languages,
  public.translation_keys,
  public.translations,
  public.project_members,
  public.project_invites
TO authenticated;
GRANT SELECT ON TABLE public.platform_admins, public.translation_history TO authenticated;
GRANT SELECT, INSERT ON TABLE public.project_activity_log TO authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.projects,
  public.project_languages,
  public.translation_keys,
  public.translations,
  public.project_members,
  public.platform_admins,
  public.translation_history,
  public.project_invites,
  public.project_activity_log
TO service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.project_api_keys TO service_role;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL PRIVILEGES ON TABLES FROM anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL PRIVILEGES ON SEQUENCES FROM anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
