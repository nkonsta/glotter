import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { from, getSession } = vi.hoisted(() => ({
  from: vi.fn(),
  getSession: vi.fn(),
}));
vi.mock('./supabase', () => ({ supabase: { from, auth: { getSession } } }));

import { ExportRequestError, exportProjectTranslations, getTranslationsGrid } from './translations';
import { getTranslationGridPageSize } from './translationGrid';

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

describe('translation grid pagination', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('loads every page with exact dotted keys and preserves empty strings', async () => {
    const keys = Array.from({ length: 1774 }, (_, index) => ({
      id: `key-${index}`,
      key: index === 0 ? 'settings.sosButton' : index === 1 ? 'settings.sosButton.back' : `key.${index}`,
      translations: [{ id: `translation-${index}`, project_language_id: 'lang-en', value: index === 0 ? '' : `Value ${index}` }],
    }));
    const ranges: number[] = [];
    from.mockImplementation(table => {
      let start = 0;
      let end = 0;
      const query = {
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        in: vi.fn().mockReturnThis(),
        range: vi.fn((first: number, last: number) => {
          start = first;
          end = last;
          ranges.push(first);
          return query;
        }),
        then: (resolve: (result: unknown) => unknown) => Promise.resolve({
          error: null,
          data: table === 'project_languages'
            ? [{ id: 'lang-en', language_code: 'en', language_name: 'English' }]
            : keys.slice(start, end + 1),
        }).then(resolve),
      };
      return query;
    });
    const rows = await getTranslationsGrid('project', ['en']);
    expect(ranges).toEqual([0, 1000]);
    expect(rows).toHaveLength(1774);
    expect(rows[0].key).toBe('settings.sosButton');
    expect(rows[0].translations.en.value).toBe('');
    expect(rows[1].key).toBe('settings.sosButton.back');
    expect(rows[1773].translations.en.value).toBe('Value 1773');
  });

  it('uses smaller key pages when fetching many languages', async () => {
    const languages = Array.from({ length: 29 }, (_, index) => ({
      id: `lang-${index}`,
      language_code: `l${index}`,
      language_name: `Language ${index}`,
    }));
    const keys = Array.from({ length: 150 }, (_, index) => ({
      id: `key-${index}`,
      key: `key.${index}`,
      translations: languages.map(lang => ({
        id: `t-${index}-${lang.id}`,
        project_language_id: lang.id,
        value: `v-${index}-${lang.language_code}`,
      })),
    }));
    const ranges: Array<[number, number]> = [];
    from.mockImplementation(table => {
      let start = 0;
      let end = 0;
      const query = {
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        in: vi.fn().mockReturnThis(),
        range: vi.fn((first: number, last: number) => {
          start = first;
          end = last;
          ranges.push([first, last]);
          return query;
        }),
        then: (resolve: (result: unknown) => unknown) => Promise.resolve({
          error: null,
          data: table === 'project_languages'
            ? languages
            : keys.slice(start, end + 1),
        }).then(resolve),
      };
      return query;
    });

    const rows = await getTranslationsGrid('project', languages.map(l => l.language_code));
    expect(ranges).toEqual([
      [0, 67],
      [68, 135],
      [136, 203],
    ]);
    expect(rows).toHaveLength(150);
    expect(rows[149].translations.l28.value).toBe('v-149-l28');
  });
});

describe('exportProjectTranslations', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('calls the server export endpoint with the session token and query parameters', async () => {
    getSession.mockResolvedValue({
      data: { session: { access_token: 'session-token' } },
      error: null,
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response('zip-bytes', { status: 200, headers: { 'content-type': 'application/zip' } })
    );
    globalThis.fetch = fetchMock as typeof fetch;

    const blob = await exportProjectTranslations({
      projectId: 'proj-1',
      languages: ['en', 'fr'],
      format: 'flat',
      fallback: 'en',
      type: 'zip',
    });

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v1/projects/proj-1/export?languages=en%2Cfr&format=flat&type=zip&fallback=en',
      expect.objectContaining({
        method: 'GET',
        headers: { Authorization: 'Bearer session-token' },
        cache: 'no-store',
      })
    );
    expect(await blob.text()).toBe('zip-bytes');
  });

  it('throws ExportRequestError with status and API error message on failure', async () => {
    getSession.mockResolvedValue({
      data: { session: { access_token: 'session-token' } },
      error: null,
    });
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: 'Key collision detected.' }), {
        status: 422,
        headers: { 'content-type': 'application/json' },
      })
    ) as typeof fetch;

    await expect(
      exportProjectTranslations({
        projectId: 'proj-1',
        languages: ['en'],
        format: 'nested',
        type: 'json',
      })
    ).rejects.toMatchObject({
      name: 'ExportRequestError',
      status: 422,
      message: 'Key collision detected.',
    });

    await expect(
      exportProjectTranslations({
        projectId: 'proj-1',
        languages: ['en'],
        format: 'nested',
        type: 'json',
      })
    ).rejects.toBeInstanceOf(ExportRequestError);
  });

  it('fails cleanly when the user session is missing', async () => {
    getSession.mockResolvedValue({
      data: { session: null },
      error: null,
    });

    await expect(
      exportProjectTranslations({
        projectId: 'proj-1',
        languages: ['en'],
        format: 'nested',
        type: 'json',
      })
    ).rejects.toThrow('Not authenticated. Please sign in again.');
  });
});
