'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { SidePanel } from '@/components/ui/SidePanel';
import { Spinner } from '@/components/ui/Spinner';
import { useToast } from '@/components/ui/Toast';
import { mapWithConcurrency } from '@/lib/batch';
import { createTranslation, getKeyTranslations, updateTranslation, type KeyTranslation } from '@/lib/translations';

const SAVE_CONCURRENCY = 4;

interface AllLanguagesPanelProps {
  projectId: string;
  keyId: string;
  keyName: string;
  /** Languages the user may view. */
  languages: Array<{ id: string; code: string; name: string | null }>;
  editableLanguages: Set<string>;
  onTranslationSaved: (keyId: string, langCode: string, saved: { translation_id: string; value: string }) => void;
  onClose: () => void;
}

/**
 * Edits one key in every language. Mount it when it opens: values are read from
 * the database, since the grid only holds the languages shown as columns.
 */
export default function AllLanguagesPanel({
  projectId,
  keyId,
  keyName,
  languages,
  editableLanguages,
  onTranslationSaved,
  onClose,
}: AllLanguagesPanelProps) {
  const { toast } = useToast();
  // Saved values by project language id; null until they are loaded.
  const [saved, setSaved] = useState<ReadonlyMap<string, KeyTranslation> | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // Text by project language id, only for languages the user typed in.
  const [drafts, setDrafts] = useState<ReadonlyMap<string, string>>(new Map());
  const [saving, setSaving] = useState(false);
  // Shown next to the buttons, because a toast would cover them.
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    getKeyTranslations(keyId).then(
      (translations) => {
        if (!cancelled) setSaved(new Map(translations.map((item) => [item.project_language_id, item])));
      },
      (error) => {
        console.error('Failed to load translations for key:', error);
        if (!cancelled) setLoadFailed(true);
      }
    );
    return () => { cancelled = true; };
  }, [keyId, attempt]);

  const savedValue = (languageId: string) => saved?.get(languageId)?.value ?? '';
  const changed = languages.filter((lang) => {
    const draft = drafts.get(lang.id);
    return editableLanguages.has(lang.code) && draft !== undefined && draft !== savedValue(lang.id);
  });

  async function handleSave() {
    setSaving(true);
    setNotice(null);
    const failures: string[] = [];
    await mapWithConcurrency(changed, SAVE_CONCURRENCY, async (lang) => {
      const value = drafts.get(lang.id) ?? '';
      const args = { projectId, keyId, projectLanguageId: lang.id, languageCode: lang.code.toLowerCase(), value };
      const existing = saved?.get(lang.id);
      try {
        const id = existing
          ? await updateTranslation({ ...args, translationId: existing.id })
          : await createTranslation(args);
        setSaved((current) => new Map(current).set(lang.id, { id, project_language_id: lang.id, value }));
        onTranslationSaved(keyId, lang.code, { translation_id: id, value });
      } catch (error) {
        console.error('Failed to save translation:', error);
        failures.push(`${lang.code.toUpperCase()}: ${error instanceof Error ? error.message : 'Unknown error.'}`);
      }
    });
    setSaving(false);

    if (failures.length > 0) {
      setNotice(`Save failed. ${failures.join(' ')}`);
      return;
    }
    toast({
      title: 'Saved',
      description: `Updated ${changed.length} language${changed.length === 1 ? '' : 's'}.`,
      variant: 'success',
    });
    onClose();
  }

  // Escape or a click outside must not throw away typed text; Cancel does that on purpose.
  function handleDismiss() {
    if (saving) return;
    if (changed.length > 0) {
      setNotice('You have unsaved changes. Save or cancel to close the panel.');
      return;
    }
    onClose();
  }

  const firstEditableId = languages.find((lang) => editableLanguages.has(lang.code))?.id;

  return (
    <SidePanel
      open
      onOpenChange={(open) => { if (!open) handleDismiss(); }}
      title={keyName}
      description="Edit values for all languages"
    >
      {loadFailed ? (
        <div className="space-y-3 text-sm text-muted">
          <p>Could not load the translations for this key.</p>
          <Button variant="outline" onClick={() => { setLoadFailed(false); setAttempt(attempt + 1); }}>Try again</Button>
        </div>
      ) : !saved ? (
        <div className="flex items-center gap-2 text-sm text-muted"><Spinner size={14} />Loading translations…</div>
      ) : (
        <div className="space-y-3">
          {languages.map((lang) => {
            const canEdit = editableLanguages.has(lang.code);
            const inputId = `all-languages-${lang.id}`;
            return (
              <div key={lang.id}>
                <label htmlFor={inputId} className="block text-xs font-medium text-muted-foreground mb-1">
                  {lang.code.toUpperCase()} {lang.name ? `(${lang.name})` : ''}
                  {!canEdit && <span className="ml-2 font-normal text-muted">View only</span>}
                </label>
                <textarea
                  id={inputId}
                  autoFocus={lang.id === firstEditableId}
                  value={drafts.get(lang.id) ?? savedValue(lang.id)}
                  onChange={(e) => {
                    const { value } = e.target;
                    setNotice(null);
                    setDrafts((current) => new Map(current).set(lang.id, value));
                  }}
                  readOnly={!canEdit || saving}
                  className={`w-full p-2 text-sm border border-border rounded-md focus:outline-none focus:ring-2 focus:ring-primary ${
                    canEdit ? 'bg-surface' : 'bg-surface-hover text-muted'
                  }`}
                  rows={3}
                />
              </div>
            );
          })}
        </div>
      )}
      {/* The offset cancels the panel's bottom padding, so nothing shows below the bar. */}
      <div className="sticky -bottom-4 -mx-4 -mb-4 mt-4 flex items-center justify-end gap-2 border-t border-border bg-surface-elevated px-4 py-3">
        <p role="alert" className="mr-auto min-w-0 break-words text-sm text-danger">{notice}</p>
        <Button variant="outline" onClick={onClose} disabled={saving}>Cancel</Button>
        <Button onClick={handleSave} disabled={saving || changed.length === 0}>{saving ? 'Saving…' : 'Save'}</Button>
      </div>
    </SidePanel>
  );
}
