import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';

const VALID_MODES = new Set(['merge', 'replace', 'add-only']);
const VALID_LANGUAGE_NAME_MODES = new Set(['auto', 'none']);
const LANGUAGE_CODE_RE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_CHUNK_SIZE = 500;
const MAX_CHUNK_SIZE = 1000;
const IN_FILTER_CHUNK_SIZE = 100;
const PAGE_SIZE = 1000;

export function decodeUnicodeEscapes(input) {
  if (!/\\u[0-9a-fA-F]{4}/.test(input)) return input;
  return input.replace(/\\u([0-9a-fA-F]{4})/g, (match, hex) => {
    try {
      return String.fromCharCode(parseInt(hex, 16));
    } catch {
      return match;
    }
  });
}

export function normalizeLeafValue(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return decodeUnicodeEscapes(value);
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

export function flattenJsonToMap(input, prefix = '', out = new Map(), sourceLabel = null) {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return out;
  }
  for (const [key, value] of Object.entries(input)) {
    const nextKey = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      flattenJsonToMap(value, nextKey, out, sourceLabel);
    } else {
      if (out.has(nextKey)) {
        const location = sourceLabel ? ` in ${sourceLabel}` : '';
        throw new Error(`Duplicate flattened translation key "${nextKey}"${location}.`);
      }
      out.set(nextKey, normalizeLeafValue(value));
    }
  }
  return out;
}

export function resolveLanguageName(code, mode = 'auto') {
  if (mode === 'none') return null;
  try {
    const displayNames = new Intl.DisplayNames(['en'], { type: 'language' });
    const name = displayNames.of(code);
    if (!name || name.toLowerCase() === code.toLowerCase()) return null;
    return name;
  } catch {
    return null;
  }
}

export function chunkArray(items, size) {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

export function parseEnvContent(content) {
  const parsed = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    parsed[key] = value;
  }
  return parsed;
}

export function loadEnvDefaults(envFilePath, cwd = process.cwd(), env = process.env) {
  const candidates = envFilePath
    ? [resolve(cwd, envFilePath)]
    : [resolve(cwd, '.env.local'), resolve(cwd, '.env')];

  for (const filePath of candidates) {
    if (!existsSync(filePath)) {
      if (envFilePath) {
        throw new Error(`Env file not found: ${filePath}`);
      }
      continue;
    }
    const entries = parseEnvContent(readFileSync(filePath, 'utf8'));
    for (const [key, value] of Object.entries(entries)) {
      if (env[key] === undefined) {
        env[key] = value;
      }
    }
  }
}

