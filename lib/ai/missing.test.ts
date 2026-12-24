import { describe, expect, it } from 'vitest';
import type { TranslationRow } from '@/lib/supabase';
import { selectMissingSuggestions } from './missing';

function row(key: string, fr: string | null): TranslationRow {
  return { key, key_id: key, translations: { fr: { value: fr, translation_id: '', language_id: 'fr' } } };
}

function suggestion(key: string, aiText: string, error?: string) {
  return { key, text: key, aiText, changed: true, error };
}

describe('selectMissingSuggestions', () => {
  it('fills only values that are missing', () => {
    const rows = [row('missing', null), row('empty', ''), row('filled', 'Existing')];

    expect(selectMissingSuggestions(rows, {
      fr: [suggestion('missing', 'A'), suggestion('empty', 'B'), suggestion('filled', 'C')],
    })).toEqual([
      { key: 'missing', langCode: 'fr', value: 'A' },
      { key: 'empty', langCode: 'fr', value: 'B' },
    ]);
  });

  it('skips failed suggestions, deleted keys and languages that were not read', () => {
    expect(selectMissingSuggestions([row('failed', null), row('blank', null)], {
      fr: [suggestion('failed', 'A', 'boom'), suggestion('blank', ''), suggestion('deleted', 'B')],
      de: [suggestion('blank', 'C')],
    })).toEqual([]);
  });
});
