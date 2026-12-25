import { NextResponse } from 'next/server';
import { chunkArray, mapWithConcurrency } from '@/lib/batch';
import { getSupabaseAdminClient } from '@/lib/serverSupabase';

type BulkTranslationEntry = {
  key: string;
  langCode: string;
  value: string | null;
};

type BulkSavePayload = {
  projectId: string;
  entries: BulkTranslationEntry[];
};

type MembershipRecord = {
  role?: string | null;
  edit_languages?: unknown;
};

/** Lookups put their values in the URL, which has a length limit. */
const LOOKUP_BATCH_SIZE = 100;
/** Writes send rows in the request body, so batches can be larger. */
const WRITE_BATCH_SIZE = 500;
const LOOKUP_CONCURRENCY = 5;

function isBulkSavePayload(payload: unknown): payload is BulkSavePayload {
  if (!payload || typeof payload !== 'object') {
    return false;
  }

  const candidate = payload as Partial<Record<keyof BulkSavePayload, unknown>>;

  if (typeof candidate.projectId !== 'string' || !Array.isArray(candidate.entries)) {
    return false;
  }

  return candidate.entries.every((entry) => {
    if (!entry || typeof entry !== 'object') {
      return false;
    }

    const item = entry as Partial<Record<keyof BulkTranslationEntry, unknown>>;
    return (
      typeof item.key === 'string' &&
      typeof item.langCode === 'string' &&
      (typeof item.value === 'string' || item.value === null)
    );
  });
}

function unauthorized(message: string, status = 401) {
  return NextResponse.json({ error: message }, { status });
}

