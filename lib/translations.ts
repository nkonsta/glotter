import { supabase, Translation, TranslationRow, Project, ProjectLanguage } from './supabase';
import { fetchTranslationsGrid, type FetchTranslationsGridOptions, type GridLanguage } from './translationGrid';
import type { ExportFormat } from './importExport';
import { chunkArray, mapWithConcurrency } from './batch';

const DELETE_BATCH_SIZE = 100;
const DELETE_CONCURRENCY = 4;

export type ProjectRole = 'owner' | 'member';

export interface ProjectMembership {
  role: ProjectRole;
  viewLanguages: string[] | null;
  editLanguages: string[] | null;
}

export class ExportRequestError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'ExportRequestError';
    this.status = status;
  }
}

export interface ExportProjectTranslationsArgs {
  projectId: string;
  languages: string[];
  format: ExportFormat;
  fallback?: string | null;
  type: 'json' | 'zip';
}

/**
 * Download an exported catalog (JSON or ZIP) from the server-side export route.
 * Uses the signed-in user's session token so permissions are checked once on
 * the server without hitting browser-side per-row RLS timeouts.
 */
export async function exportProjectTranslations(
  args: ExportProjectTranslationsArgs
): Promise<Blob> {
  const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
  if (sessionError) throw sessionError;
  const accessToken = sessionData?.session?.access_token;
  if (!accessToken) {
    throw new Error('Not authenticated. Please sign in again.');
  }

  const params = new URLSearchParams();
  if (args.languages.length > 0) {
    params.set('languages', args.languages.join(','));
  }
  params.set('format', args.format);
  params.set('type', args.type);
  if (args.fallback) {
    params.set('fallback', args.fallback);
  }

  const response = await fetch(
    `/api/v1/projects/${encodeURIComponent(args.projectId)}/export?${params.toString()}`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
      cache: 'no-store',
    }
  );

  if (!response.ok) {
    let payload: unknown = null;
    try {
      payload = await response.json();
    } catch {}

    const message = payload && typeof payload === 'object' && payload !== null && 'error' in payload
      ? String((payload as { error?: unknown }).error ?? 'Failed to create export.')
      : 'Failed to create export.';
    throw new ExportRequestError(message, response.status);
  }

  return response.blob();
}

/**
 * Fetch translations for the given project languages in grid format.
 */
export async function getTranslationsGrid(projectId: string, languages: GridLanguage[], options?: Pick<FetchTranslationsGridOptions, 'onProgress' | 'signal'>): Promise<TranslationRow[]> {
  return fetchTranslationsGrid(supabase, projectId, languages, options);
}

/**
 * Update a translation value
 */
export interface SaveTranslationArgs {
  projectId: string;
  keyId: string;
  projectLanguageId: string;
  languageCode: string;
  value: string;
  translationId?: string | null;
}

async function callTranslationSave(args: SaveTranslationArgs): Promise<string> {
  const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
  if (sessionError) throw sessionError;
  const accessToken = sessionData?.session?.access_token;
  if (!accessToken) {
    throw new Error('Not authenticated. Please sign in again.');
  }

  const response = await fetch('/api/translations/save', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(args),
  });

  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {}

  if (!response.ok) {
    const message = payload && typeof payload === 'object' && payload !== null && 'error' in payload
      ? String((payload as { error?: unknown }).error ?? 'Failed to save translation.')
      : 'Failed to save translation.';
    throw new Error(message);
  }

  const translationId = payload && typeof payload === 'object' && payload !== null && 'translationId' in payload
    ? (payload as { translationId?: unknown }).translationId
    : null;

  if (typeof translationId !== 'string' || !translationId) {
    throw new Error('Translation save did not return an identifier.');
  }

  return translationId;
}

export async function updateTranslation(args: SaveTranslationArgs & { translationId: string }): Promise<string> {
  return callTranslationSave(args);
}

/**
 * Create a new translation (when cell was previously empty)
 */
export async function createTranslation(args: SaveTranslationArgs): Promise<string> {
  return callTranslationSave(args);
}

export type KeyTranslation = Pick<Translation, 'id' | 'project_language_id' | 'value'>;

/**
 * Get the saved translations of one key, in every language the user can view
 */
export async function getKeyTranslations(keyId: string): Promise<KeyTranslation[]> {
  const { data, error } = await supabase
    .from('translations')
    .select('id, project_language_id, value')
    .eq('key_id', keyId);

  if (error) throw error;
  return data ?? [];
}

/**
 * Create a new translation key for a project
 */
