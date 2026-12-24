import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getSupabaseAdminClient: vi.fn(),
}));

vi.mock('@/lib/serverSupabase', () => ({
  getSupabaseAdminClient: mocks.getSupabaseAdminClient,
}));

import { POST } from './route';

const projectId = '11111111-1111-4111-8111-111111111111';
const userId = '22222222-2222-4222-8222-222222222222';

type Row = Record<string, unknown>;
type Entry = { key: string; langCode: string; value: string | null };

function setup({ knownKeys = (() => true) as (key: string) => boolean, isAdmin = true, membership = null as Row | null, lookupError = null as Error | null, skippedKey = '' } = {}) {
  const lookups: string[][] = [];
  const createdKeys: Row[][] = [];
  const written: Row[][] = [];

  mocks.getSupabaseAdminClient.mockReturnValue({
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: userId } }, error: null }) },
    from: vi.fn((table: string) => {
      const chain = {
        select: vi.fn(() => chain),
        eq: vi.fn(() => chain),
        maybeSingle: vi.fn(async () => ({
          data: table === 'platform_admins' ? (isAdmin ? { user_id: userId } : null) : membership,
          error: null,
        })),
        in: vi.fn(async (_column: string, values: string[]) => {
          if (table === 'project_languages') {
            return { data: values.map((code) => ({ id: `language-${code}`, language_code: code })), error: null };
          }
          lookups.push(values);
          return lookupError
            ? { data: null, error: lookupError }
            : { data: values.filter(knownKeys).map((key) => ({ id: `id-${key}`, key })), error: null };
        }),
        upsert: vi.fn((rows: Row[]) => {
          if (table === 'translations') {
            written.push(rows);
            return Promise.resolve({ error: null });
          }
          createdKeys.push(rows);
          return { select: async () => ({ data: rows.filter(({ key }) => key !== skippedKey).map(({ key }) => ({ id: `id-${key}`, key })), error: null }) };
        }),
      };
      return chain;
    }),
  });

  return { lookups, createdKeys, written };
}

function save(entries: Entry[]) {
  return POST(new Request('http://localhost/api/translations/bulk-save', {
    method: 'POST',
    headers: { authorization: 'Bearer session-token', 'content-type': 'application/json' },
    body: JSON.stringify({ projectId, entries }),
  }));
}

function makeEntries(count: number): Entry[] {
  return Array.from({ length: count }, (_, index) => ({ key: `section.key-${index}`, langCode: 'en', value: `Value ${index}` }));
}

describe('POST /api/translations/bulk-save', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps URL lookups small and writes in larger batches', async () => {
    const { lookups, createdKeys, written } = setup();
    const response = await save(makeEntries(985));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ count: 985 });
    expect(lookups).toHaveLength(10);
    expect(Math.max(...lookups.map((keys) => keys.length))).toBe(100);
    expect(createdKeys).toEqual([]);
    expect(written.map((rows) => rows.length)).toEqual([500, 485]);
    expect(written.flat()[984]).toMatchObject({
      key_id: 'id-section.key-984',
      project_language_id: 'language-en',
      value: 'Value 984',
      updated_by: userId,
    });
  });

  it('creates unknown keys and uses the returned ids without reading them again', async () => {
    const { lookups, createdKeys, written } = setup({ knownKeys: (key) => key === 'section.key-0' });
    const response = await save(makeEntries(3));

    await expect(response.json()).resolves.toEqual({ count: 3 });
    expect(lookups).toHaveLength(1);
    expect(createdKeys.flat().map((row) => row.key)).toEqual(['section.key-1', 'section.key-2']);
    expect(written.flat().map((row) => row.key_id)).toEqual(['id-section.key-0', 'id-section.key-1', 'id-section.key-2']);
  });

  it('writes a cell once when it is sent twice, keeping the last value', async () => {
    const { written } = setup();
    const response = await save([
      { key: 'title', langCode: 'en', value: 'First' },
      { key: 'title', langCode: 'EN', value: 'Last' },
      { key: 'title', langCode: 'fr', value: 'Titre' },
    ]);

    await expect(response.json()).resolves.toEqual({ count: 3 });
    expect(written.flat().map((row) => row.value)).toEqual(['Last', 'Titre']);
  });

  it('writes nothing when the keys cannot be read', async () => {
    const { createdKeys, written } = setup({ lookupError: new Error('boom') });
    const response = await save(makeEntries(300));

    expect(response.status).toBe(500);
    expect(createdKeys).toEqual([]);
    expect(written).toEqual([]);
  });

  it('writes no translations when a key was not created', async () => {
    const { written } = setup({ knownKeys: () => false, skippedKey: 'section.key-2' });
    const response = await save(makeEntries(3));

    expect(response.status).toBe(500);
    expect(written).toEqual([]);
  });

  it.each<[string, Row | null, string, (key: string) => boolean]>([
    ['a user outside the project', null, 'en', () => true],
    ['a member without edit access to the language', { role: 'member', edit_languages: ['fr'] }, 'en', () => true],
    ['a member who would create a key', { role: 'member', edit_languages: ['en'] }, 'en', () => false],
  ])('rejects %s', async (_name, membership, langCode, knownKeys) => {
    const { createdKeys, written } = setup({ isAdmin: false, membership, knownKeys });
    const response = await save([{ key: 'title', langCode, value: 'Title' }]);

    expect(response.status).toBe(403);
    expect(createdKeys).toEqual([]);
    expect(written).toEqual([]);
  });

  it('lets a member save in a language they can edit', async () => {
    const { written } = setup({ isAdmin: false, membership: { role: 'member', edit_languages: ['EN'] } });
    const response = await save([{ key: 'title', langCode: 'en', value: 'Title' }]);

    expect(response.status).toBe(200);
    expect(written.flat()).toHaveLength(1);
  });
});