export function parseCliArgs(argv) {
  const options = {
    dir: null,
    map: new Map(),
    mapFile: null,
    only: null,
    mode: 'merge',
    languageNames: 'auto',
    envFile: null,
    chunkSize: DEFAULT_CHUNK_SIZE,
    actorId: null,
    pruneLanguages: false,
    allowEmptyReplace: false,
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--dry-run') {
      options.dryRun = true;
      continue;
    }
    if (arg === '--prune-languages') {
      options.pruneLanguages = true;
      continue;
    }
    if (arg === '--allow-empty-replace') {
      options.allowEmptyReplace = true;
      continue;
    }

    const requireValue = (flag) => {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new Error(`Missing value for ${flag}.`);
      }
      i += 1;
      return next;
    };

    if (arg === '--map') {
      const pair = requireValue('--map');
      const eqIdx = pair.indexOf('=');
      if (eqIdx <= 0 || eqIdx === pair.length - 1) {
        throw new Error(`Invalid --map value "${pair}". Expected folder=Project Name.`);
      }
      const folder = pair.slice(0, eqIdx).trim();
      const projectName = pair.slice(eqIdx + 1).trim();
      if (!folder || !projectName) {
        throw new Error(`Invalid --map value "${pair}". Expected folder=Project Name.`);
      }
      options.map.set(folder, projectName);
      continue;
    }

    if (arg === '--map-file') {
      options.mapFile = requireValue('--map-file');
      continue;
    }

    if (arg === '--only') {
      const list = requireValue('--only')
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
      if (list.length === 0) {
        throw new Error('--only requires at least one folder name.');
      }
      options.only = new Set(list);
      continue;
    }

    if (arg === '--mode') {
      const mode = requireValue('--mode').trim().toLowerCase();
      if (!VALID_MODES.has(mode)) {
        throw new Error(`Invalid --mode "${mode}". Use one of: merge, replace, add-only.`);
      }
      options.mode = mode;
      continue;
    }

    if (arg === '--language-names') {
      const mode = requireValue('--language-names').trim().toLowerCase();
      if (!VALID_LANGUAGE_NAME_MODES.has(mode)) {
        throw new Error(`Invalid --language-names "${mode}". Use auto or none.`);
      }
      options.languageNames = mode;
      continue;
    }

    if (arg === '--env-file') {
      options.envFile = requireValue('--env-file');
      continue;
    }

    if (arg === '--chunk-size') {
      const raw = requireValue('--chunk-size');
      const num = Number(raw);
      if (!Number.isInteger(num) || num < 1 || num > MAX_CHUNK_SIZE) {
        throw new Error(`Invalid --chunk-size "${raw}". Must be an integer between 1 and ${MAX_CHUNK_SIZE}.`);
      }
      options.chunkSize = num;
      continue;
    }

    if (arg === '--actor-id') {
      const actorId = requireValue('--actor-id').trim();
      if (!UUID_RE.test(actorId)) {
        throw new Error(`Invalid --actor-id "${actorId}". Expected a UUID.`);
      }
      options.actorId = actorId;
      continue;
    }

    if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    }

    if (options.dir !== null) {
      throw new Error(`Unexpected positional argument: ${arg}`);
    }
    options.dir = arg;
  }

  if (options.pruneLanguages && options.mode !== 'replace') {
    throw new Error('--prune-languages can only be used with --mode replace.');
  }

  if (options.allowEmptyReplace && options.mode !== 'replace') {
    throw new Error('--allow-empty-replace can only be used with --mode replace.');
  }

  return options;
}

export function loadProjectNameMap(mapFilePath, cliMap) {
  const merged = new Map();
  if (mapFilePath) {
    const raw = readFileSync(resolve(mapFilePath), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Map file must contain a JSON object mapping folder names to project names.');
    }
    for (const [folder, projectName] of Object.entries(parsed)) {
      if (typeof projectName !== 'string' || !projectName.trim()) {
        throw new Error(`Invalid project name for folder "${folder}" in map file.`);
      }
      merged.set(folder.trim(), projectName.trim());
    }
  }
  for (const [folder, projectName] of cliMap.entries()) {
    merged.set(folder, projectName);
  }
  return merged;
}

