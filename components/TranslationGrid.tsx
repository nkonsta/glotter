'use client';

import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import type { KeyboardEvent } from 'react';
import {
  useReactTable,
  getCoreRowModel,
  flexRender,
  createColumnHelper,
  Cell,
  ColumnDef,
} from '@tanstack/react-table';
import { supabase, type TranslationRow } from '@/lib/supabase';
import { updateTranslation, createTranslation, deleteTranslationKeys } from '@/lib/translations';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/Dialog';
import { Button } from '@/components/ui/Button';
import { Tooltip, TooltipContent, TooltipTrigger, TooltipProvider } from '@/components/ui/Tooltip';
import { Languages, WandSparkles } from 'lucide-react';
import { useToast } from '@/components/ui/Toast';
import { chunkAiTargetLanguages } from '@/lib/ai/limits';
import { AiTranslateApiError, requestAiTranslations } from '@/lib/ai/client';
import type { AiTranslateResponseBody } from '@/lib/ai/types';

interface TranslationGridProps {
  data: TranslationRow[];
  /** Identifies the current project, search and filter; page and selection reset when it changes. */
  viewKey: string;
  languages: Array<{ code: string; name: string | null }>;
  projectId: string;
  onOpenAllLanguages?: (keyId: string) => void;
  onTranslationSaved: (keyId: string, langCode: string, saved: { translation_id: string; value: string }) => void;
  onDeletedKeys?: (keyIds: string[]) => void;
  allowCellEditing: boolean;
  editableLanguages: Set<string>;
  allowRowSelection: boolean;
  allowAiActions: boolean;
}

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

// Called directly instead of through flexRender, which mounts the renderer as a component:
// rebuilt columns would then remount every cell and discard text being typed.
function renderCell(cell: Cell<TranslationRow, unknown>) {
  const { cell: render } = cell.column.columnDef;
  return typeof render === 'function' ? render(cell.getContext()) : render;
}

