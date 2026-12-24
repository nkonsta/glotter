import type { SupabaseClient } from '@supabase/supabase-js';
import type { TranslationRow } from './supabase';

/** The language fields needed to read a grid column. */
export interface GridLanguage {
  id: string;
  language_code: string;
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
/** Pages requested at once; kept low so one load cannot use up the PostgREST connection pool. */
export const TRANSLATION_GRID_CONCURRENCY = 4;

export interface FetchTranslationsGridOptions {
  /**
   * Approximate upper bound on embedded `translations` rows fetched per page.
   * Defaults to 2000 so browser-side RLS queries stay within Supabase's
   * statement timeout even when many languages are selected.
   */
  targetTranslationsPerPage?: number;
  /** Called with the number of keys loaded so far. */
  onProgress?: (loaded: number) => void;
  /** Cancels in-flight requests and stops requesting further pages. */
  signal?: AbortSignal;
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
 * Fetch every translation key of a project with its translations. The first
 * page also returns the total key count, so the remaining pages load in parallel.
 */
async function fetchKeyRecords(
  client: SupabaseClient,
  projectId: string,
  languageIds: string[],
  pageSize: number,
  { onProgress, signal }: FetchTranslationsGridOptions
): Promise<TranslationKeyRecord[]> {
  const fetchPage = async (from: number, size: number, withCount: boolean) => {
    let query = client
      .from('translation_keys')
      .select(
        'id, key, translations(id, project_language_id, value)',
        withCount ? { count: 'exact' } : undefined
      )
      .eq('project_id', projectId)
      .in('translations.project_language_id', languageIds)
      .order('key')
      .range(from, from + size - 1);
    if (signal) query = query.abortSignal(signal);

    const { data, error, count } = await query;
    if (error) throw error;
    return { records: (data ?? []) as TranslationKeyRecord[], count };
  };

  const { records: firstPage, count } = await fetchPage(0, pageSize, true);
  let loaded = firstPage.length;
  onProgress?.(loaded);
  if (loaded === 0) return [];
  // Without a usable count the remaining pages would be silently dropped.
  if (count == null || Number.isNaN(count)) throw new Error('Translation key count is missing from the response.');

  // Step by what the server returned, which is less than pageSize if it enforces a lower row cap.
  const step = firstPage.length;
  const offsets: number[] = [];
  for (let from = step; from < count; from += step) offsets.push(from);

  const pages: TranslationKeyRecord[][] = new Array(offsets.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < offsets.length) {
      const index = next++;
      try {
        pages[index] = (await fetchPage(offsets[index], step, false)).records;
      } catch (error) {
        failed = true;
        throw error;
      }
      if (failed) return;
      loaded += pages[index].length;
      onProgress?.(loaded);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(TRANSLATION_GRID_CONCURRENCY, offsets.length) }, worker)
  );

  // Keys added while loading shift later pages, which can repeat a row across a page boundary.
  const byId = new Map(firstPage.concat(...pages).map((record) => [record.id, record]));
  return Array.from(byId.values());
}

/**
 * Fetch translations for the given project languages in grid format.
 * Shared by the browser data layer and server-side export routes.
 */
export async function fetchTranslationsGrid(
  client: SupabaseClient,
  projectId: string,
  languages: GridLanguage[],
  options: FetchTranslationsGridOptions = {}
): Promise<TranslationRow[]> {
  if (languages.length === 0) return [];

  // Scale key page size down as language count grows to stay below PostgREST's
  // 1000-row cap and avoid Supabase statement timeouts on wide multi-language queries.
  const pageSize = getTranslationGridPageSize(languages.length, options.targetTranslationsPerPage);
  const keys = await fetchKeyRecords(
    client,
    projectId,
    languages.map((lang) => lang.id),
    pageSize,
    options
  );

  return keys.map((key) => {
    const translations: TranslationRow['translations'] = {};
    for (const lang of languages) {
      const translation = key.translations?.find((t) => t.project_language_id === lang.id);
      translations[lang.language_code] = {
        value: translation?.value ?? null,
        translation_id: translation?.id || '',
        language_id: lang.id,
      };
    }
    return { key: key.key, key_id: key.id, translations };
  });
}
