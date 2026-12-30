import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

/**
 * Runs the fresh-install schema in an in-process Postgres and checks the
 * contract in ../audits/access_matrix.md as each kind of caller.
 */

const id = (suffix: number) => `00000000-0000-4000-8000-${String(suffix).padStart(12, '0')}`;

const users = { admin: id(1), owner: id(2), member: id(3), stranger: id(4), otherOwner: id(5) };
const project = id(10);
const otherProject = id(11);
// The member can view and edit French, only view Spanish, and not see German.
const french = id(20);
const spanish = id(21);
const german = id(22);
const otherFrench = id(23);
const key = id(30);
const otherKey = id(31);
const emptyKey = id(32);
const frenchText = id(40);
const spanishText = id(41);
const germanText = id(42);
const otherText = id(43);

/** The parts of Supabase that the schema depends on. */
const SUPABASE_STUB = `
  CREATE ROLE anon NOLOGIN;
  CREATE ROLE authenticated NOLOGIN;
  CREATE ROLE service_role NOLOGIN BYPASSRLS;
  CREATE SCHEMA auth;
  CREATE TABLE auth.users (id UUID PRIMARY KEY, email TEXT);
  CREATE FUNCTION auth.uid() RETURNS UUID LANGUAGE sql STABLE AS
    $$ SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  GRANT USAGE ON SCHEMA auth, public TO anon, authenticated, service_role;
  -- Supabase grants new tables to the API roles; the schema has to take that back.
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
`;

const SEED = `
  INSERT INTO auth.users (id, email) VALUES
    ${Object.entries(users).map(([name, userId]) => `('${userId}', '${name}@example.com')`).join(', ')};
  INSERT INTO platform_admins (user_id) VALUES ('${users.admin}');
  INSERT INTO projects (id, name) VALUES ('${project}', 'Website'), ('${otherProject}', 'Other');
  INSERT INTO project_languages (id, project_id, language_code) VALUES
    ('${french}', '${project}', 'fr'), ('${spanish}', '${project}', 'es'), ('${german}', '${project}', 'de'),
    ('${otherFrench}', '${otherProject}', 'fr');
  INSERT INTO translation_keys (id, project_id, key) VALUES
    ('${key}', '${project}', 'greeting'), ('${emptyKey}', '${project}', 'untranslated'), ('${otherKey}', '${otherProject}', 'greeting');
  INSERT INTO translations (id, key_id, project_language_id, value) VALUES
    ('${frenchText}', '${key}', '${french}', 'old fr'), ('${spanishText}', '${key}', '${spanish}', 'old es'),
    ('${germanText}', '${key}', '${german}', 'old de'), ('${otherText}', '${otherKey}', '${otherFrench}', 'old other');
  UPDATE translations SET value = replace(value, 'old ', '');
  INSERT INTO project_members (project_id, user_id, role, view_languages, edit_languages) VALUES
    ('${project}', '${users.owner}', 'owner', NULL, NULL),
    ('${project}', '${users.member}', 'member', '{fr,es}', '{fr}'),
    ('${otherProject}', '${users.otherOwner}', 'owner', NULL, NULL);
  INSERT INTO project_invites (project_id, email, role, invited_by)
    SELECT id, 'invited@example.com', 'owner', '${users.admin}' FROM projects;
  INSERT INTO project_activity_log (project_id, action) SELECT id, 'seeded' FROM projects;
  INSERT INTO project_api_keys (project_id, name, key_prefix, key_hash) SELECT id, name, 'glt_', name FROM projects;
`;

let db: PGlite;

beforeAll(async () => {
  db = await PGlite.create();
  await db.exec(SUPABASE_STUB);
  await db.exec(readFileSync(new URL('./tms_full_schema_v12.sql', import.meta.url), 'utf8'));
  await db.exec(SEED);
}, 30_000);

afterAll(() => db?.close());

// Each test runs in a transaction that is rolled back.
beforeEach(() => db.exec('BEGIN'));
afterEach(() => db.exec('ROLLBACK'));

