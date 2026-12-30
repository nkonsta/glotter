import type { User } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeSupabase, type FakeQueryCall, type FakeQueryResult } from '@/lib/testing/fakeSupabase';

const mocks = vi.hoisted(() => ({
  getSupabaseAdminClient: vi.fn(),
}));

vi.mock('@/lib/serverSupabase', () => ({
  getSupabaseAdminClient: mocks.getSupabaseAdminClient,
}));

import { DELETE, GET, PATCH, POST } from './route';

const adminId = 'admin-user';
const otherAdminId = 'other-admin';
const ownerId = 'owner-user';

const accounts = [adminId, otherAdminId, ownerId].map((id) => ({
  id,
  email: `${id}@example.com`,
  created_at: '2026-01-01T00:00:00Z',
  user_metadata: id === ownerId ? { display_name: 'Olive Owner' } : {},
})) as unknown as User[];

const handlers = { GET, POST, PATCH, DELETE };
type Method = keyof typeof handlers;

/** Answers queries with two platform admins; `override` replaces the answer for a call. */
function setup(override: (call: FakeQueryCall) => FakeQueryResult | undefined = () => undefined) {
  const fake = createFakeSupabase((call) => {
    const answer = override(call);
    if (answer) return answer;
    if (call.table === 'platform_admins' && call.single) {
      const isAdmin = [adminId, otherAdminId].includes(call.filters.user_id as string);
      return { data: isAdmin ? { user_id: call.filters.user_id } : null };
    }
    if (call.table === 'platform_admins' && call.head) return { count: 2 };
    if (call.table === 'rpc/set_platform_admin_access') return { data: true };
    return { data: [] };
  }, { 'admin-session': adminId, 'owner-session': ownerId }, accounts);
  mocks.getSupabaseAdminClient.mockReturnValue(fake.client);
  return fake;
}

