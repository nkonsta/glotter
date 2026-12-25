import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getSupabaseAdminClient: vi.fn(),
}));

vi.mock('@/lib/serverSupabase', () => ({
  getSupabaseAdminClient: mocks.getSupabaseAdminClient,
}));

import { POST } from './route';

const userId = 'user-1';

type Lookup = { data?: unknown; error?: unknown };

/** Answers the four lookups; anything not given is what a permitted owner would get. */
function setup(overrides: Record<string, Lookup> = {}, user: { id: string } | null = { id: userId }) {
  const lookups: Record<string, Lookup> = {
    platform_admins: { data: null },
    project_languages: { data: { project_id: 'project-1', language_code: 'fr' } },
    translation_keys: { data: { project_id: 'project-1' } },
    project_members: { data: { role: 'owner', edit_languages: [] } },
    ...overrides,
  };
  const upsert = vi.fn(() => ({
    select: () => ({ single: async () => ({ data: { id: 'translation-1' }, error: null }) }),
  }));
  const from = vi.fn((table: string) => {
    const chain = {
      select: () => chain,
      eq: () => chain,
      maybeSingle: async () => ({ data: null, error: null, ...lookups[table] }),
      upsert,
    };
    return chain;
  });
  mocks.getSupabaseAdminClient.mockReturnValue({
    auth: { getUser: async () => ({ data: { user }, error: null }) },
    from,
  });
  return { upsert, from };
}

function save(body: Record<string, unknown> = {}) {
  return POST(new Request('http://localhost/api/translations/save', {
    method: 'POST',
    headers: { authorization: 'Bearer session-token', 'content-type': 'application/json' },
    body: JSON.stringify({ projectId: 'project-1', keyId: 'key-1', projectLanguageId: 'language-1', value: 'Bonjour', ...body }),
  }));
}

describe('POST /api/translations/save', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ['a platform admin', { platform_admins: { data: { user_id: userId } }, project_members: { data: null } }],
    ['a project owner', {}],
    ['a member with edit access', { project_members: { data: { role: 'member', edit_languages: ['FR'] } } }],
  ])('saves for %s', async (_name, overrides) => {
    const { upsert } = setup(overrides);
    const response = await save();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ translationId: 'translation-1' });
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({ key_id: 'key-1', project_language_id: 'language-1', value: 'Bonjour', updated_by: userId }),
      { onConflict: 'key_id,project_language_id' }
    );
  });

  const failure = { error: new Error('boom') };
  it.each([
    ['a user outside the project', { project_members: { data: null } }, 403],
    ['a member without edit access', { project_members: { data: { role: 'member', edit_languages: ['de'] } } }, 403],
    ['an unknown language', { project_languages: { data: null } }, 404],
    ['a language of another project', { project_languages: { data: { project_id: 'other', language_code: 'fr' } } }, 400],
    ['a key of another project', { translation_keys: { data: { project_id: 'other' } } }, 400],
    ['an unknown key', { translation_keys: { data: null } }, 400],
    ['a failed admin lookup', { platform_admins: failure }, 500],
    ['a failed language lookup', { project_languages: failure }, 500],
    ['a failed key lookup', { translation_keys: failure }, 500],
    ['a failed membership lookup', { project_members: failure }, 500],
  ])('does not save for %s', async (_name, overrides, status) => {
    const { upsert } = setup(overrides);
    const response = await save();

    expect(response.status).toBe(status);
    expect(upsert).not.toHaveBeenCalled();
  });

  it('rejects a language code that does not match the language', async () => {
    const { upsert } = setup();
    expect((await save({ languageCode: 'de' })).status).toBe(400);
    expect(upsert).not.toHaveBeenCalled();
  });

  it('makes no queries without a valid session', async () => {
    const { from } = setup({}, null);
    expect((await save()).status).toBe(401);
    expect(from).not.toHaveBeenCalled();
  });
});
