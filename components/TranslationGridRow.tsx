'use client';

import { memo, useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { Languages, WandSparkles } from 'lucide-react';
import type { TranslationRow } from '@/lib/supabase';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/Tooltip';

/** How long an unchanged editor stays open after losing focus. */
const UNCHANGED_CLOSE_DELAY_MS = 200;

interface CellEditorProps {
  initialValue: string;
  /** Resolves to false if the save failed and the editor should stay open. */
  onSave: (value: string) => Promise<boolean>;
  onClose: () => void;
}

function CellEditor({ initialValue, onSave, onClose }: CellEditorProps) {
  const [localValue, setLocalValue] = useState(initialValue);
  // Read-only while saving, so the text cannot drift from what is being saved.
  const [saving, setSaving] = useState(false);
  const closeTimer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(closeTimer.current), []);

  const save = async () => {
    if (saving) return;
    setSaving(true);
    if (!(await onSave(localValue))) setSaving(false);
  };

  const handleBlur = () => {
    if (localValue !== initialValue) {
      void save();
      return;
    }
    // Closing shrinks the row. Wait, so a click on a cell below lands before that cell moves.
    closeTimer.current = window.setTimeout(onClose, UNCHANGED_CLOSE_DELAY_MS);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (localValue === initialValue) onClose();
      else void save();
    } else if (e.key === 'Escape') {
      onClose();
    }
  };

  return (
    <textarea
      autoFocus
      readOnly={saving}
      aria-busy={saving}
      value={localValue}
      onChange={e => setLocalValue(e.target.value)}
      onFocus={() => window.clearTimeout(closeTimer.current)}
      onBlur={handleBlur}
      onKeyDown={handleKeyDown}
      className="w-full p-2 text-sm bg-surface text-foreground border-2 border-[hsl(var(--accent))] rounded-md focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-[hsl(var(--accent))] resize-none"
      rows={3}
    />
  );
}

interface TranslationGridRowProps {
  row: TranslationRow;
  /** Position on the page; the virtualizer reads it from the DOM when measuring. */
  index: number;
  languages: Array<{ code: string }>;
  isSelected: boolean;
  /** Language being edited in this row, if any. */
  editingLanguage: string | null;
  allowRowSelection: boolean;
  allowCellEditing: boolean;
  allowAiActions: boolean;
  editableLanguages: Set<string>;
  measureRef?: (element: HTMLTableRowElement | null) => void;
  onToggleSelection: (keyId: string) => void;
  onEditCell: (keyId: string, langCode: string) => void;
  onCloseEditor: (keyId: string, langCode: string) => void;
  onSaveCell: (row: TranslationRow, langCode: string, value: string) => Promise<boolean>;
  onOpenAi: (row: TranslationRow) => void;
  onOpenAllLanguages?: (keyId: string) => void;
}

const MISSING_BADGE = (
  <span className="inline-flex items-center rounded-full bg-[hsl(var(--accent)/0.1)] px-2 py-0.5 label-mono text-[0.625rem] text-[hsl(var(--accent))]">
    Missing
  </span>
);

/**
 * One grid row. Memoized so that typing in the search box, selecting a row or
 * editing a cell renders only the rows that change: every prop must keep its
 * identity between renders unless this row is affected.
 */
export const TranslationGridRow = memo(function TranslationGridRow({
  row,
  index,
  languages,
  isSelected,
  editingLanguage,
  allowRowSelection,
  allowCellEditing,
  allowAiActions,
  editableLanguages,
  measureRef,
  onToggleSelection,
  onEditCell,
  onCloseEditor,
  onSaveCell,
  onOpenAi,
  onOpenAllLanguages,
}: TranslationGridRowProps) {
  const keyId = row.key_id;

  return (
    <tr
      ref={measureRef}
      data-index={index}
      aria-rowindex={index + 2}
      data-selected={isSelected}
      className={`group transition-all duration-150 ease-out h-14 hover:bg-surface-hover/70 hover:shadow-sm ${
        isSelected ? 'bg-primary-soft border-l-4 border-l-[hsl(var(--accent))]' : ''
      }`}
    >
      {allowRowSelection && (
        <td className="py-3 px-3 sm:px-4 text-sm align-top text-foreground md:sticky md:left-0 md:z-10 bg-inherit">
          <input
            type="checkbox"
            checked={isSelected}
            onChange={() => onToggleSelection(keyId)}
            aria-label={`Select row ${row.key}`}
            className="w-4 h-4 text-primary border border-border rounded focus:ring-2 focus:ring-primary cursor-pointer bg-surface"
          />
        </td>
      )}
      <td
        className="py-3 px-3 sm:px-4 text-sm whitespace-normal align-top text-foreground md:sticky md:z-10 bg-inherit"
        style={allowRowSelection ? { left: '4rem' } : undefined}
      >
        <div className="group/ky flex items-center justify-between gap-2">
          <div className="min-w-0 font-[family-name:var(--font-mono)] text-foreground text-sm break-words">
            {row.key}
          </div>
          {(allowAiActions || onOpenAllLanguages) && (
            <div className="opacity-100 sm:opacity-0 sm:group-hover/ky:opacity-100 transition-opacity flex items-center gap-2">
              {allowAiActions && (
                <button
                  className="text-muted hover:text-[hsl(var(--accent))] transition-colors"
                  onClick={() => onOpenAi(row)}
                  aria-label="AI translate this row"
                  title="AI translate this row"
                >
                  <WandSparkles className="w-4 h-4" />
                </button>
              )}
              {onOpenAllLanguages && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      className="text-muted hover:text-foreground transition-colors"
                      onClick={() => onOpenAllLanguages(keyId)}
                      aria-label="Edit all languages for this key"
                    >
                      <Languages className="w-4 h-4" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>Edit all languages</TooltipContent>
                </Tooltip>
              )}
            </div>
          )}
        </div>
      </td>
      {languages.map(({ code }) => {
        const value = row.translations[code]?.value ?? null;
        const canEdit = allowCellEditing && editableLanguages.has(code);
        const readOnlyByPermission = allowCellEditing && !canEdit;
        const content = value ? <div className="text-foreground break-words">{value}</div> : MISSING_BADGE;

        return (
          <td key={code} className="py-3 px-3 sm:px-4 text-sm whitespace-normal align-top text-foreground">
            <div className="max-w-[400px]">
              {canEdit && editingLanguage === code ? (
                <CellEditor
                  initialValue={value ?? ''}
                  onSave={(next) => onSaveCell(row, code, next)}
                  onClose={() => onCloseEditor(keyId, code)}
                />
              ) : canEdit ? (
                <div
                  onClick={() => onEditCell(keyId, code)}
                  className={`relative p-2 text-sm cursor-pointer rounded-md transition-all duration-150 ease-out min-h-[44px] ${
                    value ? 'hover:bg-surface-hover' : 'hover:bg-[hsl(var(--accent)/0.06)]'
                  }`}
                >
                  {content}
                </div>
              ) : (
                <div
                  title={readOnlyByPermission ? 'Not in your assigned languages' : undefined}
                  className={`relative p-2 text-sm rounded-md min-h-[44px] ${value ? '' : 'bg-[hsl(var(--accent)/0.05)]'}`}
                >
                  {content}
                  {readOnlyByPermission && (
                    <span className="absolute bottom-2 right-2 text-[10px] uppercase tracking-wide text-muted">
                      View only
                    </span>
                  )}
                </div>
              )}
            </div>
          </td>
        );
      })}
    </tr>
  );
});
