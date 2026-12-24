import { describe, expect, it } from 'vitest';
import type { TranslationRow } from './supabase';
import type { GridLanguage } from './translationGrid';
import { addColumns, addKey, EMPTY_GRID, filterRows, removeColumn, setCell, type GridData } from './gridData';

const en: GridLanguage = { id: 'lang-en', language_code: 'en' };
const fr: GridLanguage = { id: 'lang-fr', language_code: 'fr' };
const none = new Set<string>();

function cell(language: GridLanguage, value: string | null) {
  return { value, translation_id: value === null ? '' : `t-${language.language_code}`, language_id: language.id };
}

function row(key: string, values: Array<[GridLanguage, string | null]>): TranslationRow {
  return {
    key,
    key_id: `id-${key}`,
    translations: Object.fromEntries(values.map(([language, value]) => [language.language_code, cell(language, value)])),
  };
}

const grid: GridData = { languages: [en], rows: [row('a', [[en, 'Apple']]), row('c', [[en, 'Cherry']])] };
const keysOf = (rows: TranslationRow[]) => rows.map((r) => r.key);

describe('addColumns', () => {
  it('takes the fetched rows as they are on the first load', () => {
    expect(addColumns(EMPTY_GRID, [en], grid.rows)).toEqual(grid);
  });

  it('adds only the new column and keeps local edits to loaded ones', () => {
    const edited = setCell(grid, 'id-a', 'en', { translation_id: 't-en', value: 'Edited' });

    const next = addColumns(edited, [fr], [row('a', [[fr, 'Pomme']]), row('c', [[fr, null]])]);

    expect(next.languages).toEqual([en, fr]);
    expect(next.rows[0].translations).toEqual({ en: cell(en, 'Edited'), fr: cell(fr, 'Pomme') });
    expect(next.rows[1].translations.fr).toEqual(cell(fr, null));
  });

  it('gives empty cells to keys the fetch did not return and ignores keys it cannot complete', () => {
    const next = addColumns(grid, [fr], [row('a', [[fr, 'Pomme']]), row('z', [[fr, 'Zèbre']])]);

    expect(keysOf(next.rows)).toEqual(['a', 'c']);
    expect(next.rows[1].translations.fr).toEqual(cell(fr, null));
  });
});

describe('removeColumn', () => {
  it('drops the language so it is fetched again if re-created', () => {
    const both = addColumns(grid, [fr], [row('a', [[fr, 'Pomme']])]);

    expect(removeColumn(both, 'fr')).toEqual(grid);
    expect(removeColumn(grid, 'fr')).toBe(grid);
  });
});

describe('setCell', () => {
  it('updates one cell, keeps its language id, and leaves other rows untouched', () => {
    const next = setCell(grid, 'id-a', 'en', { translation_id: 'new', value: 'Edited' });

    expect(next.rows[0].translations.en).toEqual({ value: 'Edited', translation_id: 'new', language_id: 'lang-en' });
    expect(next.rows[1]).toBe(grid.rows[1]);
    expect(grid.rows[0].translations.en.value).toBe('Apple');
  });

  it('ignores columns that are no longer loaded', () => {
    expect(setCell(grid, 'id-a', 'fr', { translation_id: 'new', value: 'x' }).rows).toEqual(grid.rows);
  });
});

describe('addKey', () => {
  it('inserts the key in order with an empty cell per loaded language', () => {
    const next = addKey(grid, { id: 'id-b', key: 'b' });

    expect(keysOf(next.rows)).toEqual(['a', 'b', 'c']);
    expect(next.rows[1].translations).toEqual({ en: cell(en, null) });
    expect(keysOf(addKey(grid, { id: 'id-z', key: 'z' }).rows)).toEqual(['a', 'c', 'z']);
  });

  it('leaves a grid that has not loaded alone, so the first load brings every key', () => {
    expect(addKey(EMPTY_GRID, { id: 'id-b', key: 'b' })).toBe(EMPTY_GRID);
  });
});

describe('filterRows', () => {
  const rows = [
    row('home.title', [[en, 'Welcome'], [fr, 'Bienvenue']]),
    row('home.cta', [[en, 'Start'], [fr, null]]),
    row('empty', [[en, ''], [fr, null]]),
  ];

  it('returns the same array when nothing is filtered', () => {
    expect(filterRows(rows, ['en', 'fr'], '  ', 'all', none)).toBe(rows);
  });

  it('searches keys and shown languages only', () => {
    expect(keysOf(filterRows(rows, ['en', 'fr'], 'BIEN', 'all', none))).toEqual(['home.title']);
    expect(keysOf(filterRows(rows, ['en'], 'BIEN', 'all', none))).toEqual([]);
    expect(keysOf(filterRows(rows, ['en'], 'home', 'all', none))).toEqual(['home.title', 'home.cta']);
  });

  it('treats empty strings as missing and combines with search', () => {
    expect(keysOf(filterRows(rows, ['en'], '', 'missing', none))).toEqual(['empty']);
    expect(keysOf(filterRows(rows, ['en', 'fr'], 'home', 'missing', none))).toEqual(['home.cta']);
    expect(keysOf(filterRows(rows, ['en', 'fr'], '', 'complete', none))).toEqual(['home.title']);
  });

  it('keeps rows that were just edited', () => {
    expect(keysOf(filterRows(rows, ['en'], '', 'missing', new Set(['id-home.title'])))).toEqual(['home.title', 'empty']);
  });
});