export async function createTranslationKey(projectId: string, key: string): Promise<{ id: string; key: string }> {
  const { data, error } = await supabase
    .from('translation_keys')
    .insert({ project_id: projectId, key })
    .select('id, key')
    .single();

  if (error) throw error;
  return data as { id: string; key: string };
}

/**
 * Delete translation keys by id (cascades to translations via FK).
 *
 * The ids are sent in batches, so some can be deleted while others fail. This
 * waits for every batch and never rejects: `deletedIds` lists the keys that are
 * gone, and `error` is the first failure, or null when all were deleted.
 */
export async function deleteTranslationKeys(
  keyIds: string[]
): Promise<{ deletedIds: string[]; error: unknown }> {
  // The ids go into the URL, which has a length limit, so the batches are small and run in parallel.
  const results = await mapWithConcurrency(chunkArray(keyIds, DELETE_BATCH_SIZE), DELETE_CONCURRENCY, async (ids) => {
    // Failures are returned, not thrown: a throw would reject while other batches are still deleting.
    try {
      const { error } = await supabase
        .from('translation_keys')
        .delete()
        .in('id', ids);
      return { ids, error: error as unknown };
    } catch (error) {
      return { ids, error };
    }
  });
  return {
    deletedIds: results.flatMap(({ ids, error }) => (error ? [] : ids)),
    error: results.find(({ error }) => error)?.error ?? null,
  };
}

/**
 * Get all projects
 */
export async function getProjects() {
  const { data, error } = await supabase
    .from('projects')
    .select('*')
    .order('name');

  if (error) throw error;
  return data || [];
}

/**
 * Get languages for a project
 */
export async function getProjectLanguages(projectId: string): Promise<ProjectLanguage[]> {
  const { data, error } = await supabase
    .from('project_languages')
    .select('*')
    .eq('project_id', projectId)
    .eq('is_active', true)
    .order('language_code');

  if (error) throw error;
  return (data ?? []) as ProjectLanguage[];
}

/**
 * Fetch the current user's role for a project.
 */
export async function getProjectMembership(projectId: string): Promise<ProjectMembership | null> {
  const { data, error } = await supabase
    .from('project_members')
    .select('role, view_languages, edit_languages')
    .eq('project_id', projectId)
    .maybeSingle();

  if (error) {
    if (error.code === 'PGRST116' || error.code === 'PGRST103' || error.code === 'PGRST104') {
      return null;
    }
    throw error;
  }

  if (!data || typeof data !== 'object') {
    return null;
  }

  const { role, view_languages: viewLanguages, edit_languages: editLanguages } = data as {
    role?: string | null;
    view_languages?: string[] | null;
    edit_languages?: string[] | null;
  };

  if (role !== 'owner' && role !== 'member') {
    return null;
  }

  return {
    role,
    viewLanguages: Array.isArray(viewLanguages) ? viewLanguages : null,
    editLanguages: Array.isArray(editLanguages) ? editLanguages : null,
  };
}

/**
 * Create a new project and optionally initialize languages
 */
export async function createProject(
  name: string,
  initialLanguages?: Array<{ code: string; name?: string }>
): Promise<Project> {
  // Create project
  const { data: project, error: projectError } = await supabase
    .from('projects')
    .insert({ name })
    .select('*')
    .single();

  if (projectError) throw projectError;
  const created = project as Project;

  // Initialize languages (default to 'en' if none provided)
  const languagesToInsert = (initialLanguages && initialLanguages.length > 0)
    ? initialLanguages
    : [{ code: 'en', name: 'English' }];

  const insertRows = languagesToInsert.map(l => ({
    project_id: created.id,
    language_code: (l.code || '').toLowerCase(),
    language_name: l.name ?? null,
    is_active: true,
  }));

  const { error: langError } = await supabase
    .from('project_languages')
    .upsert(insertRows, { onConflict: 'project_id,language_code' });

  if (langError) throw langError;

  return created;
}

/**
 * Delete a project (cascades via FK constraints)
 */
export async function deleteProject(projectId: string): Promise<void> {
  const { data, error } = await supabase
    .from('projects')
    .delete()
    .eq('id', projectId)
    .select('id')
    .maybeSingle();

  if (error) throw error;
  if (!data) {
    throw new Error('Unable to delete project. You may need owner access to perform this action.');
  }
}

/**
 * Add or activate a language for a project
 */
export async function addLanguage(
  projectId: string,
  code: string,
  name?: string
): Promise<ProjectLanguage> {
  const { data, error } = await supabase
    .from('project_languages')
    .upsert(
      [{ project_id: projectId, language_code: (code || '').toLowerCase(), language_name: name ?? null, is_active: true }],
      { onConflict: 'project_id,language_code' }
    )
    .select('*')
    .single();

  if (error) throw error;
  return data as ProjectLanguage;
}

