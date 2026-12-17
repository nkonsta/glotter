import type { SupabaseClient } from '@supabase/supabase-js';
import type { TranslationRow } from './supabase';

interface ProjectLanguageRecord {
  id: string;
  language_code: string;
  language_name: string | null;
}

interface TranslationRecord {
  id: string;
  project_language_id: string;
  value: string | null;
}

interface TranslationKeyRecord {
  id: string;
  key: string;
  translations?: TranslationRecord[];
}

export const MAX_TRANSLATION_GRID_PAGE_SIZE = 1000;
export const MIN_TRANSLATION_GRID_PAGE_SIZE = 25;
export const DEFAULT_TARGET_TRANSLATIONS_PER_PAGE = 2000;

export interface FetchTranslationsGridOptions {
  /**
   * Approximate upper bound on embedded `translations` rows fetched per page.
   * Defaults to 2000 so browser-side RLS queries stay within Supabase's
   * statement timeout even when many languages are selected.
   */
  targetTranslationsPerPage?: number;
}

/**
 * Choose how many `translation_keys` rows to request per page so each
 * PostgREST response embeds a bounded number of `translations` rows.
 */
export function getTranslationGridPageSize(
  languageCount: number,
  targetTranslationsPerPage: number = DEFAULT_TARGET_TRANSLATIONS_PER_PAGE
): number {
  const target =
    Number.isFinite(targetTranslationsPerPage) && targetTranslationsPerPage > 0
      ? targetTranslationsPerPage
      : DEFAULT_TARGET_TRANSLATIONS_PER_PAGE;

  if (!Number.isFinite(languageCount) || languageCount <= 1) {
    return MAX_TRANSLATION_GRID_PAGE_SIZE;
  }

  return Math.max(
    MIN_TRANSLATION_GRID_PAGE_SIZE,
    Math.min(MAX_TRANSLATION_GRID_PAGE_SIZE, Math.floor(target / languageCount))
  );
}

/**
 * Fetch translations for a project in grid format with the given client.
 * Shared by the browser data layer and server-side export routes.
 * Optionally filters to a subset of language codes to reduce payload.
 */
export async function fetchTranslationsGrid(
  client: SupabaseClient,
  projectId: string,
  languageCodes?: string[],
  onProgress?: (loaded: number) => void,
  options?: FetchTranslationsGridOptions
): Promise<TranslationRow[]> {
  // First, get languages for this project (optionally filtered)
  let langsQuery = client
    .from('project_languages')
    .select('id, language_code, language_name')
    .eq('project_id', projectId)
    .eq('is_active', true)
    .order('language_code');

  if (Array.isArray(languageCodes) && languageCodes.length > 0) {
    langsQuery = langsQuery.in('language_code', languageCodes);
  }

  const { data: languagesData, error: langError } = await langsQuery;

  if (langError) throw langError;
  const languages = (languagesData ?? []) as ProjectLanguageRecord[];
  if (languages.length === 0) return [];

  const languageIds = languages.map(lang => lang.id);

  // Scale key page size down as language count grows to stay below PostgREST's
  // 1000-row cap and avoid Supabase statement timeouts on wide multi-language queries.
  const pageSize = getTranslationGridPageSize(
    languageIds.length,
    options?.targetTranslationsPerPage
  );
  const keys: TranslationKeyRecord[] = [];
  let from = 0;

  while (true) {
    let keysQuery = client
      .from('translation_keys')
      .select('id, key, translations(id, project_language_id, value)')
      .eq('project_id', projectId)
      .order('key')
      .range(from, from + pageSize - 1);

    if (languageIds.length > 0) {
      keysQuery = keysQuery.in('translations.project_language_id', languageIds);
    }

    const { data: keysData, error: keysError } = await keysQuery;
    if (keysError) throw keysError;
    const page = (keysData ?? []) as TranslationKeyRecord[];
    keys.push(...page);
    onProgress?.(keys.length);
    if (page.length < pageSize) break;
    from += pageSize;
  }

  if (keys.length === 0) return [];

  // Build the grid structure
  const rows: TranslationRow[] = keys.map(key => {
    const translationsMap: Record<string, { value: string | null; translation_id: string; language_id: string }> = {};

    languages.forEach(lang => {
      const translation = key.translations?.find(
        (t) => t.project_language_id === lang.id
      );

      translationsMap[lang.language_code] = {
        value: translation?.value ?? null,
        translation_id: translation?.id || '',
        language_id: lang.id
      };
    });

    return {
      key: key.key,
      key_id: key.id,
      translations: translationsMap
    };
  });

  return rows;
}
