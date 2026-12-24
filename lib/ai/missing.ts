import type { TranslationRow } from '@/lib/supabase';
import type { AiSuggestedTranslation } from './types';

/**
 * Suggestions that fill a missing value. `rows` must be read from the database
 * just before writing, so values added since the preview are never replaced.
 */
export function selectMissingSuggestions(
  rows: TranslationRow[],
  suggestions: Record<string, AiSuggestedTranslation[]>
): Array<{ key: string; langCode: string; value: string }> {
  const rowByKey = new Map(rows.map(row => [row.key, row]));
  return Object.entries(suggestions).flatMap(([langCode, items]) =>
    items
      .filter(item => {
        const cell = rowByKey.get(item.key)?.translations[langCode];
        return cell && !cell.value && !item.error && item.aiText;
      })
      .map(item => ({ key: item.key, langCode, value: item.aiText }))
  );
}
