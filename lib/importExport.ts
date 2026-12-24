import type { TranslationRow } from './supabase';

export type ImportMode = 'add-only' | 'merge' | 'overwrite';
export type ExportFormat = 'nested' | 'flat';

export class NestedKeyCollisionError extends Error {
  constructor(public readonly parentKey: string, public readonly childKey: string) {
    super(`Nested JSON cannot contain both "${parentKey}" and "${childKey}". Choose Flat JSON to preserve every key.`);
    this.name = 'NestedKeyCollisionError';
  }
}

export function flattenJson(input: unknown, prefix = ''): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (typeof input !== 'object' || input === null) return result;
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    const newKey = prefix ? `${prefix}.${key}` : key;
    if (
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value)
    ) {
      Object.assign(result, flattenJson(value, newKey));
    } else {
      result[newKey] = value as unknown;
    }
  }
  return result;
}

export function setNested(target: Record<string, unknown>, dottedKey: string, value: unknown): void {
  const parts = dottedKey.split('.');
  let cursor: Record<string, unknown> = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    const exists = Object.prototype.hasOwnProperty.call(cursor, part);
    const current = exists ? cursor[part] : undefined;
    if (exists && (typeof current !== 'object' || current === null || Array.isArray(current))) {
      throw new NestedKeyCollisionError(parts.slice(0, i + 1).join('.'), dottedKey);
    }
    if (!exists) {
      const next: Record<string, unknown> = Object.create(null);
      Object.defineProperty(cursor, part, { value: next, enumerable: true, writable: true, configurable: true });
      cursor = next;
    } else {
      cursor = current as Record<string, unknown>;
    }
  }
  const leaf = parts[parts.length - 1];
  const current = Object.prototype.hasOwnProperty.call(cursor, leaf) ? cursor[leaf] : undefined;
  if (typeof current === 'object' && current !== null && !Array.isArray(current)) {
    // Find a descendant to make the collision actionable in either insertion order.
    let childKey = dottedKey;
    let child: unknown = current;
    while (typeof child === 'object' && child !== null && !Array.isArray(child)) {
      const entry = Object.entries(child)[0];
      if (!entry) break;
      childKey += `.${entry[0]}`;
      child = entry[1];
    }
    throw new NestedKeyCollisionError(dottedKey, childKey);
  }
  Object.defineProperty(cursor, leaf, { value, enumerable: true, writable: true, configurable: true });
}

/** Shared serializer for individual files and every language inside a ZIP. */
export function serializeLanguageJson(
  rows: ReadonlyArray<Pick<TranslationRow, 'key' | 'translations'>>,
  languageCode: string,
  format: ExportFormat,
  fallbackLanguage: string | null = null
): string {
  const catalog: Record<string, unknown> = Object.create(null);
  for (const row of rows) {
    const targetValue = row.translations[languageCode]?.value ?? null;
    const fallbackValue = fallbackLanguage ? row.translations[fallbackLanguage]?.value ?? null : null;
    const value = targetValue ?? fallbackValue;
    if (value === null) continue;
    if (format === 'flat') catalog[row.key] = value;
    else setNested(catalog, row.key, value);
  }
  // Retain the existing ASCII-only encoding, including surrogate pairs for emoji.
  return JSON.stringify(catalog, null, 2).replace(/[\u0080-\uFFFF]/g, (ch) => {
    return `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;
  });
}

export async function createLanguagesZip(
  rows: ReadonlyArray<Pick<TranslationRow, 'key' | 'translations'>>,
  languageCodes: string[],
  format: ExportFormat,
  fallbackLanguage: string | null = null
): Promise<Blob> {
  const JSZip = (await import('jszip')).default;
  const zip = new JSZip();
  for (const code of languageCodes) {
    zip.file(`${code}.json`, serializeLanguageJson(rows, code, format, fallbackLanguage));
  }
  // A collision in any language rejects before an archive can be downloaded.
  return zip.generateAsync({ type: 'blob' });
}

export function normalizeLeafValue(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return JSON.stringify(value);
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

// Decode \uXXXX escape sequences to real characters (idempotent on already-decoded strings)
export function decodeUnicodeEscapes(input: string): string {
  // Quick return if nothing to decode
  if (!/\\u[0-9a-fA-F]{4}/.test(input)) return input;
  return input.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) => {
    try {
      return String.fromCharCode(parseInt(hex, 16));
    } catch {
      return _ as unknown as string;
    }
  });
}

export function chunkArray<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export type SingleLanguageImport = Record<string, unknown>;

export interface ImportPlan {
  /** Entries to write, in file order. */
  entries: Array<{ key: string; value: string | null }>;
  addCount: number;
  updateCount: number;
  unchangedCount: number;
}

/**
 * Decide what an import writes. `current` must come from the database, not from
 * the loaded grid: a language that is not loaded, or a value someone else just
 * added, would look missing and be overwritten. Keys absent from `current` are new.
 */
export function planImport(
  payload: Record<string, string | null>,
  current: ReadonlyMap<string, string | null>,
  mode: ImportMode
): ImportPlan {
  const plan: ImportPlan = { entries: [], addCount: 0, updateCount: 0, unchangedCount: 0 };
  for (const [key, value] of Object.entries(payload)) {
    const existing = current.get(key);
    const differs = existing !== value;
    if (mode === 'overwrite' || (mode === 'merge' ? differs : existing == null)) {
      plan.entries.push({ key, value });
    }
    if (existing == null) plan.addCount += 1;
    else if (differs && mode !== 'add-only') plan.updateCount += 1;
    else plan.unchangedCount += 1;
  }
  return plan;
}

function isImportArrayRecord(value: unknown): value is { key: string; lang?: unknown; value?: unknown } {
  return typeof value === 'object' && value !== null && typeof (value as { key?: unknown }).key === 'string';
}

/** Read one language from an import file: nested or flat `{key: value}`, or `[{key, lang, value}]`. */
export function parseImportFile(json: unknown, langCode: string): Record<string, string | null> {
  let source: Record<string, unknown> = {};
  if (Array.isArray(json)) {
    for (const record of json) {
      if (!isImportArrayRecord(record)) continue;
      if (record.lang != null && String(record.lang).toLowerCase() !== langCode.toLowerCase()) continue;
      source[record.key] = record.value;
    }
  } else if (json && typeof json === 'object') {
    source = json as Record<string, unknown>;
  }

  const values = toKeyToValueMap(source);
  delete values['']; // the save route ignores entries without a key
  for (const [key, value] of Object.entries(values)) {
    if (value !== null) values[key] = decodeUnicodeEscapes(value);
  }
  return values;
}

export function toKeyToValueMap(input: Record<string, unknown>): Record<string, string | null> {
  const flat = flattenJson(input);
  const out: Record<string, string | null> = {};
  for (const [k, v] of Object.entries(flat)) out[k] = normalizeLeafValue(v);
  return out;
}