export function scanTranslationsDirectory(rootDir, { nameMap = new Map(), only = null, languageNames = 'auto' } = {}) {
  const resolvedRoot = resolve(rootDir);
  if (!existsSync(resolvedRoot) || !statSync(resolvedRoot).isDirectory()) {
    throw new Error(`Directory not found: ${resolvedRoot}`);
  }

  const folderNames = readdirSync(resolvedRoot)
    .filter((entry) => !entry.startsWith('.'))
    .filter((entry) => statSync(join(resolvedRoot, entry)).isDirectory())
    .sort((a, b) => a.localeCompare(b));

  const folderSet = new Set(folderNames);
  for (const mappedFolder of nameMap.keys()) {
    if (!folderSet.has(mappedFolder)) {
      throw new Error(`Mapped folder "${mappedFolder}" was not found inside ${resolvedRoot}.`);
    }
  }

  const selectedFolders = only
    ? folderNames.filter((name) => only.has(name))
    : folderNames;

  if (only) {
    for (const requested of only) {
      if (!folderSet.has(requested)) {
        throw new Error(`Folder "${requested}" listed in --only was not found inside ${resolvedRoot}.`);
      }
    }
  }

  const projects = [];
  for (const folder of selectedFolders) {
    const folderPath = join(resolvedRoot, folder);
    const jsonFiles = readdirSync(folderPath)
      .filter((entry) => !entry.startsWith('.') && extname(entry).toLowerCase() === '.json')
      .filter((entry) => statSync(join(folderPath, entry)).isFile())
      .sort((a, b) => a.localeCompare(b));

    if (jsonFiles.length === 0) continue;

    const projectName = nameMap.get(folder) ?? folder;
    const languages = [];
    const seenLanguageCodes = new Set();
    const allKeys = new Set();

    for (const file of jsonFiles) {
      const filePath = join(folderPath, file);
      const code = basename(file, extname(file)).trim().toLowerCase();
      if (!LANGUAGE_CODE_RE.test(code)) {
        throw new Error(
          `Unexpected JSON filename "${file}" in ${folderPath}: "${code}" is not a valid language code (expected e.g. en.json or pt-br.json).`,
        );
      }
      if (seenLanguageCodes.has(code)) {
        throw new Error(`Duplicate language code "${code}" found in ${folderPath}.`);
      }
      seenLanguageCodes.add(code);

      const rawText = readFileSync(filePath, 'utf8');
      let parsed;
      try {
        parsed = JSON.parse(rawText);
      } catch (err) {
        throw new Error(`Failed to parse JSON file ${filePath}: ${err.message}`);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`Translation file must contain a JSON object: ${filePath}`);
      }
      const entries = flattenJsonToMap(parsed, '', new Map(), filePath);
      for (const key of entries.keys()) {
        allKeys.add(key);
      }
      languages.push({
        code,
        name: resolveLanguageName(code, languageNames),
        entries,
      });
    }

    projects.push({
      folder,
      projectName,
      languages,
      allKeys: Array.from(allKeys).sort(),
    });
  }

  return projects;
}