export async function POST(req: Request) {
  const authHeader = req.headers.get('authorization') ?? '';

  if (!authHeader.startsWith('Bearer ')) {
    return unauthorized('Missing bearer token.');
  }

  const accessToken = authHeader.slice(7).trim();
  if (!accessToken) {
    return unauthorized('Missing bearer token.');
  }

  const supabaseAdmin = getSupabaseAdminClient();
  const { data: authUser, error: authError } = await supabaseAdmin.auth.getUser(accessToken);

  if (authError || !authUser?.user) {
    return unauthorized('Invalid or expired session.');
  }

  let payload: unknown = null;
  try {
    payload = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON payload.' }, { status: 400 });
  }

  if (!isBulkSavePayload(payload)) {
    return NextResponse.json({ error: 'projectId and valid entries are required.' }, { status: 400 });
  }

  const projectId = payload.projectId.trim();
  if (!projectId) {
    return NextResponse.json({ error: 'projectId must be non-empty.' }, { status: 400 });
  }

  const entries = payload.entries
    .filter((entry) => entry.key && entry.langCode)
    .map((entry) => ({
      key: entry.key,
      langCode: entry.langCode.trim().toLowerCase(),
      value: entry.value,
    }))
    .filter((entry) => entry.langCode);

  if (entries.length === 0) {
    return NextResponse.json({ count: 0 });
  }

  const [{ data: adminMatch, error: adminError }, { data: membershipData, error: membershipError }] = await Promise.all([
    supabaseAdmin
      .from('platform_admins')
      .select('user_id')
      .eq('user_id', authUser.user.id)
      .maybeSingle(),
    supabaseAdmin
      .from('project_members')
      .select('role, edit_languages')
      .eq('project_id', projectId)
      .eq('user_id', authUser.user.id)
      .maybeSingle(),
  ]);

  if (adminError) {
    return NextResponse.json({ error: 'Failed to verify admin access.' }, { status: 500 });
  }

  const isPlatformAdmin = Boolean(adminMatch);
  const membership = membershipData as MembershipRecord | null;

  if (!isPlatformAdmin) {
    if (membershipError) {
      return NextResponse.json({ error: 'Failed to verify project membership.' }, { status: 500 });
    }

    if (!membership) {
      return unauthorized('Insufficient permissions.', 403);
    }
  }

  const isOwner = isPlatformAdmin || membership?.role === 'owner';
  const editLanguages = Array.isArray(membership?.edit_languages)
    ? membership.edit_languages
        .map((code: unknown) => (typeof code === 'string' ? code.toLowerCase() : ''))
        .filter(Boolean)
    : [];

  const uniqueLanguageCodes = Array.from(new Set(entries.map((entry) => entry.langCode)));
  const languageIdByCode: Record<string, string> = {};

  for (const languageCodes of chunkArray(uniqueLanguageCodes, LOOKUP_BATCH_SIZE)) {
    const { data, error } = await supabaseAdmin
      .from('project_languages')
      .select('id, language_code')
      .eq('project_id', projectId)
      .eq('is_active', true)
      .in('language_code', languageCodes);

    if (error) {
      return NextResponse.json({ error: 'Failed to verify target languages.' }, { status: 500 });
    }

    const rows = (data ?? []) as Array<{ id: string; language_code: string }>;
    rows.forEach((row) => {
      languageIdByCode[row.language_code.toLowerCase()] = row.id;
    });
  }

  const resolvedLanguageCodes = Object.keys(languageIdByCode);
  if (!isOwner && resolvedLanguageCodes.some((code) => !editLanguages.includes(code))) {
    return unauthorized('Insufficient permissions.', 403);
  }

  const uniqueKeys = Array.from(new Set(entries.map((entry) => entry.key)));
  const keyIdByKey = new Map<string, string>();
  const addKeyIds = (records: Array<{ id: string; key: string }>) => {
    records.forEach((record) => keyIdByKey.set(record.key, record.id));
  };

  try {
    await mapWithConcurrency(chunkArray(uniqueKeys, LOOKUP_BATCH_SIZE), LOOKUP_CONCURRENCY, async (keys) => {
      const { data, error } = await supabaseAdmin
        .from('translation_keys')
        .select('id, key')
        .eq('project_id', projectId)
        .in('key', keys);

      if (error) throw error;
      addKeyIds(data ?? []);
    });
  } catch {
    return NextResponse.json({ error: 'Failed to verify translation keys.' }, { status: 500 });
  }

  const missingKeys = uniqueKeys.filter((key) => !keyIdByKey.has(key));
  if (missingKeys.length > 0 && !isOwner) {
    return unauthorized('Only project owners can create translation keys.', 403);
  }

  for (const keys of chunkArray(missingKeys, WRITE_BATCH_SIZE)) {
    // Also returns keys that someone else created since the lookup.
    const { data, error } = await supabaseAdmin
      .from('translation_keys')
      .upsert(
        keys.map((key) => ({ project_id: projectId, key })),
        { onConflict: 'project_id,key' }
      )
      .select('id, key');

    addKeyIds(data ?? []);
    if (error || keys.some((key) => !keyIdByKey.has(key))) {
      return NextResponse.json({ error: 'Failed to create translation keys.' }, { status: 500 });
    }
  }

  const timestamp = new Date().toISOString();
  const savable = entries.filter((entry) => keyIdByKey.has(entry.key) && languageIdByCode[entry.langCode]);
  // One statement cannot write the same row twice, so the last entry for a cell wins.
  const rowByCell = new Map(
    savable.map((entry) => {
      const keyId = keyIdByKey.get(entry.key)!;
      const languageId = languageIdByCode[entry.langCode];
      return [
        `${keyId}:${languageId}`,
        {
          key_id: keyId,
          project_language_id: languageId,
          value: entry.value,
          updated_by: authUser.user.id,
          updated_at: timestamp,
        },
      ] as const;
    })
  );

  for (const chunk of chunkArray(Array.from(rowByCell.values()), WRITE_BATCH_SIZE)) {
    const { error } = await supabaseAdmin
      .from('translations')
      .upsert(chunk, { onConflict: 'key_id,project_language_id' });

    if (error) {
      return NextResponse.json({ error: error.message ?? 'Failed to save translations.' }, { status: 500 });
    }
  }

  return NextResponse.json({ count: savable.length });
}