type Caller = keyof typeof users | 'anon' | 'service_role';

/** Run one statement as a caller, the way the Supabase Data API does. A failed statement is undone. */
async function as(caller: Caller, sql: string): Promise<Array<Record<string, unknown>>> {
  const role = caller === 'anon' || caller === 'service_role' ? caller : 'authenticated';
  const userId = caller === 'anon' || caller === 'service_role' ? '' : users[caller];
  await db.exec(`SAVEPOINT statement; SET LOCAL ROLE ${role}; SET LOCAL request.jwt.claim.sub = '${userId}'`);
  try {
    const { rows } = await db.query<Record<string, unknown>>(sql);
    await db.exec('RESET ROLE');
    return rows;
  } catch (error) {
    await db.exec('ROLLBACK TO SAVEPOINT statement');
    throw error;
  }
}

async function count(caller: Caller, table: string) {
  return Number((await as(caller, `SELECT count(*) AS count FROM ${table}`))[0].count);
}

/** Number of rows a write changed. Row-level security skips rows the caller may not change. */
async function changed(caller: Caller, sql: string) {
  return (await as(caller, `${sql} RETURNING 1`)).length;
}

const RLS_VIOLATION = /violates row-level security policy/;
const NO_PRIVILEGE = /permission denied/;

const addTranslation = (keyId: string, languageId: string) =>
  `INSERT INTO translations (key_id, project_language_id, value) VALUES ('${keyId}', '${languageId}', 'new')`;
const editTranslation = (translationId: string) =>
  `UPDATE translations SET value = 'changed' WHERE id = '${translationId}'`;
const makeAdmin = `SELECT set_platform_admin_access('${users.stranger}', true)`;