function send(method: Method, body?: unknown, token: string | null = 'admin-session') {
  return handlers[method](new Request('http://localhost/api/admin/users', {
    method,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
}

function changes(fake: ReturnType<typeof setup>) {
  return [
    ...fake.calls.filter((call) => call.insert || call.update || call.delete || call.table.startsWith('rpc/')),
    ...fake.authChanges,
  ];
}

describe('/api/admin/users', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe.each<[Method, unknown]>([
    ['GET', undefined],
    ['POST', { email: 'new@example.com', password: 'long-enough-password' }],
    ['PATCH', { userId: ownerId, isPlatformAdmin: true }],
    ['DELETE', { userId: otherAdminId }],
  ])('%s access', (method, body) => {
    it.each<[string, string | null, number]>([
      ['a request without a session', null, 401],
      ['an invalid session', 'expired-session', 401],
      ['a signed-in user who is not a platform admin', 'owner-session', 403],
    ])('rejects %s and changes nothing', async (_caller, token, status) => {
      const fake = setup();

      const response = await send(method, body, token);

      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ error: expect.any(String) });
      expect(changes(fake)).toEqual([]);
    });

    it('fails closed when the admin check cannot be completed', async () => {
      const fake = setup((call) => (call.table === 'platform_admins' ? { error: new Error('down') } : undefined));

      expect((await send(method, body)).status).toBe(500);
      expect(changes(fake)).toEqual([]);
    });

    it('accepts a platform admin', async () => {
      setup();

      expect((await send(method, body)).status).toBe(200);
    });
  });

  it('lists accounts with their admin status, project access and project languages', async () => {
    setup((call) => {
      if (call.single) return undefined;
      switch (call.table) {
        case 'platform_admins':
          return { data: [{ user_id: adminId }] };
        case 'projects':
          return { data: [{ id: 'project-1', name: 'Website' }] };
        case 'project_members':
          return { data: [{ id: 'membership-1', project_id: 'project-1', user_id: ownerId, role: 'owner', view_languages: null, edit_languages: null, created_at: '2026-01-02T00:00:00Z' }] };
        case 'project_languages':
          return { data: [{ project_id: 'project-1', language_code: 'fr', language_name: 'French' }] };
      }
    });

    const payload = await (await send('GET')).json();

    expect(payload.projects).toEqual([{ id: 'project-1', name: 'Website', languages: [{ code: 'fr', name: 'French' }] }]);
    expect(payload.users).toHaveLength(accounts.length);
    expect(payload.users.find((user: { id: string }) => user.id === adminId)).toMatchObject({ isPlatformAdmin: true, assignments: [] });
    expect(payload.users.find((user: { id: string }) => user.id === ownerId)).toMatchObject({
      displayName: 'Olive Owner',
      isPlatformAdmin: false,
      assignments: [{ projectId: 'project-1', projectName: 'Website', role: 'owner' }],
    });
  });

  it('creates a confirmed account with a normalized email', async () => {
    const fake = setup();

    const response = await send('POST', { email: '  New@Example.com ', password: 'long-enough-password', displayName: ' New ' });

    expect(response.status).toBe(200);
    expect(fake.authChanges).toEqual([{
      type: 'createUser',
      attributes: {
        email: 'new@example.com',
        password: 'long-enough-password',
        email_confirm: true,
        user_metadata: { display_name: 'New' },
      },
    }]);
    expect(JSON.stringify(await response.json())).not.toContain('long-enough-password');
  });

  it.each([
    ['no password', { email: 'new@example.com' }],
    ['an empty email', { email: '  ', password: 'long-enough-password' }],
    ['a password under 12 characters', { email: 'new@example.com', password: 'elevenchars' }],
  ])('does not create an account with %s', async (_reason, body) => {
    const fake = setup();

    expect((await send('POST', body)).status).toBe(400);
    expect(fake.authChanges).toEqual([]);
  });

  it.each([
    ['grants', { userId: ownerId, isPlatformAdmin: true }, { p_user_id: ownerId, p_enabled: true, p_remove_memberships: false }],
    ['revokes', { userId: otherAdminId, isPlatformAdmin: false, removeProjectMemberships: true }, { p_user_id: otherAdminId, p_enabled: false, p_remove_memberships: true }],
  ])('%s platform-admin access for the selected account only', async (_action, body, args) => {
    const fake = setup();

    expect((await send('PATCH', body)).status).toBe(200);
    expect(changes(fake)).toEqual([expect.objectContaining({ table: 'rpc/set_platform_admin_access', args })]);
  });

  it('does not let admins revoke their own access or change an unknown account', async () => {
    const fake = setup();

    expect((await send('PATCH', { userId: adminId, isPlatformAdmin: false })).status).toBe(400);
    expect((await send('PATCH', { userId: 'gone', isPlatformAdmin: true })).status).toBe(404);
    expect(changes(fake)).toEqual([]);
  });

  it('reports that the final platform admin cannot be revoked', async () => {
    setup((call) => (call.table.startsWith('rpc/') ? { error: { code: '23514' } } : undefined));

    expect((await send('PATCH', { userId: otherAdminId, isPlatformAdmin: false })).status).toBe(409);
  });

  it('clears references to an account before deleting it, and touches no other account', async () => {
    const fake = setup();

    expect((await send('DELETE', { userId: ownerId })).status).toBe(200);

    const writes = fake.calls.filter((call) => call.update || call.delete);
    expect(writes.map(({ table, update, delete: deleted, filters }) => ({ table, update, deleted, filters }))).toEqual([
      { table: 'translations', update: { updated_by: null }, filters: { updated_by: ownerId } },
      { table: 'translation_history', update: { updated_by: null }, filters: { updated_by: ownerId } },
      { table: 'project_activity_log', update: { user_id: null }, filters: { user_id: ownerId } },
      { table: 'project_invites', update: { invited_by: null }, filters: { invited_by: ownerId } },
      { table: 'platform_admins', deleted: true, filters: { user_id: ownerId } },
    ]);
    expect(fake.authChanges).toEqual([{ type: 'deleteUser', userId: ownerId }]);
  });

  it('keeps the account when a reference cannot be cleared', async () => {
    const fake = setup((call) => (call.table === 'project_invites' ? { error: new Error('down') } : undefined));

    expect((await send('DELETE', { userId: ownerId })).status).toBe(500);
    expect(fake.authChanges).toEqual([]);
  });

  it('does not let admins delete themselves', async () => {
    const fake = setup();

    expect((await send('DELETE', { userId: adminId })).status).toBe(400);
    expect(changes(fake)).toEqual([]);
  });

  it('does not delete the final platform admin', async () => {
    const fake = setup((call) => (call.head ? { count: 1 } : undefined));

    expect((await send('DELETE', { userId: otherAdminId })).status).toBe(409);
    expect(changes(fake)).toEqual([]);
  });

  it('keeps the account when the database refuses to remove the final platform admin', async () => {
    const fake = setup((call) => (call.table === 'platform_admins' && call.delete ? { error: { code: '23514' } } : undefined));

    expect((await send('DELETE', { userId: otherAdminId })).status).toBe(409);
    expect(fake.authChanges).toEqual([]);
  });
});
