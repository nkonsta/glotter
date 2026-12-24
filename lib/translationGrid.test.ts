import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';
import { createFakeSupabase, type FakeQueryCall } from '@/lib/testing/fakeSupabase';
import {
  fetchTranslationsGrid,
  getTranslationGridPageSize,
  TRANSLATION_GRID_CONCURRENCY,
  type GridLanguage,
} from './translationGrid';

const english: GridLanguage = { id: 'lang-en', language_code: 'en' };

function makeKeys(count: number, languages: GridLanguage[] = [english]) {
  return Array.from({ length: count }, (_, index) => ({
    id: `key-${index}`,
    key: `key.${index}`,
    translations: languages.map((lang) => ({
      id: `t-${index}-${lang.id}`,
      project_language_id: lang.id,
      value: `v-${index}-${lang.language_code}`,
    })),
  }));
}

function setup(keys: ReturnType<typeof makeKeys>, rowCap = 1000) {
  const fake = createFakeSupabase((call: FakeQueryCall) => {
    const [from, to] = call.range!;
    return {
      count: call.count ? keys.length : null,
      data: keys.slice(from, Math.min(to + 1, from + rowCap)),
    };
  });
  return { client: fake.client as unknown as SupabaseClient, calls: fake.calls };
}

/** A client whose pages stay pending until the test settles them. */
function setupDeferred(total: number) {
  const pending: Array<{ settle: (error?: Error) => void }> = [];
  const signals: AbortSignal[] = [];
  const keys = makeKeys(total);
  const client = {
    from: () => {
      let range: [number, number] = [0, 0];
      const query = {
        select: () => query,
        eq: () => query,
        in: () => query,
        order: () => query,
        abortSignal: (signal: AbortSignal) => {
          signals.push(signal);
          return query;
        },
        range: (from: number, to: number) => {
          range = [from, to];
          return query;
        },
        then: (onFulfilled: (result: unknown) => unknown) =>
          new Promise((resolve) => {
            const [from, to] = range;
            pending.push({
              settle: (error) =>
                resolve(error ? { data: null, error, count: null } : { data: keys.slice(from, to + 1), error: null, count: total }),
            });
          }).then(onFulfilled),
      };
      return query;
    },
  } as unknown as SupabaseClient;
  return { client, pending, signals };
}

describe('getTranslationGridPageSize', () => {
  it('keeps 1000 keys/page for 1-2 languages and scales down for wide multi-language reads', () => {
    expect(getTranslationGridPageSize(1)).toBe(1000);
    expect(getTranslationGridPageSize(2)).toBe(1000);
    expect(getTranslationGridPageSize(4)).toBe(500);
    expect(getTranslationGridPageSize(29)).toBe(68);
    expect(getTranslationGridPageSize(200)).toBe(25);
    expect(getTranslationGridPageSize(29, 10000)).toBe(344);
  });
});