/**
 * Delete a language from a project (cascades translations via FK)
 */
export async function deleteLanguage(
  projectId: string,
  code: string
): Promise<void> {
  // Find language row id to ensure scoped delete
  const { data: langRow, error: findError } = await supabase
    .from('project_languages')
    .select('id')
    .eq('project_id', projectId)
    .eq('language_code', code)
    .single();

  if (findError) throw findError;
  if (!langRow) return;

  const { error } = await supabase
    .from('project_languages')
    .delete()
    .eq('id', langRow.id);

  if (error) throw error;
}

/**
 * Update a language's display name for a project
 */
export async function updateLanguageName(
  projectId: string,
  code: string,
  name: string | null
): Promise<void> {
  const { data: langRow, error: findError } = await supabase
    .from('project_languages')
    .select('id')
    .eq('project_id', projectId)
    .eq('language_code', (code || '').toLowerCase())
    .single();
  if (findError) throw findError;
  if (!langRow) return;

  const { error } = await supabase
    .from('project_languages')
    .update({ language_name: name })
    .eq('id', langRow.id);
  if (error) throw error;
}

/**
 * Return key string -> id map for a project
 */
export async function getKeyToIdMap(projectId: string, pageSize: number = 1000): Promise<Record<string, string>> {
  const map: Record<string, string> = {};
  let from = 0;
  while (true) {
    const { data, error } = await supabase
      .from('translation_keys')
      .select('id, key')
      .eq('project_id', projectId)
      .order('key') // without a fixed order, pages can skip rows
      .range(from, from + pageSize - 1);
    if (error) throw error;
    const rows = (data ?? []) as Array<{ id: string; key: string }>;
    rows.forEach((row) => { map[row.key] = row.id; });
    if (rows.length < pageSize) break;
    from += pageSize;
  }
  return map;
}

/**
 * Bulk upsert translations for provided key/lang/value triples
 */
export async function bulkUpsertTranslations(
  projectId: string,
  entries: Array<{ key: string; langCode: string; value: string | null }>
): Promise<number> {
  if (entries.length === 0) return 0;

  const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
  if (sessionError) throw sessionError;
  const accessToken = sessionData?.session?.access_token;
  if (!accessToken) {
    throw new Error('Not authenticated. Please sign in again.');
  }

  const response = await fetch('/api/translations/bulk-save', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ projectId, entries }),
  });

  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {}

  if (!response.ok) {
    const message = payload && typeof payload === 'object' && payload !== null && 'error' in payload
      ? String((payload as { error?: unknown }).error ?? 'Failed to save translations.')
      : 'Failed to save translations.';
    throw new Error(message);
  }

  const count = payload && typeof payload === 'object' && payload !== null && 'count' in payload
    ? (payload as { count?: unknown }).count
    : null;

  if (typeof count !== 'number') {
    throw new Error('Translation bulk save did not return a count.');
  }
  // The route skips entries whose language is no longer active.
  if (count < entries.length) {
    throw new Error(`Only ${count} of ${entries.length} translations were saved.`);
  }

  return count;
}

/**
 * Delete translations for a language where keys are NOT in keepKeys
 * Useful for destructive "delete missing" imports.
 */
export async function deleteMissingTranslations(
  projectId: string,
  langCode: string,
  keepKeys: string[]
): Promise<number> {
  // Resolve language id
  const { data: langRow, error: langErr } = await supabase
    .from('project_languages')
    .select('id')
    .eq('project_id', projectId)
    .eq('language_code', (langCode || '').toLowerCase())
    .single();
  if (langErr) throw langErr;
  if (!langRow) return 0;

  // Get key ids to keep (paginated to handle projects with >1000 keys)
  const keyToId = await getKeyToIdMap(projectId);
  const keepSet = new Set(keepKeys);
  const toDeleteKeyIds = Object.entries(keyToId)
    .filter(([key]) => !keepSet.has(key))
    .map(([, id]) => id);
  if (toDeleteKeyIds.length === 0) return 0;

  // The ids go into the URL, which has a length limit, so the batches are small and run in parallel.
  await mapWithConcurrency(chunkArray(toDeleteKeyIds, DELETE_BATCH_SIZE), DELETE_CONCURRENCY, async (ids) => {
    const { error } = await supabase
      .from('translations')
      .delete()
      .eq('project_language_id', langRow.id)
      .in('key_id', ids);
    if (error) throw error;
  });
  return toDeleteKeyIds.length;
}
