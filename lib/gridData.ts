import type { TranslationRow } from './supabase';
import type { GridLanguage } from './translationGrid';

/** Rows held by the dashboard, plus the language columns loaded into them so far. */
export interface GridData {
  languages: GridLanguage[];
  rows: TranslationRow[];
}

export type GridFilterMode = 'all' | 'missing' | 'complete';

export const EMPTY_GRID: GridData = { languages: [], rows: [] };

function emptyCell(language: GridLanguage) {
  return { value: null, translation_id: '', language_id: language.id };
}

/**
 * Add freshly fetched language columns to the grid. Rows already in the grid
 * win: a key missing from `fetched` (created meanwhile) gets empty cells, and a
 * key only in `fetched` waits for the next full load, since its other columns
 * were not fetched.
 */
export function addColumns(grid: GridData, languages: GridLanguage[], fetched: TranslationRow[]): GridData {
  if (grid.languages.length === 0) return { languages, rows: fetched };

  const fetchedByKeyId = new Map(fetched.map((row) => [row.key_id, row.translations]));
  return {
    languages: [...grid.languages, ...languages],
    rows: grid.rows.map((row) => {
      const translations = { ...row.translations };
      const incoming = fetchedByKeyId.get(row.key_id);
      for (const language of languages) {
        translations[language.language_code] = incoming?.[language.language_code] ?? emptyCell(language);
      }
      return { ...row, translations };
    }),
  };
}

export function removeColumn(grid: GridData, languageCode: string): GridData {
  if (!grid.languages.some((language) => language.language_code === languageCode)) return grid;
  return {
    languages: grid.languages.filter((language) => language.language_code !== languageCode),
    rows: grid.rows.map((row) => {
      const translations = { ...row.translations };
      delete translations[languageCode];
      return { ...row, translations };
    }),
  };
}

/** Apply a saved translation to its cell. */
export function setCell(
  grid: GridData,
  keyId: string,
  languageCode: string,
  saved: { translation_id: string; value: string }
): GridData {
  return {
    ...grid,
    rows: grid.rows.map((row) => {
      const cell = row.translations[languageCode];
      if (row.key_id !== keyId || !cell) return row;
      return { ...row, translations: { ...row.translations, [languageCode]: { ...cell, ...saved } } };
    }),
  };
}

/** Insert a new, untranslated key at its sorted position. Before the first load there is nothing to add to. */
export function addKey(grid: GridData, key: { id: string; key: string }): GridData {
  if (grid.languages.length === 0) return grid;
  const row: TranslationRow = {
    key: key.key,
    key_id: key.id,
    translations: Object.fromEntries(
      grid.languages.map((language) => [language.language_code, emptyCell(language)])
    ),
  };
  const next = grid.rows.findIndex((existing) => existing.key.localeCompare(key.key) > 0);
  const position = next === -1 ? grid.rows.length : next;
  return { ...grid, rows: [...grid.rows.slice(0, position), row, ...grid.rows.slice(position)] };
}

/**
 * Apply the search box and missing/complete filter, looking only at the shown
 * languages. Rows in `keepKeyIds` always stay, so a row does not vanish from
 * under the user because of the edit they just made to it.
 */
export function filterRows(
  rows: TranslationRow[],
  languageCodes: string[],
  searchQuery: string,
  mode: GridFilterMode,
  keepKeyIds: ReadonlySet<string>
): TranslationRow[] {
  const query = searchQuery.trim() ? searchQuery.toLowerCase() : null;
  if (query === null && mode === 'all') return rows;

  return rows.filter((row) => {
    if (keepKeyIds.has(row.key_id)) return true;
    if (
      query !== null &&
      !row.key.toLowerCase().includes(query) &&
      !languageCodes.some((code) => row.translations[code]?.value?.toLowerCase().includes(query))
    ) {
      return false;
    }
    if (mode === 'missing') return languageCodes.some((code) => !row.translations[code]?.value);
    if (mode === 'complete') return languageCodes.every((code) => Boolean(row.translations[code]?.value));
    return true;
  });
}
