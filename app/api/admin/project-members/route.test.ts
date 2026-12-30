import type { User } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeSupabase, type FakeQueryCall } from '@/lib/testing/fakeSupabase';

const mocks = vi.hoisted(() => ({
  getSupabaseAdminClient: vi.fn(),
}));

vi.mock('@/lib/serverSupabase', () => ({
  getSupabaseAdminClient: mocks.getSupabaseAdminClient,
}));

import { DELETE, GET, POST } from './route';

const projectId = 'project-1';

const accounts = ['admin', 'owner', 'member', 'other-owner', 'newcomer'].map((id) => ({
  id,
  email: `${id}@example.com`,
  user_metadata: {},
})) as unknown as User[];

const memberships = [
  { id: 'm-owner', project_id: projectId, user_id: 'owner', role: 'owner', view_languages: null, edit_languages: null },
  { id: 'm-member', project_id: projectId, user_id: 'member', role: 'member', view_languages: ['de', 'fr'], edit_languages: ['fr'] },
  { id: 'm-other', project_id: 'project-2', user_id: 'other-owner', role: 'owner', view_languages: null, edit_languages: null },
];

/** Applies the recorded filters, so a query that forgets one sees rows it should not. */
function matching(rows: Array<Record<string, unknown>>, call: FakeQueryCall) {
  return rows.filter((row) => Object.entries(call.filters).every(([column, value]) => row[column] === value));
}

function setup({ failOn }: { failOn?: (call: FakeQueryCall) => boolean } = {}) {
  const fake = createFakeSupabase((call) => {
    if (failOn?.(call)) return { error: new Error('down') };
    if (call.insert) return { data: { id: 'm-new', created_at: '2026-01-01T00:00:00Z', ...call.insert } };
    if (call.update || call.delete) return {};
    const rows = matching(call.table === 'platform_admins' ? [{ user_id: 'admin' }] : memberships, call);
    return { data: call.single ? rows[0] ?? null : rows };
  }, Object.fromEntries(accounts.map(({ id }) => [`${id}-session`, id])), accounts);
  mocks.getSupabaseAdminClient.mockReturnValue(fake.client);
  return fake;
}

function get(query: Record<string, string>, token: string | null = 'owner-session') {
  return GET(new Request(`http://localhost/api/admin/project-members?${new URLSearchParams(query)}`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  }));
}

function send(handler: typeof POST, body: unknown, token: string | null = 'owner-session') {
  return handler(new Request('http://localhost/api/admin/project-members', {
    method: 'POST',
    headers: token ? { authorization: `Bearer ${token}` } : {},
    body: JSON.stringify(body),
  }));
}

function changes(fake: ReturnType<typeof setup>) {
  return fake.calls.filter((call) => call.insert || call.update || call.delete);
}