async function fetchAllRows(buildQuery) {
  const rows = [];
  let from = 0;
  while (true) {
    const { data, error } = await buildQuery(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    const page = data ?? [];
    rows.push(...page);
    if (page.length < PAGE_SIZE) break;
    from += PAGE_SIZE;
  }
  return rows;
}

export async function syncProjectToSupabase(supabase, projectSpec, options = {}) {
  const {
    mode = 'merge',
    chunkSize = DEFAULT_CHUNK_SIZE,
    actorId = null,
    pruneLanguages = false,
    allowEmptyReplace = false,
    dryRun = false,
    log = () => {},
  } = options;

  if (pruneLanguages && mode !== 'replace') {
    throw new Error('pruneLanguages can only be used with mode="replace".');
  }

  if (mode === 'replace' && projectSpec.allKeys.length === 0 && !allowEmptyReplace) {
    throw new Error(
      `Refusing to run replace mode with 0 keys for "${projectSpec.projectName}" (from ${projectSpec.folder}/). Pass --allow-empty-replace to confirm deleting all keys.`,
    );
  }

  const { data: matchingProjects, error: projectLookupError } = await supabase
    .from('projects')
    .select('id, name')
    .eq('name', projectSpec.projectName);

  if (projectLookupError) throw projectLookupError;

  if ((matchingProjects ?? []).length > 1) {
    throw new Error(
      `Multiple existing projects match name "${projectSpec.projectName}". Rename duplicates or target uniquely before importing.`,
    );
  }

  let project = matchingProjects?.[0] ?? null;
  const projectAction = project ? 'reuse' : 'create';

  if (!project && !dryRun) {
    const { data: created, error: createError } = await supabase
      .from('projects')
      .insert({ name: projectSpec.projectName })
      .select('id, name')
      .single();
    if (createError) throw createError;
    project = created;
  }

  const existingLanguages = project
    ? await fetchAllRows((from, to) =>
        supabase
          .from('project_languages')
          .select('id, language_code, language_name, is_active')
          .eq('project_id', project.id)
          .order('id', { ascending: true })
          .range(from, to),
      )
    : [];

  const existingLangByCode = new Map(
    existingLanguages.map((row) => [row.language_code.toLowerCase(), row]),
  );

  const langUpserts = [];
  const languagesAdded = [];
  const languagesUpdated = [];

  for (const lang of projectSpec.languages) {
    const existing = existingLangByCode.get(lang.code);
    if (!existing) {
      languagesAdded.push(lang.code);
      langUpserts.push({
        project_id: project?.id,
        language_code: lang.code,
        language_name: lang.name,
        is_active: true,
      });
    } else if (!existing.is_active || (!existing.language_name && lang.name)) {
      languagesUpdated.push(lang.code);
      langUpserts.push({
        project_id: project?.id,
        language_code: lang.code,
        language_name: existing.language_name || lang.name,
        is_active: true,
      });
    }
  }

  const incomingLangSet = new Set(projectSpec.languages.map((lang) => lang.code));
  const languagesToPrune =
    mode === 'replace' && pruneLanguages
      ? existingLanguages.filter((row) => !incomingLangSet.has(row.language_code.toLowerCase()))
      : [];

  if (!dryRun && langUpserts.length > 0) {
    const { error: langUpsertError } = await supabase
      .from('project_languages')
      .upsert(langUpserts, { onConflict: 'project_id,language_code' });
    if (langUpsertError) throw langUpsertError;
  }

  if (!dryRun && languagesToPrune.length > 0) {
    for (const chunk of chunkArray(languagesToPrune.map((row) => row.id), IN_FILTER_CHUNK_SIZE)) {
      const { error: deleteLangError } = await supabase
        .from('project_languages')
        .delete()
        .in('id', chunk);
      if (deleteLangError) throw deleteLangError;
    }
  }

  const activeLanguages =
    !dryRun && project
      ? await fetchAllRows((from, to) =>
          supabase
            .from('project_languages')
            .select('id, language_code')
            .eq('project_id', project.id)
            .eq('is_active', true)
            .order('id', { ascending: true })
            .range(from, to),
        )
      : existingLanguages;

  const langIdByCode = new Map(
    activeLanguages.map((row) => [row.language_code.toLowerCase(), row.id]),
  );

  const existingKeys = project
    ? await fetchAllRows((from, to) =>
        supabase
          .from('translation_keys')
          .select('id, key')
          .eq('project_id', project.id)
          .order('id', { ascending: true })
          .range(from, to),
      )
    : [];

  const keyIdByKey = new Map(existingKeys.map((row) => [row.key, row.id]));
  const incomingKeySet = new Set(projectSpec.allKeys);
  const missingKeys = projectSpec.allKeys.filter((key) => !keyIdByKey.has(key));
  const staleKeys =
    mode === 'replace'
      ? existingKeys.filter((row) => !incomingKeySet.has(row.key))
      : [];

  if (!dryRun && missingKeys.length > 0) {
    for (const keyChunk of chunkArray(missingKeys, chunkSize)) {
      const { data: insertedKeys, error: keyUpsertError } = await supabase
        .from('translation_keys')
        .upsert(
          keyChunk.map((key) => ({ project_id: project.id, key })),
          { onConflict: 'project_id,key' },
        )
        .select('id, key');
      if (keyUpsertError) throw keyUpsertError;
      for (const row of insertedKeys ?? []) {
        keyIdByKey.set(row.key, row.id);
      }
    }
  }

  if (!dryRun && staleKeys.length > 0) {
    for (const idChunk of chunkArray(staleKeys.map((row) => row.id), IN_FILTER_CHUNK_SIZE)) {
      const { error: deleteKeyError } = await supabase
        .from('translation_keys')
        .delete()
        .in('id', idChunk);
      if (deleteKeyError) throw deleteKeyError;
    }
    for (const row of staleKeys) {
      keyIdByKey.delete(row.key);
    }
  }

  // Fetch existing translation values for all modes when updating an existing project
  // so unchanged rows are skipped (preserving updated_by / updated_at).
  const existingValuesByLangAndKey = new Map();
  if (project) {
    const targetLangIds = projectSpec.languages
      .map((lang) => langIdByCode.get(lang.code))
      .filter(Boolean);

    for (const langId of targetLangIds) {
      const rows = await fetchAllRows((from, to) =>
        supabase
          .from('translations')
          .select('id, key_id, value')
          .eq('project_language_id', langId)
          .order('id', { ascending: true })
          .range(from, to),
      );
      const map = new Map();
      for (const row of rows) {
        map.set(row.key_id, row.value);
      }
      existingValuesByLangAndKey.set(langId, map);
    }
  }

  const staleKeyIdSet = new Set(staleKeys.map((row) => row.id));
  const keyByKeyId = new Map();
  for (const [k, id] of keyIdByKey.entries()) {
    if (!staleKeyIdSet.has(id)) {
      keyByKeyId.set(id, k);
    }
  }

  const timestamp = new Date().toISOString();
  let translationsToWrite = 0;
  let translationsSkipped = 0;
  let staleTranslationsDeleted = 0;

  for (const lang of projectSpec.languages) {
    const langId = langIdByCode.get(lang.code) ?? null;
    const existingForLang = langId ? existingValuesByLangAndKey.get(langId) : null;
    const rowsToUpsert = [];

    for (const [key, value] of lang.entries.entries()) {
      const keyId = keyIdByKey.get(key) ?? null;
      const hasExisting = Boolean(keyId && existingForLang && existingForLang.has(keyId));
      const existingValue = hasExisting ? existingForLang.get(keyId) : undefined;

      if (mode === 'add-only' && hasExisting && existingValue != null) {
        translationsSkipped += 1;
        continue;
      }

      if (hasExisting && existingValue === value) {
        translationsSkipped += 1;
        continue;
      }

      translationsToWrite += 1;
      if (!dryRun) {
        if (!keyId || !langId) {
          throw new Error(`Missing key or language ID while preparing "${projectSpec.projectName}" (${lang.code}, ${key}).`);
        }
        rowsToUpsert.push({
          key_id: keyId,
          project_language_id: langId,
          value,
          updated_by: actorId,
          updated_at: timestamp,
        });
      }
    }

    if (!dryRun && rowsToUpsert.length > 0) {
      for (const chunk of chunkArray(rowsToUpsert, chunkSize)) {
        const { error: upsertError } = await supabase
          .from('translations')
          .upsert(chunk, { onConflict: 'key_id,project_language_id' });
        if (upsertError) throw upsertError;
      }
    }

    if (mode === 'replace' && langId && existingForLang) {
      const staleKeyIdsForLang = [];
      for (const existingKeyId of existingForLang.keys()) {
        // Keys already deleted via staleKeys cascade automatically; only handle keys still present on the project
        // that are absent from this specific language's file.
        const keyName = keyByKeyId.get(existingKeyId);
        if (keyName !== undefined && !lang.entries.has(keyName)) {
          staleKeyIdsForLang.push(existingKeyId);
        }
      }
      staleTranslationsDeleted += staleKeyIdsForLang.length;
      if (!dryRun && staleKeyIdsForLang.length > 0) {
        for (const idChunk of chunkArray(staleKeyIdsForLang, IN_FILTER_CHUNK_SIZE)) {
          const { error: deleteTransError } = await supabase
            .from('translations')
            .delete()
            .eq('project_language_id', langId)
            .in('key_id', idChunk);
          if (deleteTransError) throw deleteTransError;
        }
      }
    }
  }

  const summary = {
    folder: projectSpec.folder,
    projectName: projectSpec.projectName,
    projectId: project?.id ?? null,
    projectAction,
    languagesTotal: projectSpec.languages.length,
    languagesAdded: languagesAdded.length,
    languagesUpdated: languagesUpdated.length,
    languagesPruned: languagesToPrune.length,
    keysTotal: projectSpec.allKeys.length,
    keysAdded: missingKeys.length,
    keysDeleted: staleKeys.length,
    translationsUpserted: translationsToWrite,
    translationsSkipped,
    staleTranslationsDeleted,
  };

  log(summary);
  return summary;
}

export function formatSummaryLine(summary, dryRun) {
  const prefix = dryRun ? '[dry-run] ' : '';
  const actionLabel = summary.projectAction === 'create' ? 'CREATE' : 'UPDATE';
  const parts = [
    `${prefix}${actionLabel} "${summary.projectName}" (from ${summary.folder}/)`,
    `langs=${summary.languagesTotal} (+${summary.languagesAdded}${summary.languagesUpdated ? `, ~${summary.languagesUpdated}` : ''}${summary.languagesPruned ? `, -${summary.languagesPruned}` : ''})`,
    `keys=${summary.keysTotal} (+${summary.keysAdded}${summary.keysDeleted ? `, -${summary.keysDeleted}` : ''})`,
    `translations=${summary.translationsUpserted}${summary.translationsSkipped ? ` (unchanged/skipped ${summary.translationsSkipped})` : ''}${summary.staleTranslationsDeleted ? ` (deleted ${summary.staleTranslationsDeleted})` : ''}`,
  ];
  return parts.join(' | ');
}

function formatSupabaseTarget(url) {
  try {
    return new URL(url).host;
  } catch {
    return '(invalid URL)';
  }
}

function printUsage() {
  console.log(`Usage: node scripts/bulk-import.mjs <translations-dir> [options]

Bulk create/update Glotter projects, languages, keys, and translations from a folder of
<project-folder>/<language-code>.json files (flat or nested JSON).

Options:
  --map <folder=Name>          Map a subfolder name to a Glotter project name (repeatable)
  --map-file <path>            JSON file mapping folder names to project names
  --only <a,b,...>             Import only the listed subfolder names
  --mode <merge|replace|add-only>
                               merge (default): upsert new/changed values, keep extra keys
                               replace: upsert new/changed values, delete stale keys/values
                               add-only: insert only missing keys/values
  --language-names <auto|none> auto (default): derive English names via Intl.DisplayNames
                               none: leave language_name null
  --prune-languages            In replace mode, also delete DB languages absent from folder
  --allow-empty-replace        In replace mode, allow deleting all keys when files are empty
  --actor-id <uuid>            Optional auth.users UUID recorded in translations.updated_by
  --chunk-size <n>             Upsert batch size (1-${MAX_CHUNK_SIZE}, default ${DEFAULT_CHUNK_SIZE})
  --env-file <path>            Env file to load Supabase credentials from (default: .env.local, .env)
  --dry-run                    Print what would change without writing to Supabase
  -h, --help                   Show this help message
`);
}

async function main() {
  const options = parseCliArgs(process.argv.slice(2));
  if (options.help || !options.dir) {
    printUsage();
    if (!options.help) process.exitCode = 1;
    return;
  }

  loadEnvDefaults(options.envFile);

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error(
      'Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY. Set them in the environment or pass --env-file.',
    );
  }

  const nameMap = loadProjectNameMap(options.mapFile, options.map);
  const projectSpecs = scanTranslationsDirectory(options.dir, {
    nameMap,
    only: options.only,
    languageNames: options.languageNames,
  });

  if (projectSpecs.length === 0) {
    console.log('No project folders containing .json files were found.');
    return;
  }

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  console.log(
    `${options.dryRun ? '[dry-run] ' : ''}Target Supabase: ${formatSupabaseTarget(supabaseUrl)} | Found ${projectSpecs.length} project(s) in ${resolve(options.dir)} (mode=${options.mode})`,
  );

  let totalTranslations = 0;
  for (const spec of projectSpecs) {
    const summary = await syncProjectToSupabase(supabase, spec, {
      mode: options.mode,
      chunkSize: options.chunkSize,
      actorId: options.actorId,
      pruneLanguages: options.pruneLanguages,
      allowEmptyReplace: options.allowEmptyReplace,
      dryRun: options.dryRun,
      log: (item) => console.log(formatSummaryLine(item, options.dryRun)),
    });
    totalTranslations += summary.translationsUpserted;
  }

  console.log(
    `${options.dryRun ? '[dry-run] ' : ''}Done: ${projectSpecs.length} project(s), ${totalTranslations.toLocaleString()} translation(s) ${options.dryRun ? 'planned' : 'upserted'}.`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`Bulk import failed: ${error?.message ?? error}`);
    process.exitCode = 1;
  });
}