export default function TranslationGrid({ data, viewKey, languages, projectId, onOpenAllLanguages, onTranslationSaved, onDeletedKeys, allowCellEditing, editableLanguages, allowRowSelection, allowAiActions }: TranslationGridProps) {
  const { toast } = useToast();
  const [editingCell, setEditingCell] = useState<{ keyId: string; col: string } | null>(null);
  const [requestedPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [selectedKeyIds, setSelectedKeyIds] = useState<Set<string>>(new Set());
  const [showPageSizeMenu, setShowPageSizeMenu] = useState(false);
  // Keyboard nav removed; keep simple click-to-edit
  // Shift-click range selection removed
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  // Per-row AI dialog state
  const [aiDialog, setAiDialog] = useState<{ open: boolean; keyId: string | null }>(() => ({ open: false, keyId: null }));
  const [aiSourceLang, setAiSourceLang] = useState<string>('en');
  const [aiTargets, setAiTargets] = useState<Set<string>>(new Set());
  const [aiBusy, setAiBusy] = useState(false);
  const [aiPreview, setAiPreview] = useState<Record<string, string> | null>(null); // lang -> suggestion

  const [currentViewKey, setCurrentViewKey] = useState(viewKey);
  if (viewKey !== currentViewKey) {
    setCurrentViewKey(viewKey);
    setCurrentPage(1);
    setSelectedKeyIds(new Set());
  }

  useEffect(() => {
    if (!allowRowSelection) {
      setSelectedKeyIds(new Set());
      setDeleteDialogOpen(false);
    }
  }, [allowRowSelection]);

  useEffect(() => {
    if (!allowCellEditing) {
      setEditingCell(null);
      setAiDialog({ open: false, keyId: null });
      setAiPreview(null);
      return;
    }
    if (editingCell && !editableLanguages.has(editingCell.col)) {
      setEditingCell(null);
    }
  }, [allowCellEditing, editableLanguages, editingCell]);

  const totalPages = Math.max(1, Math.ceil(data.length / pageSize));
  const currentPage = Math.min(requestedPage, totalPages);
  const startIndex = (currentPage - 1) * pageSize;
  const endIndex = startIndex + pageSize;
  const paginatedData = useMemo(() => data.slice(startIndex, endIndex), [data, startIndex, endIndex]);
  // Only rows still listed count as selected, so bulk actions never touch rows the user cannot see.
  const selectedRows = useMemo(
    () => (selectedKeyIds.size === 0 ? [] : data.filter(row => selectedKeyIds.has(row.key_id))),
    [data, selectedKeyIds]
  );
  const allPageRowsSelected = paginatedData.length > 0 && paginatedData.every(row => selectedKeyIds.has(row.key_id));
  const aiRow = aiDialog.keyId ? data.find(row => row.key_id === aiDialog.keyId) : undefined;

  const toggleRowSelection = useCallback((keyId: string) => {
    if (!allowRowSelection) return;
    setSelectedKeyIds(prev => {
      const next = new Set(prev);
      if (!next.delete(keyId)) next.add(keyId);
      return next;
    });
  }, [allowRowSelection]);

  const toggleAllRows = useCallback(() => {
    if (!allowRowSelection) return;
    setSelectedKeyIds(allPageRowsSelected ? new Set() : new Set(paginatedData.map(row => row.key_id)));
  }, [allowRowSelection, allPageRowsSelected, paginatedData]);

  const handleCellClick = useCallback((keyId: string, langCode: string) => {
    if (!allowCellEditing || !editableLanguages.has(langCode)) return;
    setEditingCell({ keyId, col: langCode });
  }, [allowCellEditing, editableLanguages]);

  // Leaves the cell alone if the user has already moved on to another one.
  const closeEditor = useCallback((keyId: string, langCode: string) => {
    setEditingCell(current => (current?.keyId === keyId && current.col === langCode ? null : current));
  }, []);

  const handleSave = useCallback(async (row: TranslationRow, langCode: string, newValue: string): Promise<boolean> => {
    if (!allowCellEditing || !editableLanguages.has(langCode)) return false;
    const translation = row.translations[langCode];
    const args = {
      projectId,
      keyId: row.key_id,
      projectLanguageId: translation.language_id,
      languageCode: langCode.toLowerCase(),
      value: newValue,
    };

    try {
      const translationId = translation.translation_id
        ? await updateTranslation({ ...args, translationId: translation.translation_id })
        : await createTranslation(args);

      onTranslationSaved(row.key_id, langCode, { translation_id: translationId, value: newValue });
      closeEditor(row.key_id, langCode);
      return true;
    } catch (error) {
      const description = error instanceof Error
        ? error.message
        : typeof error === 'string'
          ? error
          : JSON.stringify(error);
      console.error('Failed to save translation:', error);
      toast({
        title: 'Save failed',
        description: description && description !== '{}' ? description : 'Failed to save translation. Please try again.',
        variant: 'error',
      });
      return false;
    }
  }, [allowCellEditing, closeEditor, editableLanguages, onTranslationSaved, projectId, toast]);

  const columnHelper = createColumnHelper<TranslationRow>();

  const canUseAiRow = allowAiActions;

  const columns = useMemo<ColumnDef<TranslationRow, unknown>[]>(() => {
    const colDefs: ColumnDef<TranslationRow, unknown>[] = [];

    if (allowRowSelection) {
      const selectColumn = columnHelper.display({
        id: 'select',
        header: () => (
          <input
            type="checkbox"
            checked={allPageRowsSelected}
              onChange={toggleAllRows}
              aria-label="Select all rows"
              className="w-4 h-4 text-primary border border-border rounded focus:ring-2 focus:ring-primary cursor-pointer bg-surface"
            />
          ),
          cell: info => {
            const { key, key_id: keyId } = info.row.original;
            return (
              <input
                type="checkbox"
                checked={selectedKeyIds.has(keyId)}
                onChange={() => toggleRowSelection(keyId)}
                aria-label={`Select row ${key}`}
                className="w-4 h-4 text-primary border border-border rounded focus:ring-2 focus:ring-primary cursor-pointer bg-surface"
              />
            );
          },
        });
      colDefs.push(selectColumn as ColumnDef<TranslationRow, unknown>);
    }

    const keyColumn = columnHelper.accessor(row => row.key, {
      id: 'key',
      header: 'Key',
      cell: info => {
        const keyValue = info.getValue() as string;
        return (
          <div className="group/ky flex items-center justify-between gap-2 min-w-[140px] sm:min-w-[180px] max-w-[220px] sm:max-w-[240px]">
            <div className="font-medium text-foreground tracking-tight text-sm break-words">
              {keyValue}
            </div>
            {onOpenAllLanguages && (
              <div className="opacity-100 sm:opacity-0 sm:group-hover/ky:opacity-100 transition-opacity flex items-center gap-2">
                {onOpenAllLanguages && (
                  <TooltipProvider>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          onClick={() => onOpenAllLanguages(info.row.original.key_id)}
                          className="text-muted hover:text-foreground transition-colors"
                          aria-label="Edit all languages for this key"
                        >
                          <Languages className="h-4 w-4" />
                        </button>
                      </TooltipTrigger>
                      <TooltipContent>Edit all languages</TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                )}
              </div>
            )}
          </div>
        );
      },
    });
    colDefs.push(keyColumn as ColumnDef<TranslationRow, unknown>);

    languages.forEach(lang => {
      const langColumn = columnHelper.accessor(
        (row) => row.translations[lang.code]?.value ?? null,
        {
          id: lang.code,
          header: () => (
            <div className="text-center">
              <div className="label-mono font-medium text-muted-foreground text-xs">{lang.code}</div>
              {lang.name && <div className="text-xs font-normal text-muted mt-0.5">{lang.name}</div>}
            </div>
          ),
          cell: info => {
            const row = info.row.original;
            const langCode = lang.code;
            const isEditing = editingCell?.keyId === row.key_id && editingCell?.col === langCode;
            const value = info.getValue() as string | null;
            const canEditThisColumn = allowCellEditing && editableLanguages.has(langCode);
            const readOnlyByPermission = allowCellEditing && !editableLanguages.has(langCode);

            if (!canEditThisColumn) {
              const isMissing = !value;
              return (
                <div className="min-w-[180px] sm:min-w-[240px] max-w-[260px] sm:max-w-[400px]">
                  <div
                    title={readOnlyByPermission ? 'Not in your assigned languages' : undefined}
                    className={`relative p-2 text-sm rounded-md min-h-[44px] ${
                      isMissing ? 'bg-[hsl(var(--accent)/0.05)]' : ''
                    }`}
                  >
                    {isMissing ? (
                      <span className="inline-flex items-center rounded-full bg-[hsl(var(--accent)/0.1)] px-2 py-0.5 label-mono text-[0.625rem] text-[hsl(var(--accent))]">
                        Missing
                      </span>
                    ) : (
                      <div className="text-foreground flex-1">{value}</div>
                    )}
                    {readOnlyByPermission && (
                      <span className="absolute bottom-2 right-2 text-[10px] uppercase tracking-wide text-muted">
                        View only
                      </span>
                    )}
                  </div>
                </div>
              );
            }

            return (
              <div className="min-w-[180px] sm:min-w-[240px] max-w-[260px] sm:max-w-[400px]">
                {isEditing ? (
                  <CellEditor
                    key={`${row.key_id}-${langCode}`}
                    initialValue={value || ''}
                    onSave={(v) => handleSave(row, langCode, v)}
                    onClose={() => closeEditor(row.key_id, langCode)}
                  />
                ) : (
                  <div
                    onClick={() => {
                      if (canEditThisColumn) {
                        handleCellClick(row.key_id, langCode);
                      }
                    }}
                    className={`relative p-2 text-sm cursor-pointer rounded-md transition-all duration-150 ease-out min-h-[44px] ${
                      !value
                        ? 'hover:bg-[hsl(var(--accent)/0.06)]'
                        : 'hover:bg-surface-hover'
                    }`}
                  >
                    {!value ? (
                      <span className="inline-flex items-center rounded-full bg-[hsl(var(--accent)/0.1)] px-2 py-0.5 label-mono text-[0.625rem] text-[hsl(var(--accent))]">
                        Missing
                      </span>
                    ) : (
                      <div className="text-foreground flex-1">{value}</div>
                    )}
                  </div>
                )}
              </div>
            );
          },
        }
      );
      colDefs.push(langColumn as ColumnDef<TranslationRow, unknown>);
    });

    return colDefs;
  }, [
    allowCellEditing,
    allowRowSelection,
    columnHelper,
    editingCell?.col,
    editingCell?.keyId,
    handleCellClick,
    closeEditor,
    handleSave,
    editableLanguages,
    languages,
    onOpenAllLanguages,
    allPageRowsSelected,
    selectedKeyIds,
    toggleAllRows,
    toggleRowSelection,
  ]);

  const table = useReactTable({
    data: paginatedData,
    columns,
    getRowId: row => row.key_id,
    getCoreRowModel: getCoreRowModel(),
  });

  const goToPage = (page: number) => {
    setCurrentPage(Math.max(1, Math.min(page, totalPages)));
  };

  const handleBulkDelete = () => {
    if (!allowRowSelection) return;
    setDeleteDialogOpen(true);
  };

  async function confirmBulkDelete() {
    if (!allowRowSelection) return;
    const keyIds = selectedRows.map(row => row.key_id);
    try {
      setSubmitting(true);
      await deleteTranslationKeys(keyIds);
      setSelectedKeyIds(new Set());
      onDeletedKeys?.(keyIds);
      setDeleteDialogOpen(false);
    } catch (e) {
      console.error(e);
      setDeleteDialogOpen(false);
      toast({ title: 'Delete failed', description: 'Failed to delete selected keys', variant: 'error' });
    } finally {
      setSubmitting(false);
    }
  }

  const handleBulkExport = () => {
    if (!allowRowSelection) return;
    // Create export object with all translations for selected keys
    const exportData = selectedRows.reduce((acc, row) => {
      acc[row.key] = languages.reduce((langAcc, { code }) => {
        langAcc[code] = row.translations[code]?.value || '';
        return langAcc;
      }, {} as Record<string, string>);
      return acc;
    }, {} as Record<string, Record<string, string>>);

    // Download as JSON
    const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `translations-export-${Date.now()}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-4">
      {/* Bulk Actions Toolbar */}
      {allowRowSelection && selectedRows.length > 0 && (
        <div className="bg-primary-soft border border-[hsl(var(--accent)/0.4)] rounded-lg px-4 sm:px-6 py-3 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <span className="text-sm font-medium text-foreground">
              {selectedRows.length} row{selectedRows.length > 1 ? 's' : ''} selected
            </span>
            <button
              onClick={() => setSelectedKeyIds(new Set())}
              className="text-sm text-muted hover:text-foreground transition-colors"
            >
              Clear selection
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={handleBulkExport}
              className="px-3 py-1.5 bg-surface border border-border rounded-md text-sm font-medium text-foreground hover:bg-surface-hover transition-colors duration-150 flex items-center gap-2"
            >
              <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
              </svg>
              Export
            </button>
            <button
              onClick={handleBulkDelete}
              className="px-3 py-1.5 bg-danger border border-danger rounded-md text-sm font-medium text-primary-foreground hover:bg-danger/90 transition-colors duration-150 flex items-center gap-2"
            >
              <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
              </svg>
              Delete
            </button>
          </div>
        </div>
      )}

      <div className="w-full overflow-hidden rounded-xl bg-surface-elevated shadow-card border border-border">
        <div className="overflow-x-auto">
        <table className="w-full border-collapse">
          <thead className="sticky top-0 z-20 bg-surface-elevated shadow-[0_1px_2px_rgba(0,0,0,0.03)]">
            {table.getHeaderGroups().map(headerGroup => (
              <tr key={headerGroup.id} className="border-b border-border">
                {headerGroup.headers.map((header) => {
                  const columnId = header.column.id;
                  const isCheckbox = columnId === 'select';
                  const isKeyColumn = columnId === 'key';
                  const leftValue = isKeyColumn && allowRowSelection ? '4rem' : undefined;
                  return (
                    <th
                      key={header.id}
                      className={`py-3 text-left text-xs font-medium text-muted label-mono whitespace-normal ${
                        isCheckbox
                          ? 'bg-surface-elevated md:sticky md:left-0 md:z-10 md:bg-surface-elevated px-3 sm:px-4 w-16'
                          : isKeyColumn
                            ? 'bg-surface-elevated md:sticky md:z-10 md:bg-surface-elevated px-3 sm:px-4'
                            : 'px-3 sm:px-4 bg-surface-elevated'
                      }`}
                      style={leftValue ? { left: leftValue } : undefined}
                    >
                      {flexRender(header.column.columnDef.header, header.getContext())}
                    </th>
                  );
                })}
              </tr>
            ))}
          </thead>
          <tbody className="bg-surface-elevated divide-y divide-border">
            {table.getRowModel().rows.map((row) => {
              const isSelected = allowRowSelection && selectedKeyIds.has(row.id);
              return (
                <tr
                  key={row.id}
                  data-selected={isSelected}
                  className={`group transition-all duration-150 ease-out h-14 hover:bg-surface-hover/70 hover:shadow-sm ${
                    isSelected ? 'bg-primary-soft border-l-4 border-l-[hsl(var(--accent))]' : ''
                  }`}
                >
                  {row.getVisibleCells().map((cell) => {
                    const columnId = cell.column.id;
                    const isCheckbox = columnId === 'select';
                    const isKeyColumn = columnId === 'key';
                    const leftValue = isKeyColumn && allowRowSelection ? '4rem' : undefined;
                    return (
                      <td
                        key={cell.id}
                        className={`py-3 px-3 sm:px-4 text-sm whitespace-normal align-top text-foreground ${
                          isCheckbox
                            ? 'md:sticky md:left-0 md:z-10 bg-inherit w-16'
                            : isKeyColumn
                              ? 'md:sticky md:z-10 bg-inherit'
                              : ''
                        }`}
                        style={leftValue ? { left: leftValue } : undefined}
                      >
                        {isKeyColumn ? (
                          <div className="group/ky flex items-center justify-between gap-2 min-w-[140px] sm:min-w-[180px] max-w-[220px] sm:max-w-[240px]">
                            <div className="font-[family-name:var(--font-mono)] text-foreground text-sm break-words">
                              {row.getValue('key') as string}
                            </div>
                            {(canUseAiRow || onOpenAllLanguages) && (
                              <div className="opacity-100 sm:opacity-0 sm:group-hover/ky:opacity-100 transition-opacity flex items-center gap-2">
                                {canUseAiRow && (
                                  <button
                                    className="text-muted hover:text-[hsl(var(--accent))] transition-colors"
                                    onClick={() => {
                                      const langs = languages;
                                      const defaultSrc = langs.find(l => l.code.toLowerCase() === 'en')?.code || (langs[0]?.code || 'en');
                                      setAiSourceLang(defaultSrc);
                                      const targets = new Set<string>();
                                      langs.forEach(l => {
                                        if (l.code === defaultSrc || !editableLanguages.has(l.code)) return;
                                        const hasVal = row.original.translations[l.code]?.value;
                                        if (!hasVal) targets.add(l.code);
                                      });
                                      setAiTargets(targets);
                                      setAiPreview(null);
                                      setAiDialog({ open: true, keyId: row.id });
                                    }}
                                    aria-label="AI translate this row"
                                    title="AI translate this row"
                                  >
                                    <WandSparkles className="w-4 h-4" />
                                  </button>
                                )}
                                {onOpenAllLanguages && (
                                  <TooltipProvider>
                                    <Tooltip>
                                      <TooltipTrigger asChild>
                                        <button
                                          className="text-muted hover:text-foreground transition-colors"
                                          onClick={() => onOpenAllLanguages(row.id)}
                                          aria-label="Edit all languages for this key"
                                        >
                                          <Languages className="w-4 h-4" />
                                        </button>
                                      </TooltipTrigger>
                                      <TooltipContent>Edit all languages</TooltipContent>
                                    </Tooltip>
                                  </TooltipProvider>
                                )}
                              </div>
                            )}
                          </div>
                        ) : (
                          renderCell(cell)
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {data.length === 0 && (
        <div className="text-center py-16 text-muted">
          <div className="font-display text-xl mb-2">No translation keys found</div>
          <div className="text-sm">Add your first key to get started.</div>
        </div>
      )}

      {data.length > 0 && (
        <div className="border-t border-border px-4 sm:px-6 py-4 bg-surface">
          <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
            <div className="text-sm text-muted text-center md:text-left">
              <span className="font-medium text-foreground">{startIndex + 1}</span>
              <span className="mx-1 text-muted">-</span>
              <span className="font-medium text-foreground">{Math.min(endIndex, data.length)}</span>
              <span className="mx-1 text-muted">of</span>
              <span className="font-medium text-foreground">{data.length}</span>
            </div>

            <div className="flex flex-col sm:flex-row items-stretch gap-3 w-full md:w-auto">
              <div className="relative w-full sm:w-auto">
                <button
                  onClick={() => setShowPageSizeMenu(!showPageSizeMenu)}
                  className="flex w-full items-center justify-center gap-1.5 px-3 py-1.5 border border-border rounded-lg text-sm bg-surface hover:border-border-strong focus:outline-none focus:ring-2 focus:ring-[hsl(var(--accent)/0.4)] transition-all text-foreground font-medium min-w-[70px]"
                >
                  <span>{pageSize}</span>
                  <svg className="h-3 w-3 text-muted" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                  </svg>
                </button>

                {showPageSizeMenu && (
                  <>
                    <div
                      className="fixed inset-0 z-30"
                      onClick={() => setShowPageSizeMenu(false)}
                    />
                    <div className="absolute bottom-full mb-1 right-0 w-24 bg-surface-elevated rounded-lg shadow-card border border-border py-1 z-40">
                      {[25, 50, 100, 200, 500].map((size) => (
                        <button
                          key={size}
                          onClick={() => {
                            setPageSize(size);
                            setCurrentPage(1);
                            setShowPageSizeMenu(false);
                          }}
                          className={`w-full text-center px-3 py-2 text-sm transition-colors ${
                            size === pageSize
                              ? 'bg-primary-soft text-primary font-medium'
                              : 'text-muted hover:bg-surface-hover'
                          }`}
                        >
                          {size}
                        </button>
                      ))}
                    </div>
                  </>
                )}
              </div>

              <div className="flex items-center justify-center gap-1 sm:justify-end">
                <button
                  onClick={() => goToPage(1)}
                  disabled={currentPage === 1}
                  aria-label="First page"
                  className="w-8 h-8 flex items-center justify-center border border-border rounded-lg text-sm font-medium disabled:opacity-40 disabled:cursor-not-allowed hover:bg-surface-hover hover:border-border-strong transition-all duration-150 text-muted"
                >
                  «
                </button>
                <button
                  onClick={() => goToPage(currentPage - 1)}
                  disabled={currentPage === 1}
                  aria-label="Previous page"
                  className="w-8 h-8 flex items-center justify-center border border-border rounded-lg text-sm font-medium disabled:opacity-40 disabled:cursor-not-allowed hover:bg-surface-hover hover:border-border-strong transition-all duration-150 text-muted"
                >
                  ‹
                </button>

                <span className="px-3 py-1.5 text-sm font-medium text-muted min-w-[100px] text-center">
                  {currentPage} <span className="text-muted-foreground/70">of</span> {totalPages}
                </span>

                <button
                  onClick={() => goToPage(currentPage + 1)}
                  disabled={currentPage === totalPages}
                  aria-label="Next page"
                  className="w-8 h-8 flex items-center justify-center border border-border rounded-lg text-sm font-medium disabled:opacity-40 disabled:cursor-not-allowed hover:bg-surface-hover hover:border-border-strong transition-all duration-150 text-muted"
                >
                  ›
                </button>
                <button
                  onClick={() => goToPage(totalPages)}
                  disabled={currentPage === totalPages}
                  aria-label="Last page"
                  className="w-8 h-8 flex items-center justify-center border border-border rounded-lg text-sm font-medium disabled:opacity-40 disabled:cursor-not-allowed hover:bg-surface-hover hover:border-border-strong transition-all duration-150 text-muted"
                >
                  »
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      </div>

      {/* Delete Dialog */}
      {allowRowSelection && (
        <Dialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Delete selected keys</DialogTitle>
              <DialogDescription>
                This will permanently delete {selectedRows.length} key{selectedRows.length === 1 ? '' : 's'} and their translations. This action cannot be undone.
              </DialogDescription>
            </DialogHeader>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setDeleteDialogOpen(false)} disabled={submitting}>Cancel</Button>
              <Button variant="destructive" onClick={confirmBulkDelete} disabled={submitting}>
                {submitting ? 'Deleting…' : 'Delete'}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      )}

  {/* Per-row AI Translate Dialog */}
  {allowCellEditing && (
    <Dialog open={aiDialog.open} onOpenChange={(open) => setAiDialog(d => ({ ...d, open }))}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>AI translate this key</DialogTitle>
          <DialogDescription>Generate suggestions for the selected row only. Source text is sent to the configured AI provider.</DialogDescription>
        </DialogHeader>
        {aiRow && (
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-sm font-medium text-muted-foreground mb-1">Source language</label>
                <select
                  value={aiSourceLang}
                  onChange={(e) => setAiSourceLang(e.target.value)}
                  className="w-full px-3 py-2 border border-border rounded-lg bg-surface text-sm"
                >
                  {languages.map(l => (
                    <option key={l.code} value={l.code}>{l.code.toUpperCase()} {l.name ? `(${l.name})` : ''}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-sm font-medium text-muted-foreground mb-1">Target languages</label>
                <div className="grid grid-cols-2 gap-2 max-h-40 overflow-auto border border-border rounded-md p-2">
                  {languages.filter(l => editableLanguages.has(l.code)).map(l => {
                    const checked = aiTargets.has(l.code);
                    const disabled = l.code === aiSourceLang;
                    return (
                      <label key={l.code} className={`inline-flex items-center gap-2 text-sm ${disabled ? 'opacity-50' : ''}`}>
                        <input
                          type="checkbox"
                          disabled={disabled}
                          checked={checked}
                          onChange={(e) => {
                            const next = new Set(aiTargets);
                            if (e.target.checked) next.add(l.code); else next.delete(l.code);
                            setAiTargets(next);
                          }}
                        />
                        <span className="font-medium">{l.code.toUpperCase()}</span>
                        {l.name && <span className="text-xs text-muted">({l.name})</span>}
                      </label>
                    );
                  })}
                </div>
              </div>
            </div>

          {!aiPreview ? (
            <div className="flex justify-end gap-2 pt-1">
              <Button variant="outline" onClick={() => setAiDialog({ open: false, keyId: null })} disabled={aiBusy}>Cancel</Button>
              <Button
                onClick={async () => {
                  const row = aiRow;
                  const targets = Array.from(aiTargets);
                  if (targets.length === 0) {
                    toast({ title: 'Select targets', description: 'Choose at least one target language.', variant: 'error' });
                    return;
                  }
                  const sourceText = row.translations[aiSourceLang]?.value || '';
                  if (!sourceText) {
                    toast({ title: 'No source text', description: 'This row has no source text in the selected language.', variant: 'error' });
                    return;
                  }
                  try {
                    setAiBusy(true);
                    const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
                    if (sessionError) throw sessionError;
                    const accessToken = sessionData.session?.access_token;
                    if (!accessToken) {
                      throw new Error('Not authenticated. Please sign in again.');
                    }
                    const perLang: Record<string, Array<{ key: string; aiText: string; error?: string }>> = {};
                    let failedTranslations = 0;
                    for (const targetChunk of chunkAiTargetLanguages(targets)) {
                      try {
                        const response: AiTranslateResponseBody = await requestAiTranslations({
                          projectId,
                          sourceLanguage: aiSourceLang,
                          targetLanguages: targetChunk,
                          entries: [{ key: row.key, text: sourceText }],
                          options: { preservePlaceholders: true, dryRun: true },
                        }, accessToken);
                        Object.assign(perLang, response.translations);
                        failedTranslations += response.failures.length;
                      } catch (error) {
                        if (!(error instanceof AiTranslateApiError)) throw error;
                        failedTranslations += targetChunk.length;
                        break;
                      }
                    }
                    const out: Record<string, string> = {};
                    for (const [lang, arr] of Object.entries(perLang)) {
                      const item = arr.find(i => i.key === row.key);
                      if (item && !item.error && item.aiText) out[lang] = item.aiText;
                    }
                    setAiPreview(out);
                    if (failedTranslations > 0) {
                      toast({
                        title: 'Some suggestions failed',
                        description: 'Completed suggestions were preserved.',
                        variant: 'error',
                      });
                    }
                  } catch (e) {
                    console.error(e);
                    toast({ title: 'AI preview failed', description: 'Could not generate suggestion.', variant: 'error' });
                  } finally {
                    setAiBusy(false);
                  }
                }}
                disabled={aiBusy || aiTargets.size === 0}
              >
                {aiBusy ? 'Generating…' : 'Generate'}
              </Button>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="border border-border rounded-md p-3 text-sm">
                {Object.keys(aiPreview).length === 0 ? (
                  <div className="text-muted">No valid suggestions.</div>
                ) : (
                  <div className="space-y-2">
                    {Object.entries(aiPreview).map(([lang, text]) => (
                      <div key={lang} className="flex items-start gap-3">
                        <div className="w-16 text-xs font-medium text-muted-foreground">{lang.toUpperCase()}</div>
                        <div className="flex-1">{text}</div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              <div className="flex justify-end gap-2">
                <Button variant="outline" onClick={() => setAiPreview(null)} disabled={aiBusy}>Back</Button>
                <Button
                  onClick={async () => {
                    if (!aiPreview) return;
                    try {
                      setSubmitting(true);
                      const row = aiRow;
                      for (const [lang, value] of Object.entries(aiPreview)) {
                        const target = row.translations[lang];
                        if (!target) continue;
                        const args = {
                          projectId,
                          keyId: row.key_id,
                          projectLanguageId: target.language_id,
                          languageCode: lang.toLowerCase(),
                          value,
                        };
                        const translationId = target.translation_id
                          ? await updateTranslation({ ...args, translationId: target.translation_id })
                          : await createTranslation(args);
                        onTranslationSaved(row.key_id, lang, { translation_id: translationId, value });
                      }
                      setAiDialog({ open: false, keyId: null });
                      setAiPreview(null);
                      toast({ title: 'Applied', description: 'AI suggestions applied to this row.', variant: 'success' });
                    } catch (e) {
                      console.error(e);
                      toast({ title: 'Apply failed', description: 'Failed to write AI suggestions.', variant: 'error' });
                    } finally {
                      setSubmitting(false);
                    }
                  }}
                  disabled={aiBusy}
                >
                  Apply
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
      </DialogContent>
    </Dialog>
  )}
    </div>
  );
}
