import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  flattenJsonToMap,
  loadProjectNameMap,
  parseCliArgs,
  parseEnvContent,
  resolveLanguageName,
  scanTranslationsDirectory,
  syncProjectToSupabase,
} from './bulk-import.mjs';

function createFakeSupabase(initialState = {}) {
  let seq = 1;
  const nextId = (prefix) => `${prefix}-${seq++}`;
  const state = {
    projects: [...(initialState.projects ?? [])],
    project_languages: [...(initialState.project_languages ?? [])],
    translation_keys: [...(initialState.translation_keys ?? [])],
    translations: [...(initialState.translations ?? [])],
  };
  const orderedRangeCalls = [];

  function filterRows(table, filters) {
    return state[table].filter((row) =>
      filters.every((filter) => {
        if (filter.op === 'eq') return row[filter.col] === filter.val;
        if (filter.op === 'in') return filter.val.includes(row[filter.col]);
        return true;
      }),
    );
  }

  function makeSelectBuilder(table, filters = [], rangeBounds = null, orderSpec = null) {
    return {
      eq(col, val) {
        return makeSelectBuilder(table, [...filters, { op: 'eq', col, val }], rangeBounds, orderSpec);
      },
      in(col, val) {
        return makeSelectBuilder(table, [...filters, { op: 'in', col, val }], rangeBounds, orderSpec);
      },
      order(col, opts = {}) {
        return makeSelectBuilder(table, filters, rangeBounds, { col, ascending: opts.ascending !== false });
      },
      range(from, to) {
        orderedRangeCalls.push({ table, hasOrder: Boolean(orderSpec), orderCol: orderSpec?.col ?? null });
        return makeSelectBuilder(table, filters, [from, to], orderSpec);
      },
      then(resolve) {
        let rows = filterRows(table, filters).map((row) => ({ ...row }));
        if (orderSpec) {
          rows.sort((a, b) => {
            const cmp = String(a[orderSpec.col]).localeCompare(String(b[orderSpec.col]));
            return orderSpec.ascending ? cmp : -cmp;
          });
        }
        if (rangeBounds) {
          rows = rows.slice(rangeBounds[0], rangeBounds[1] + 1);
        }
        resolve({ data: rows, error: null });
      },
    };
  }

  function makeDeleteBuilder(table, filters = []) {
    return {
      eq(col, val) {
        return makeDeleteBuilder(table, [...filters, { op: 'eq', col, val }]);
      },
      in(col, val) {
        return makeDeleteBuilder(table, [...filters, { op: 'in', col, val }]);
      },
      then(resolve) {
        const toRemove = new Set(filterRows(table, filters));
        if (table === 'translation_keys') {
          const removedIds = new Set([...toRemove].map((r) => r.id));
          state.translations = state.translations.filter((t) => !removedIds.has(t.key_id));
        }
        if (table === 'project_languages') {
          const removedIds = new Set([...toRemove].map((r) => r.id));
          state.translations = state.translations.filter((t) => !removedIds.has(t.project_language_id));
        }
        state[table] = state[table].filter((row) => !toRemove.has(row));
        resolve({ error: null });
      },
    };
  }

  return {
    state,
    orderedRangeCalls,
    from(table) {
      return {
        select() {
          return makeSelectBuilder(table);
        },
        insert(record) {
          const created = { id: nextId(table), ...record };
          state[table].push(created);
          return {
            select() {
              return {
                single: async () => ({ data: { ...created }, error: null }),
              };
            },
          };
        },
        upsert(rows, { onConflict } = {}) {
          const conflictCols = (onConflict ?? '').split(',').map((c) => c.trim()).filter(Boolean);
          const upserted = [];
          for (const input of rows) {
            const existing = conflictCols.length > 0
              ? state[table].find((row) => conflictCols.every((col) => row[col] === input[col]))
              : null;
            if (existing) {
              Object.assign(existing, input);
              upserted.push({ ...existing });
            } else {
              const created = { id: nextId(table), ...input };
              state[table].push(created);
              upserted.push({ ...created });
            }
          }
          const result = { data: upserted, error: null };
          return {
            select() {
              return Promise.resolve(result);
            },
            then(resolve) {
              resolve(result);
            },
          };
        },
        delete() {
          return makeDeleteBuilder(table);
        },
      };
    },
  };
}

