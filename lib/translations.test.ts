import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { getSession, from } = vi.hoisted(() => ({
  getSession: vi.fn(),
  from: vi.fn(),
}));
vi.mock('./supabase', () => ({ supabase: { auth: { getSession }, from } }));

import { deleteMissingTranslations, ExportRequestError, exportProjectTranslations } from './translations';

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

describe('deleteMissingTranslations', () => {
  function setup(keyCount: number, deleteError: Error | null = null) {
    const keys = Array.from({ length: keyCount }, (_, index) => ({ id: `id-${index}`, key: `key-${index}` }));
    const deleted: string[][] = [];
    from.mockImplementation((table: string) => {
      const chain = {
        select: () => chain,
        delete: () => chain,
        eq: () => chain,
        order: () => chain,
        single: async () => ({ data: { id: 'language-fr' }, error: null }),
        range: async (start: number, end: number) => ({ data: keys.slice(start, end + 1), error: null }),
        in: async (_column: string, ids: string[]) => {
          expect(table).toBe('translations');
          deleted.push(ids);
          return { error: deleteError };
        },
      };
      return chain;
    });
    return deleted;
  }

  it('deletes everything except the kept keys in batches that fit in a URL', async () => {
    const deleted = setup(1250);
    await expect(deleteMissingTranslations('project-1', 'fr', ['key-0', 'key-1249'])).resolves.toBe(1248);

    const ids = deleted.flat();
    expect(new Set(ids).size).toBe(1248);
    expect(ids).not.toContain('id-0');
    expect(ids).not.toContain('id-1249');
    expect(Math.max(...deleted.map((batch) => batch.length))).toBe(100);
  });

  it('makes no delete request when every key is kept', async () => {
    const deleted = setup(1);
    await expect(deleteMissingTranslations('project-1', 'fr', ['key-0'])).resolves.toBe(0);
    expect(deleted).toEqual([]);
  });

  it('reports a failed delete', async () => {
    setup(10, new Error('boom'));
    await expect(deleteMissingTranslations('project-1', 'fr', [])).rejects.toThrow('boom');
  });
});