describe('database access rules', () => {
  it('protects every public table with row-level security and gives anonymous callers no access', async () => {
    const { rows } = await db.query<{ table: string; rls: boolean; anon: boolean }>(`
      SELECT relname AS table, relrowsecurity AS rls,
             has_table_privilege('anon', oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE') AS anon
      FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'`);

    expect(rows).not.toEqual([]);
    expect(rows.filter(({ rls, anon }) => !rls || anon)).toEqual([]);
    await expect(as('anon', 'SELECT * FROM projects')).rejects.toThrow(NO_PRIVILEGE);
    await expect(as('anon', 'SELECT is_platform_admin()')).rejects.toThrow(NO_PRIVILEGE);
  });

  it.each<[Caller, Record<string, number>]>([
    ['stranger', { projects: 0, project_languages: 0, translation_keys: 0, translations: 0, translation_history: 0, project_members: 0, platform_admins: 0, project_invites: 0, project_activity_log: 0 }],
    ['member', { projects: 1, project_languages: 3, translation_keys: 2, translations: 2, translation_history: 2, project_members: 1, platform_admins: 0, project_invites: 0, project_activity_log: 1 }],
    ['owner', { projects: 1, project_languages: 3, translation_keys: 2, translations: 3, translation_history: 3, project_members: 2, platform_admins: 0, project_invites: 1, project_activity_log: 1 }],
    ['admin', { projects: 2, project_languages: 4, translation_keys: 3, translations: 4, translation_history: 4, project_members: 3, platform_admins: 1, project_invites: 2, project_activity_log: 2 }],
  ])('shows %s only the rows they may read', async (caller, expected) => {
    const visible: Record<string, number> = {};
    for (const table of Object.keys(expected)) visible[table] = await count(caller, table);

    expect(visible).toEqual(expected);
  });

  it('hides languages a member cannot view, including their history', async () => {
    expect(await as('member', 'SELECT value FROM translations ORDER BY value')).toEqual([{ value: 'es' }, { value: 'fr' }]);
    expect(await as('member', 'SELECT new_value FROM translation_history ORDER BY new_value')).toEqual([{ new_value: 'es' }, { new_value: 'fr' }]);
  });

  it('lets members write translations only in languages they can edit', async () => {
    expect(await changed('member', editTranslation(frenchText))).toBe(1);
    expect(await changed('member', editTranslation(spanishText))).toBe(0);
    expect(await changed('member', editTranslation(germanText))).toBe(0);
    expect(await changed('member', editTranslation(otherText))).toBe(0);

    expect(await changed('member', addTranslation(emptyKey, french))).toBe(1);
    await expect(as('member', addTranslation(emptyKey, spanish))).rejects.toThrow(RLS_VIOLATION);
    // Moving an editable translation into a language the member can only view.
    await expect(as('member', `UPDATE translations SET key_id = '${emptyKey}', project_language_id = '${spanish}' WHERE id = '${frenchText}'`))
      .rejects.toThrow(RLS_VIOLATION);
  });

  it.each<Caller>(['member', 'stranger', 'otherOwner'])('stops %s from managing the project', async (caller) => {
    for (const table of ['projects', 'project_languages', 'translation_keys', 'project_members']) {
      const column = table === 'projects' ? 'id' : 'project_id';
      const assignment = { projects: "name = 'x'", project_languages: "language_name = 'x'", translation_keys: "key = key || 'x'", project_members: "role = 'owner', view_languages = NULL, edit_languages = NULL" }[table];
      expect(await changed(caller, `UPDATE ${table} SET ${assignment} WHERE ${column} = '${project}'`), `update ${table}`).toBe(0);
      expect(await changed(caller, `DELETE FROM ${table} WHERE ${column} = '${project}'`), `delete ${table}`).toBe(0);
    }
    expect(await changed(caller, `DELETE FROM translations WHERE id = '${frenchText}'`)).toBe(0);
    expect(await changed(caller, `UPDATE project_invites SET email = 'x' WHERE project_id = '${project}'`)).toBe(0);
    expect(await changed(caller, `DELETE FROM project_invites WHERE project_id = '${project}'`)).toBe(0);

    await expect(as(caller, `INSERT INTO project_languages (project_id, language_code) VALUES ('${project}', 'it')`)).rejects.toThrow(RLS_VIOLATION);
    await expect(as(caller, `INSERT INTO translation_keys (project_id, key) VALUES ('${project}', 'new')`)).rejects.toThrow(RLS_VIOLATION);
    await expect(as(caller, `INSERT INTO project_members (project_id, user_id, role) VALUES ('${project}', '${users.stranger}', 'owner')`)).rejects.toThrow(RLS_VIOLATION);
    await expect(as(caller, `INSERT INTO project_invites (project_id, email, role) VALUES ('${project}', 'x@example.com', 'owner')`)).rejects.toThrow(RLS_VIOLATION);
  });

  it('lets owners manage their own project', async () => {
    expect(await changed('owner', `UPDATE projects SET name = 'Renamed' WHERE id = '${project}'`)).toBe(1);
    expect(await changed('owner', `INSERT INTO project_languages (project_id, language_code) VALUES ('${project}', 'it')`)).toBe(1);
    expect(await changed('owner', `INSERT INTO translation_keys (project_id, key) VALUES ('${project}', 'new')`)).toBe(1);
    expect(await changed('owner', editTranslation(germanText))).toBe(1);
    expect(await changed('owner', `DELETE FROM translations WHERE id = '${germanText}'`)).toBe(1);
    expect(await changed('owner', `UPDATE project_members SET edit_languages = '{fr,es}' WHERE user_id = '${users.member}'`)).toBe(1);
    expect(await changed('owner', `DELETE FROM project_members WHERE user_id = '${users.member}'`)).toBe(1);
    expect(await changed('owner', `DELETE FROM project_languages WHERE id = '${spanish}'`)).toBe(1);
    expect(await changed('owner', `DELETE FROM translation_keys WHERE id = '${key}'`)).toBe(1);
    expect(await changed('owner', `DELETE FROM projects WHERE id = '${project}'`)).toBe(1);
  });

  it('stops owners from moving rows into a project where they are only a member', async () => {
    await as('service_role', `INSERT INTO project_members (project_id, user_id, role, view_languages, edit_languages)
      VALUES ('${otherProject}', '${users.owner}', 'member', '{fr}', '{fr}')`);

    for (const [table, row] of [['project_languages', spanish], ['translation_keys', emptyKey]]) {
      await expect(as('owner', `UPDATE ${table} SET project_id = '${otherProject}' WHERE id = '${row}'`), table).rejects.toThrow(RLS_VIOLATION);
    }
    await expect(as('owner', `UPDATE project_members SET project_id = '${otherProject}' WHERE user_id = '${users.member}'`))
      .rejects.toThrow(RLS_VIOLATION);
  });

  it('lets only platform admins create projects', async () => {
    const create = "INSERT INTO projects (name) VALUES ('New')";

    for (const caller of ['stranger', 'member', 'owner'] as const) {
      await expect(as(caller, create), caller).rejects.toThrow(RLS_VIOLATION);
    }
    expect(await changed('admin', create)).toBe(1);
  });

  it('rejects a translation that joins a key and a language from different projects', async () => {
    for (const caller of ['owner', 'otherOwner', 'admin'] as const) {
      await expect(as(caller, addTranslation(emptyKey, otherFrench)), caller).rejects.toThrow(RLS_VIOLATION);
    }
  });

  it('keeps platform-admin changes and API keys on the server', async () => {
    for (const caller of ['member', 'owner', 'admin'] as const) {
      await expect(as(caller, `INSERT INTO platform_admins (user_id) VALUES ('${users.stranger}')`), caller).rejects.toThrow(NO_PRIVILEGE);
      await expect(as(caller, 'DELETE FROM platform_admins'), caller).rejects.toThrow(NO_PRIVILEGE);
      await expect(as(caller, makeAdmin), caller).rejects.toThrow('permission denied for function set_platform_admin_access');
      await expect(as(caller, 'SELECT * FROM project_api_keys'), caller).rejects.toThrow(NO_PRIVILEGE);
    }
    expect(await count('service_role', 'project_api_keys')).toBe(2);
    expect(await as('service_role', makeAdmin)).toEqual([{ set_platform_admin_access: true }]);
    expect(await count('stranger', 'projects')).toBe(2);
  });

  it('always keeps one platform admin', async () => {
    const revoke = `SELECT set_platform_admin_access('${users.admin}', false)`;

    await expect(as('service_role', revoke)).rejects.toThrow('At least one platform admin is required.');
    await as('service_role', makeAdmin);
    await as('service_role', revoke);
    expect(await count('service_role', 'platform_admins')).toBe(1);
    await expect(db.exec('TRUNCATE platform_admins')).rejects.toThrow('The platform admin table cannot be truncated.');
  });

  it('records who changed a translation, and does not let clients write history', async () => {
    await as('member', editTranslation(frenchText));

    expect(await as('member', "SELECT old_value, new_value, updated_by FROM translation_history WHERE new_value = 'changed'"))
      .toEqual([{ old_value: 'fr', new_value: 'changed', updated_by: users.member }]);
    for (const caller of ['member', 'owner', 'admin'] as const) {
      await expect(as(caller, `INSERT INTO translation_history (translation_id, new_value) VALUES ('${frenchText}', 'forged')`), caller).rejects.toThrow(NO_PRIVILEGE);
      await expect(as(caller, 'DELETE FROM translation_history'), caller).rejects.toThrow(NO_PRIVILEGE);
    }
  });

  it('limits activity log entries to the caller\'s projects', async () => {
    const log = (projectId: string) => `INSERT INTO project_activity_log (project_id, action) VALUES ('${projectId}', 'test')`;

    expect(await changed('member', log(project))).toBe(1);
    await expect(as('member', log(otherProject))).rejects.toThrow(RLS_VIOLATION);
    await expect(as('stranger', log(project))).rejects.toThrow(RLS_VIOLATION);
  });

  it('refuses memberships whose edit languages are not viewable', async () => {
    await expect(as('service_role', `UPDATE project_members SET edit_languages = '{de}' WHERE user_id = '${users.member}'`))
      .rejects.toThrow('edit_subset_of_view');
  });
});