describe('fetchTranslationsGrid', () => {
  it('loads every page with exact dotted keys and preserves empty strings', async () => {
    const keys = makeKeys(1774);
    keys[0].key = 'settings.sosButton';
    keys[0].translations[0].value = '';
    keys[1].key = 'settings.sosButton.back';
    const { client, calls } = setup(keys);

    const rows = await fetchTranslationsGrid(client, 'project', [english]);

    expect(calls.map((call) => call.range)).toEqual([[0, 999], [1000, 1999]]);
    expect(calls.map((call) => call.count)).toEqual(['exact', undefined]);
    expect(calls.map((call) => call.ins['translations.project_language_id'])).toEqual([['lang-en'], ['lang-en']]);
    expect(rows).toHaveLength(1774);
    expect(rows[0]).toEqual({
      key: 'settings.sosButton',
      key_id: 'key-0',
      translations: { en: { value: '', translation_id: 't-0-lang-en', language_id: 'lang-en' } },
    });
    expect(rows[1].key).toBe('settings.sosButton.back');
    expect(rows[1773].translations.en.value).toBe('v-1773-en');
  });

  it('uses smaller key pages when fetching many languages', async () => {
    const languages = Array.from({ length: 29 }, (_, index) => ({ id: `lang-${index}`, language_code: `l${index}` }));
    const { client, calls } = setup(makeKeys(150, languages));

    const rows = await fetchTranslationsGrid(client, 'project', languages);

    expect(calls.map((call) => call.range)).toEqual([[0, 67], [68, 135], [136, 203]]);
    expect(rows).toHaveLength(150);
    expect(rows[149].translations.l28.value).toBe('v-149-l28');
  });

  it('does not request a trailing empty page when the key count is a multiple of the page size', async () => {
    const { client, calls } = setup(makeKeys(2000));

    expect(await fetchTranslationsGrid(client, 'project', [english])).toHaveLength(2000);
    expect(calls).toHaveLength(2);
  });

  it('loads every key when the server caps rows below the page size', async () => {
    const { client } = setup(makeKeys(950), 400);

    const rows = await fetchTranslationsGrid(client, 'project', [english]);

    expect(rows.map((row) => row.key_id)).toEqual(makeKeys(950).map((key) => key.id));
  });

  it('marks languages without a translation as missing', async () => {
    const { client } = setup(makeKeys(1));

    const [row] = await fetchTranslationsGrid(client, 'project', [english, { id: 'lang-fr', language_code: 'fr' }]);

    expect(row.translations.fr).toEqual({ value: null, translation_id: '', language_id: 'lang-fr' });
  });

  it('skips the network when no languages are requested', async () => {
    const { client, calls } = setup(makeKeys(1));

    expect(await fetchTranslationsGrid(client, 'project', [])).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it('limits parallel requests and keeps key order when pages finish out of order', async () => {
    const { client, pending } = setupDeferred(8000);
    const progress: number[] = [];
    const result = fetchTranslationsGrid(client, 'project', [english], {
      onProgress: (loaded) => progress.push(loaded),
    });

    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending.shift()!.settle();
    await vi.waitFor(() => expect(pending).toHaveLength(TRANSLATION_GRID_CONCURRENCY));

    for (let settled = 1; settled < 8; settled += 1) {
      await vi.waitFor(() => expect(pending.length).toBeGreaterThan(0));
      expect(pending.length).toBeLessThanOrEqual(TRANSLATION_GRID_CONCURRENCY);
      pending.pop()!.settle();
    }

    const rows = await result;
    expect(rows.map((row) => row.key_id)).toEqual(makeKeys(8000).map((key) => key.id));
    expect(progress).toEqual([1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000]);
  });

  it('rejects and stops requesting pages after a failure', async () => {
    const { client, pending } = setupDeferred(10000);
    const progress: number[] = [];
    const result = fetchTranslationsGrid(client, 'project', [english], {
      onProgress: (loaded) => progress.push(loaded),
    });
    const rejection = expect(result).rejects.toThrow('page failed');

    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending.shift()!.settle();
    await vi.waitFor(() => expect(pending).toHaveLength(TRANSLATION_GRID_CONCURRENCY));
    const inFlight = pending.splice(0);
    inFlight[0].settle(new Error('page failed'));
    await rejection;
    inFlight.slice(1).forEach((page) => page.settle());
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(pending).toHaveLength(0);
    expect(progress).toEqual([1000]);
  });

  it('passes the abort signal to every request', async () => {
    const { client, pending, signals } = setupDeferred(2000);
    const { signal } = new AbortController();
    const result = fetchTranslationsGrid(client, 'project', [english], { signal });

    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending.shift()!.settle();
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending.shift()!.settle();
    await result;

    expect(signals).toEqual([signal, signal]);
  });

  it('drops rows repeated when keys are added during the load', async () => {
    const keys = makeKeys(1500);
    const fake = createFakeSupabase((call) => {
      const [from, to] = call.range!;
      const data = keys.slice(from, to + 1);
      if (call.count) keys.unshift({ id: 'new', key: 'a', translations: [] });
      return { count: call.count ? 1500 : null, data };
    });

    const rows = await fetchTranslationsGrid(fake.client as unknown as SupabaseClient, 'project', [english]);

    expect(rows.map((row) => row.key_id)).toEqual(makeKeys(1500).map((key) => key.id));
  });

  it.each([null, NaN])('rejects when the key count is %s instead of returning a partial grid', async (count) => {
    const fake = createFakeSupabase(() => ({ count, data: makeKeys(1000) }));

    await expect(
      fetchTranslationsGrid(fake.client as unknown as SupabaseClient, 'project', [english])
    ).rejects.toThrow('count is missing');
  });
});
