import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { getSession } = vi.hoisted(() => ({
  getSession: vi.fn(),
}));
vi.mock('./supabase', () => ({ supabase: { auth: { getSession } } }));

import { ExportRequestError, exportProjectTranslations } from './translations';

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