describe('bulk-import helpers', () => {
  it('flattens nested JSON, decodes unicode escapes, and preserves flat dotted keys', () => {
    const map = flattenJsonToMap({
      'home.title': 'Hello \\u2014 World',
      nested: { greeting: 'Hi', count: 3, list: ['a', 'b'] },
    });
    expect(map.get('home.title')).toBe('Hello — World');
    expect(map.get('nested.greeting')).toBe('Hi');
    expect(map.get('nested.count')).toBe('3');
    expect(map.get('nested.list')).toBe('["a","b"]');
  });

  it('rejects duplicate flattened translation keys in either insertion order', () => {
    expect(() => flattenJsonToMap({ a: { b: 'x' }, 'a.b': 'y' }, '', new Map(), 'en.json')).toThrow(
      'Duplicate flattened translation key "a.b" in en.json',
    );
    expect(() => flattenJsonToMap({ 'a.b': 'y', a: { b: 'x' } }, '', new Map(), 'en.json')).toThrow(
      'Duplicate flattened translation key "a.b" in en.json',
    );
  });

  it('resolves language names via Intl.DisplayNames', () => {
    expect(resolveLanguageName('en', 'auto')).toBe('English');
    expect(resolveLanguageName('el', 'auto')).toBe('Greek');
    expect(resolveLanguageName('en', 'none')).toBeNull();
  });

  it('parses CLI flags, validates options, and parses env files', () => {
    const args = parseCliArgs([
      '/tmp/trans',
      '--map', 'apro=Apro Mobile React',
      '--map', 'patrol=QR-Patrol Mobile React',
      '--only', 'apro,patrol',
      '--mode', 'replace',
      '--prune-languages',
      '--actor-id', '123e4567-e89b-12d3-a456-426614174000',
      '--chunk-size', '250',
      '--dry-run',
    ]);
    expect(args.dir).toBe('/tmp/trans');
    expect(args.map.get('apro')).toBe('Apro Mobile React');
    expect(args.map.get('patrol')).toBe('QR-Patrol Mobile React');
    expect([...args.only]).toEqual(['apro', 'patrol']);
    expect(args.mode).toBe('replace');
    expect(args.pruneLanguages).toBe(true);
    expect(args.actorId).toBe('123e4567-e89b-12d3-a456-426614174000');
    expect(args.chunkSize).toBe(250);
    expect(args.dryRun).toBe(true);

    expect(() => parseCliArgs(['/tmp/trans', '--prune-languages'])).toThrow('--prune-languages can only be used with --mode replace');
    expect(() => parseCliArgs(['/tmp/trans', '--allow-empty-replace'])).toThrow('--allow-empty-replace can only be used with --mode replace');
    expect(() => parseCliArgs(['/tmp/trans', '--actor-id', 'not-a-uuid'])).toThrow('Invalid --actor-id');
    expect(() => parseCliArgs(['/tmp/trans', '--mode', 'invalid'])).toThrow('Invalid --mode');

    expect(parseEnvContent('# comment\nFOO="bar"\nBAZ=\'qux\'\nPLAIN=123\n')).toEqual({
      FOO: 'bar',
      BAZ: 'qux',
      PLAIN: '123',
    });
  });

  it('scans a directory of project folders, applies map overrides, and rejects invalid files or map typos', () => {
    const root = mkdtempSync(join(tmpdir(), 'glotter-bulk-'));
    try {
      mkdirSync(join(root, 'apro'));
      mkdirSync(join(root, 'brinks'));
      writeFileSync(join(root, 'apro', 'en.json'), JSON.stringify({ 'a.b': 'Hello' }));
      writeFileSync(join(root, 'brinks', 'en.json'), JSON.stringify({ 'a.b': 'Hi' }));
      writeFileSync(join(root, 'brinks', 'el.json'), JSON.stringify({ 'a.b': 'Γεια' }));
      writeFileSync(join(root, 'map.json'), JSON.stringify({ apro: 'Apro Mobile React' }));

      const nameMap = loadProjectNameMap(join(root, 'map.json'), new Map([['brinks', 'Brinks Mobile React']]));
      const specs = scanTranslationsDirectory(root, { nameMap });

      expect(specs.map((s) => s.projectName)).toEqual(['Apro Mobile React', 'Brinks Mobile React']);
      expect(specs[1].languages.map((l) => `${l.code}:${l.name}`)).toEqual(['el:Greek', 'en:English']);
      expect(specs[1].allKeys).toEqual(['a.b']);

      expect(() =>
        scanTranslationsDirectory(root, { nameMap: new Map([['aprp', 'Apro Mobile React']]) }),
      ).toThrow('Mapped folder "aprp" was not found');

      writeFileSync(join(root, 'apro', 'package.json'), JSON.stringify({ name: 'stray' }));
      expect(() => scanTranslationsDirectory(root)).toThrow('Unexpected JSON filename "package.json"');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('syncProjectToSupabase', () => {
  it('creates a new project with languages, keys, and translations', async () => {
    const fake = createFakeSupabase();
    const spec = {
      folder: 'apro',
      projectName: 'Apro Mobile React',
      languages: [
        { code: 'en', name: 'English', entries: new Map([['k1', 'One'], ['k2', 'Two']]) },
      ],
      allKeys: ['k1', 'k2'],
    };

    const summary = await syncProjectToSupabase(fake, spec, { mode: 'replace' });
    expect(summary.projectAction).toBe('create');
    expect(summary.languagesAdded).toBe(1);
    expect(summary.keysAdded).toBe(2);
    expect(summary.translationsUpserted).toBe(2);
    expect(fake.state.projects).toHaveLength(1);
    expect(fake.state.project_languages).toHaveLength(1);
    expect(fake.state.translation_keys).toHaveLength(2);
    expect(fake.state.translations).toHaveLength(2);
  });

  it('skips unchanged rows in merge mode, preserving updated_by and updated_at', async () => {
    const fake = createFakeSupabase({
      projects: [{ id: 'proj-1', name: 'Demo' }],
      project_languages: [{ id: 'lang-en', project_id: 'proj-1', language_code: 'en', language_name: 'English', is_active: true }],
      translation_keys: [
        { id: 'key-same', project_id: 'proj-1', key: 'same' },
        { id: 'key-change', project_id: 'proj-1', key: 'change' },
        { id: 'key-extra', project_id: 'proj-1', key: 'extra' },
      ],
      translations: [
        { id: 'tr-1', key_id: 'key-same', project_language_id: 'lang-en', value: 'Unchanged', updated_by: 'user-original', updated_at: '2026-01-01T00:00:00Z' },
        { id: 'tr-2', key_id: 'key-change', project_language_id: 'lang-en', value: 'Old', updated_by: 'user-original', updated_at: '2026-01-01T00:00:00Z' },
        { id: 'tr-3', key_id: 'key-extra', project_language_id: 'lang-en', value: 'Keep extra', updated_by: 'user-original', updated_at: '2026-01-01T00:00:00Z' },
      ],
    });

    const spec = {
      folder: 'demo',
      projectName: 'Demo',
      languages: [
        { code: 'en', name: 'English', entries: new Map([['same', 'Unchanged'], ['change', 'New'], ['added', 'Fresh']]) },
      ],
      allKeys: ['added', 'change', 'same'],
    };

    const summary = await syncProjectToSupabase(fake, spec, { mode: 'merge' });
    expect(summary.translationsUpserted).toBe(2);
    expect(summary.translationsSkipped).toBe(1);
    expect(summary.keysDeleted).toBe(0);

    const untouched = fake.state.translations.find((t) => t.key_id === 'key-same');
    expect(untouched.updated_by).toBe('user-original');
    expect(untouched.updated_at).toBe('2026-01-01T00:00:00Z');

    const changed = fake.state.translations.find((t) => t.key_id === 'key-change');
    expect(changed.value).toBe('New');
    expect(fake.state.translation_keys.map((k) => k.key)).toContain('extra');
  });

  it('replaces an existing project, fills missing language names, prunes stale keys and per-language stale rows, and supports --prune-languages', async () => {
    const fake = createFakeSupabase({
      projects: [{ id: 'proj-1', name: 'QR-Patrol Mobile React' }],
      project_languages: [
        { id: 'lang-en', project_id: 'proj-1', language_code: 'en', language_name: null, is_active: true },
        { id: 'lang-fr', project_id: 'proj-1', language_code: 'fr', language_name: 'French', is_active: true },
        { id: 'lang-de', project_id: 'proj-1', language_code: 'de', language_name: 'German', is_active: true },
      ],
      translation_keys: [
        { id: 'key-keep', project_id: 'proj-1', key: 'keep.key' },
        { id: 'key-only-en', project_id: 'proj-1', key: 'only.en' },
        { id: 'key-stale', project_id: 'proj-1', key: 'stale.key' },
      ],
      translations: [
        { id: 'tr-1', key_id: 'key-keep', project_language_id: 'lang-en', value: 'Same', updated_by: 'user-1' },
        { id: 'tr-2', key_id: 'key-only-en', project_language_id: 'lang-en', value: 'English only' },
        { id: 'tr-3', key_id: 'key-only-en', project_language_id: 'lang-fr', value: 'Removed from fr' },
        { id: 'tr-4', key_id: 'key-stale', project_language_id: 'lang-en', value: 'Stale value' },
        { id: 'tr-5', key_id: 'key-keep', project_language_id: 'lang-de', value: 'Alt' },
      ],
    });

    const spec = {
      folder: 'patrol',
      projectName: 'QR-Patrol Mobile React',
      languages: [
        { code: 'en', name: 'English', entries: new Map([['keep.key', 'Same'], ['only.en', 'English only'], ['new.key', 'Added']]) },
        { code: 'fr', name: 'French', entries: new Map([['keep.key', 'Nouvelle valeur'], ['new.key', 'Ajouté']]) },
      ],
      allKeys: ['keep.key', 'new.key', 'only.en'],
    };

    const drySummary = await syncProjectToSupabase(fake, spec, { mode: 'replace', pruneLanguages: true, dryRun: true });
    expect(drySummary.projectAction).toBe('reuse');
    expect(drySummary.languagesUpdated).toBe(1);
    expect(drySummary.languagesPruned).toBe(1);
    expect(drySummary.keysAdded).toBe(1);
    expect(drySummary.keysDeleted).toBe(1);
    expect(drySummary.translationsUpserted).toBe(3); // new.key (en) + keep.key & new.key (fr)
    expect(drySummary.translationsSkipped).toBe(2); // keep.key & only.en (en) unchanged
    expect(drySummary.staleTranslationsDeleted).toBe(1); // only.en removed from fr
    expect(fake.state.translation_keys).toHaveLength(3); // dry-run mutated nothing

    const summary = await syncProjectToSupabase(fake, spec, { mode: 'replace', pruneLanguages: true });
    expect(summary.languagesPruned).toBe(1);
    expect(summary.keysDeleted).toBe(1);
    expect(summary.translationsUpserted).toBe(3);
    expect(summary.translationsSkipped).toBe(2);
    expect(summary.staleTranslationsDeleted).toBe(1);
    expect(fake.state.project_languages.map((l) => l.language_code).sort()).toEqual(['en', 'fr']);
    expect(fake.state.project_languages.find((l) => l.language_code === 'en').language_name).toBe('English');
    expect(fake.state.translation_keys.map((k) => k.key).sort()).toEqual(['keep.key', 'new.key', 'only.en']);
    expect(fake.state.translations).toHaveLength(5);
    expect(fake.state.translations.find((t) => t.key_id === 'key-keep' && t.project_language_id === 'lang-en').updated_by).toBe('user-1');
    expect(fake.state.translations.find((t) => t.key_id === 'key-only-en' && t.project_language_id === 'lang-fr')).toBeUndefined();
  });

  it('refuses zero-key replace unless allowEmptyReplace is set', async () => {
    const fake = createFakeSupabase({
      projects: [{ id: 'proj-1', name: 'Demo' }],
      translation_keys: [{ id: 'key-1', project_id: 'proj-1', key: 'k1' }],
    });
    const emptySpec = {
      folder: 'demo',
      projectName: 'Demo',
      languages: [{ code: 'en', name: 'English', entries: new Map() }],
      allKeys: [],
    };

    await expect(syncProjectToSupabase(fake, emptySpec, { mode: 'replace' })).rejects.toThrow(
      'Refusing to run replace mode with 0 keys',
    );
    const allowed = await syncProjectToSupabase(fake, emptySpec, { mode: 'replace', allowEmptyReplace: true });
    expect(allowed.keysDeleted).toBe(1);
  });

  it('preserves existing translations in add-only mode', async () => {
    const fake = createFakeSupabase({
      projects: [{ id: 'proj-1', name: 'Demo' }],
      project_languages: [{ id: 'lang-en', project_id: 'proj-1', language_code: 'en', language_name: 'English', is_active: true }],
      translation_keys: [{ id: 'key-1', project_id: 'proj-1', key: 'k1' }],
      translations: [{ id: 'tr-1', key_id: 'key-1', project_language_id: 'lang-en', value: 'Keep me' }],
    });

    const spec = {
      folder: 'demo',
      projectName: 'Demo',
      languages: [
        { code: 'en', name: 'English', entries: new Map([['k1', 'Overwrite attempt'], ['k2', 'New value']]) },
      ],
      allKeys: ['k1', 'k2'],
    };

    const summary = await syncProjectToSupabase(fake, spec, { mode: 'add-only' });
    expect(summary.translationsUpserted).toBe(1);
    expect(summary.translationsSkipped).toBe(1);
    expect(fake.state.translations.find((t) => t.key_id === 'key-1').value).toBe('Keep me');
  });

  it('orders every paginated query by id across >1000 rows', async () => {
    const existingKeys = [];
    const existingTranslations = [];
    const entries = new Map();
    for (let i = 0; i < 1205; i++) {
      const id = `key-${String(i).padStart(4, '0')}`;
      const key = `k.${i}`;
      existingKeys.push({ id, project_id: 'proj-1', key });
      existingTranslations.push({
        id: `tr-${String(i).padStart(4, '0')}`,
        key_id: id,
        project_language_id: 'lang-en',
        value: `val-${i}`,
      });
      entries.set(key, i === 1204 ? 'changed-val' : `val-${i}`);
    }

    const fake = createFakeSupabase({
      projects: [{ id: 'proj-1', name: 'Large' }],
      project_languages: [{ id: 'lang-en', project_id: 'proj-1', language_code: 'en', language_name: 'English', is_active: true }],
      translation_keys: existingKeys,
      translations: existingTranslations,
    });

    const spec = {
      folder: 'large',
      projectName: 'Large',
      languages: [{ code: 'en', name: 'English', entries }],
      allKeys: Array.from(entries.keys()).sort(),
    };

    const summary = await syncProjectToSupabase(fake, spec, { mode: 'merge' });
    expect(summary.translationsUpserted).toBe(1);
    expect(summary.translationsSkipped).toBe(1204);
    expect(fake.orderedRangeCalls.length).toBeGreaterThan(4);
    expect(fake.orderedRangeCalls.every((call) => call.hasOrder && call.orderCol === 'id')).toBe(true);
  });
});