describe('/api/admin/project-members', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe.each<[string, (token: string | null) => Promise<Response>]>([
    ['GET', (token) => get({ projectId }, token)],
    ['GET by email', (token) => get({ projectId, email: 'newcomer@example.com' }, token)],
    ['POST', (token) => send(POST, { projectId, userId: 'newcomer', role: 'owner' }, token)],
    ['DELETE', (token) => send(DELETE, { projectId, userId: 'member' }, token)],
  ])('%s access', (_method, request) => {
    it.each<[string, string | null, number]>([
      ['a request without a session', null, 401],
      ['an invalid session', 'expired-session', 401],
      ['a project member who is not an owner', 'member-session', 403],
      ['the owner of another project', 'other-owner-session', 403],
      ['a user without any project', 'newcomer-session', 403],
    ])('rejects %s and changes nothing', async (_caller, token, status) => {
      const fake = setup();

      const response = await request(token);

      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ error: expect.any(String) });
      expect(changes(fake)).toEqual([]);
    });

    it.each(['platform_admins', 'project_members'])('fails closed when %s cannot be read', async (table) => {
      const fake = setup({ failOn: (call) => call.table === table });

      expect((await request('owner-session')).status).toBe(500);
      expect(changes(fake)).toEqual([]);
    });

    it.each(['owner-session', 'admin-session'])('accepts %s', async (token) => {
      setup();

      expect((await request(token)).status).toBe(200);
    });
  });

  it('lists only the members of the requested project', async () => {
    setup();

    const { members } = await (await get({ projectId })).json();

    expect(members).toEqual([
      expect.objectContaining({ userId: 'owner', role: 'owner', email: 'owner@example.com', viewLanguages: null, editLanguages: null }),
      expect.objectContaining({ userId: 'member', role: 'member', email: 'member@example.com', viewLanguages: ['de', 'fr'], editLanguages: ['fr'] }),
    ]);
  });

  it.each([
    ['finds an account that can be added', ' Newcomer@Example.com ', 200],
    ['reports an unknown email', 'nobody@example.com', 404],
    ['reports an existing member', 'member@example.com', 409],
    ['reports a platform admin', 'admin@example.com', 409],
    ['rejects an empty email', ' ', 400],
  ])('%s', async (_case, email, status) => {
    setup();

    expect((await get({ projectId, email })).status).toBe(status);
  });

  it('adds a member with normalized languages', async () => {
    const fake = setup();

    const response = await send(POST, {
      projectId, userId: 'newcomer', role: 'Member', viewLanguages: ['FR', ' de ', 'fr'], editLanguages: ['FR'],
    });

    expect((await response.json()).status).toBe('created');
    expect(changes(fake).map((call) => call.insert)).toEqual([
      { project_id: projectId, user_id: 'newcomer', role: 'member', view_languages: ['de', 'fr'], edit_languages: ['fr'] },
    ]);
  });

  it('stores no language list for owners, who can use every language', async () => {
    const fake = setup();

    await send(POST, { projectId, userId: 'newcomer', role: 'owner', viewLanguages: ['fr'], editLanguages: ['fr'] });

    expect(changes(fake)[0].insert).toMatchObject({ role: 'owner', view_languages: null, edit_languages: null });
  });

  it.each([
    ['an unknown role', { userId: 'newcomer', role: 'admin' }, 400],
    ['a member without a view language', { userId: 'newcomer', role: 'member', viewLanguages: [] }, 400],
    ['an edit language the member cannot view', { userId: 'newcomer', role: 'member', viewLanguages: ['fr'], editLanguages: ['de'] }, 400],
    ['an account that no longer exists', { userId: 'gone', role: 'owner' }, 404],
    ['a platform admin', { userId: 'admin', role: 'owner' }, 409],
  ])('does not add %s', async (_case, body, status) => {
    const fake = setup();

    expect((await send(POST, { projectId, ...body })).status).toBe(status);
    expect(changes(fake)).toEqual([]);
  });

  it('updates only the existing membership when access changes', async () => {
    const fake = setup();

    const response = await send(POST, { projectId, userId: 'member', role: 'member', viewLanguages: ['fr'], editLanguages: [] });

    expect((await response.json()).status).toBe('updated');
    expect(changes(fake)).toEqual([
      expect.objectContaining({ filters: { id: 'm-member' }, update: { role: 'member', view_languages: ['fr'], edit_languages: [] } }),
    ]);
  });

  it('writes nothing when access is unchanged', async () => {
    const fake = setup();

    const response = await send(POST, { projectId, userId: 'member', role: 'member', viewLanguages: ['fr', 'de'], editLanguages: ['fr'] });

    expect((await response.json()).status).toBe('unchanged');
    expect(changes(fake)).toEqual([]);
  });

  it('removes one user from one project', async () => {
    const fake = setup();

    expect((await send(DELETE, { projectId, userId: 'member' })).status).toBe(200);
    expect(changes(fake)).toEqual([
      expect.objectContaining({ table: 'project_members', delete: true, filters: { project_id: projectId, user_id: 'member' } }),
    ]);
  });
});
