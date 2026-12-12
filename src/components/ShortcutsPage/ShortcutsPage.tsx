import { useEffect, useMemo, useState } from 'react';
import type {
  ShortcutActionId,
  ShortcutCategory,
  ShortcutDefinition,
  ShortcutMap,
} from '../../types/shortcuts';
import {
  SHORTCUT_CATEGORY_LABELS,
  SHORTCUT_CATEGORY_ORDER,
  SHORTCUT_DEFINITIONS,
  eventToShortcutCombo,
  findShortcutConflict,
  formatShortcutCombo,
  getShortcutDefinition,
  getShortcutParts,
  isBindingModified,
  isReservedShortcutKey,
} from '../../utils/shortcuts';

interface ShortcutsPageProps {
  shortcuts: ShortcutMap;
  seekSeconds: number;
  onUpdateBinding: (actionId: ShortcutActionId, keys: string[], enabled: boolean) => void;
  onReassignKey: (
    targetActionId: ShortcutActionId,
    combo: string,
    fromActionId: ShortcutActionId,
    replaceIndex?: number,
  ) => void;
  onResetOne: (actionId: ShortcutActionId) => void;
  onResetAll: () => void;
  onBack: () => void;
}

interface RecordingTarget {
  actionId: ShortcutActionId;
  replaceIndex?: number;
}

interface ConflictState {
  actionId: ShortcutActionId;
  combo: string;
  conflictWith: ShortcutDefinition;
  replaceIndex?: number;
}

function KeyCapBadge({
  combo,
  disabled,
  onReplace,
  onRemove,
}: {
  combo: string;
  disabled: boolean;
  onReplace: () => void;
  onRemove: () => void;
}) {
  const parts = getShortcutParts(combo);
  const label = formatShortcutCombo(combo);

  return (
    <span
      className={`inline-flex items-center overflow-hidden rounded-lg border text-xs transition ${
        disabled
          ? 'border-base-800 bg-base-950/50 text-neutral-500'
          : 'border-base-600 bg-base-950 text-neutral-100'
      }`}
    >
      <button
        type="button"
        onClick={onReplace}
        title={`Click to change "${label}"`}
        aria-label={`Change shortcut key ${label}`}
        className="flex items-center gap-1 px-2.5 py-1 font-mono text-[11px] font-medium transition hover:bg-base-800"
      >
        {parts.map((part, idx) => (
          <span key={`${part}-${idx}`} className="inline-flex items-center gap-1">
            {idx > 0 && <span className="text-neutral-500">+</span>}
            <kbd className="leading-none">{part}</kbd>
          </span>
        ))}
      </button>
      <button
        type="button"
        onClick={onRemove}
        title={`Remove "${label}"`}
        aria-label={`Remove shortcut key ${label}`}
        className="border-l border-base-700 px-1.5 py-1 text-[11px] leading-none text-neutral-400 transition hover:bg-red-500/15 hover:text-red-300"
      >
        ×
      </button>
    </span>
  );
}

export function ShortcutsPage({
  shortcuts,
  seekSeconds,
  onUpdateBinding,
  onReassignKey,
  onResetOne,
  onResetAll,
  onBack,
}: ShortcutsPageProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<ShortcutCategory | 'all'>('all');
  const [recording, setRecording] = useState<RecordingTarget | null>(null);
  const [conflict, setConflict] = useState<ConflictState | null>(null);
  const [notice, setNotice] = useState<{ actionId: ShortcutActionId; text: string } | null>(null);

  const anyModified = useMemo(
    () => SHORTCUT_DEFINITIONS.some((def) => isBindingModified(shortcuts[def.id], def)),
    [shortcuts],
  );

  const filteredDefinitions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return SHORTCUT_DEFINITIONS.filter((def) => {
      if (selectedCategory !== 'all' && def.category !== selectedCategory) return false;
      if (!q) return true;
      const binding = shortcuts[def.id];
      const keyLabels = binding.keys.map((k) => formatShortcutCombo(k).toLowerCase()).join(' ');
      return (
        def.label.toLowerCase().includes(q) ||
        def.description.toLowerCase().includes(q) ||
        keyLabels.includes(q)
      );
    });
  }, [searchQuery, selectedCategory, shortcuts]);

  const groupedCategories = useMemo(() => {
    return SHORTCUT_CATEGORY_ORDER.map((category) => ({
      category,
      label: SHORTCUT_CATEGORY_LABELS[category],
      items: filteredDefinitions.filter((def) => def.category === category),
    })).filter((group) => group.items.length > 0);
  }, [filteredDefinitions]);

  // Capture keydown while recording a new shortcut key.
  useEffect(() => {
    if (!recording) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();

      if (e.key === 'Escape') {
        setRecording(null);
        return;
      }

      const combo = eventToShortcutCombo(e);
      if (!combo) return;

      if (isReservedShortcutKey(combo)) {
        setNotice({
          actionId: recording.actionId,
          text: `${formatShortcutCombo(combo)} is reserved for browser navigation and cannot be assigned.`,
        });
        setRecording(null);
        return;
      }

      const currentBinding = shortcuts[recording.actionId];
      const existingConflict = findShortcutConflict(shortcuts, combo, recording.actionId);

      if (existingConflict) {
        setConflict({
          actionId: recording.actionId,
          combo,
          conflictWith: existingConflict,
          replaceIndex: recording.replaceIndex,
        });
        setRecording(null);
        return;
      }

      const nextKeys = [...currentBinding.keys];
      if (
        recording.replaceIndex !== undefined &&
        recording.replaceIndex >= 0 &&
        recording.replaceIndex < nextKeys.length
      ) {
        nextKeys[recording.replaceIndex] = combo;
      } else if (!nextKeys.includes(combo)) {
        nextKeys.push(combo);
      }

      const deduped = Array.from(new Set(nextKeys));
      onUpdateBinding(recording.actionId, deduped, true);
      setConflict(null);
      setNotice(null);
      setRecording(null);
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [recording, shortcuts, onUpdateBinding]);

  const getDescription = (def: ShortcutDefinition): string => {
    if (def.id === 'seekBackward') {
      return `Jump backward by ${seekSeconds}s (uses your configured Seek step).`;
    }
    if (def.id === 'seekForward') {
      return `Jump forward by ${seekSeconds}s (uses your configured Seek step).`;
    }
    return def.description;
  };

  return (
    <div className="mx-auto max-w-4xl animate-fadeIn">
      {/* Top Bar */}
      <div className="mb-6 flex flex-wrap items-start justify-between gap-4 border-b border-base-800 pb-5">
        <div className="flex items-start gap-3">
          <button
            type="button"
            onClick={onBack}
            className="mt-0.5 flex items-center gap-1.5 rounded-full border border-base-700 bg-base-800 px-3 py-1.5 text-xs font-medium text-neutral-300 transition hover:border-neutral-100/60 hover:bg-base-700 hover:text-white"
          >
            <span aria-hidden="true">←</span>
            <span>Back</span>
          </button>
          <div>
            <h2 className="text-lg font-semibold tracking-tight text-neutral-100">
              Keyboard Shortcuts
            </h2>
            <p className="mt-0.5 text-xs text-neutral-400">
              Click any key to replace it, add alternate keys, or toggle actions on and off.
              Changes save automatically in your browser.
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => {
            setRecording(null);
            setConflict(null);
            setNotice(null);
            onResetAll();
          }}
          disabled={!anyModified}
          className="rounded-full border border-base-700 bg-base-800 px-3.5 py-1.5 text-xs font-medium text-neutral-300 transition hover:border-neutral-100/60 hover:text-white disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:border-base-700 disabled:hover:text-neutral-300"
        >
          Reset all defaults
        </button>
      </div>

      {/* Filter & Category Controls */}
      <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setSelectedCategory('all')}
            className={`rounded-full px-3 py-1.5 text-xs font-medium transition ${
              selectedCategory === 'all'
                ? 'bg-neutral-100 text-neutral-900'
                : 'border border-base-700 bg-base-900 text-neutral-400 hover:border-base-600 hover:text-neutral-200'
            }`}
          >
            All
          </button>
          {SHORTCUT_CATEGORY_ORDER.map((cat) => (
            <button
              key={cat}
              type="button"
              onClick={() => setSelectedCategory(cat)}
              className={`rounded-full px-3 py-1.5 text-xs font-medium transition ${
                selectedCategory === cat
                  ? 'bg-neutral-100 text-neutral-900'
                  : 'border border-base-700 bg-base-900 text-neutral-400 hover:border-base-600 hover:text-neutral-200'
              }`}
            >
              {SHORTCUT_CATEGORY_LABELS[cat]}
            </button>
          ))}
        </div>

        <div className="relative w-full sm:w-64">
          <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-xs text-neutral-500">
            🔍
          </span>
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Filter shortcuts or keys…"
            aria-label="Filter keyboard shortcuts"
            className="w-full rounded-full border border-base-700 bg-base-900 py-1.5 pl-8 pr-8 text-xs text-neutral-200 placeholder:text-neutral-500 focus:border-neutral-100 focus:outline-none"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              aria-label="Clear shortcut filter"
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-xs text-neutral-500 hover:text-neutral-200"
            >
              ×
            </button>
          )}
        </div>
      </div>

      {/* Shortcut Groups */}
      {groupedCategories.length === 0 ? (
        <div className="rounded-card border border-base-800 bg-base-900 px-6 py-12 text-center">
          <p className="text-sm text-neutral-400">No shortcuts match &ldquo;{searchQuery}&rdquo;.</p>
          <button
            type="button"
            onClick={() => {
              setSearchQuery('');
              setSelectedCategory('all');
            }}
            className="mt-3 rounded-full border border-base-700 bg-base-800 px-3.5 py-1.5 text-xs text-neutral-200 transition hover:bg-base-700"
          >
            Clear filters
          </button>
        </div>
      ) : (
        <div className="flex flex-col gap-6">
          {groupedCategories.map((group) => (
            <section
              key={group.category}
              className="overflow-hidden rounded-card border border-base-800 bg-base-900"
            >
              <div className="border-b border-base-800 bg-base-950/60 px-4 py-2.5">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-neutral-400">
                  {group.label}
                </h3>
              </div>

              <div className="divide-y divide-base-800">
                {group.items.map((def) => {
                  const binding = shortcuts[def.id];
                  const modified = isBindingModified(binding, def);
                  const isRecordingThis = recording?.actionId === def.id;
                  const rowConflict = conflict?.actionId === def.id ? conflict : null;
                  const rowNotice = notice?.actionId === def.id ? notice : null;

                  return (
                    <div key={def.id} className="px-4 py-3.5 transition hover:bg-base-800/35">
                      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                        {/* Action info */}
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span
                              className={`text-sm font-medium ${
                                binding.enabled ? 'text-neutral-100' : 'text-neutral-500'
                              }`}
                            >
                              {def.label}
                            </span>
                            {modified && (
                              <span className="rounded-full bg-white/10 px-2 py-0.5 text-[10px] font-medium text-neutral-300">
                                Modified
                              </span>
                            )}
                            {!def.requiresActiveVideo && (
                              <span className="rounded-full border border-base-700 px-2 py-0.5 text-[10px] text-neutral-400">
                                Global
                              </span>
                            )}
                          </div>
                          <p className="mt-0.5 text-xs text-neutral-400">{getDescription(def)}</p>
                        </div>

                        {/* Keybindings + actions */}
                        <div className="flex flex-wrap items-center gap-2 sm:justify-end">
                          {binding.keys.length === 0 && !isRecordingThis && (
                            <span className="text-xs italic text-neutral-500">Unassigned</span>
                          )}

                          {binding.keys.map((combo, idx) => {
                            const isReplacingThis =
                              isRecordingThis && recording?.replaceIndex === idx;
                            if (isReplacingThis) {
                              return (
                                <button
                                  key={`${combo}-${idx}`}
                                  type="button"
                                  onClick={() => setRecording(null)}
                                  className="inline-flex animate-pulse items-center gap-1.5 rounded-lg border border-neutral-100 bg-white/15 px-2.5 py-1 text-[11px] font-medium text-white"
                                >
                                  <span>Press key…</span>
                                  <span className="text-neutral-300">Esc</span>
                                </button>
                              );
                            }

                            return (
                              <KeyCapBadge
                                key={`${combo}-${idx}`}
                                combo={combo}
                                disabled={!binding.enabled}
                                onReplace={() => {
                                  setConflict(null);
                                  setNotice(null);
                                  setRecording({ actionId: def.id, replaceIndex: idx });
                                }}
                                onRemove={() => {
                                  setConflict(null);
                                  setNotice(null);
                                  const nextKeys = binding.keys.filter((_, i) => i !== idx);
                                  onUpdateBinding(def.id, nextKeys, binding.enabled);
                                }}
                              />
                            );
                          })}

                          {isRecordingThis && recording?.replaceIndex === undefined ? (
                            <button
                              type="button"
                              onClick={() => setRecording(null)}
                              className="inline-flex animate-pulse items-center gap-1.5 rounded-full border border-neutral-100 bg-white/15 px-3 py-1 text-[11px] font-medium text-white"
                            >
                              <span>Press any key… (Esc to cancel)</span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => {
                                setConflict(null);
                                setNotice(null);
                                setRecording({ actionId: def.id });
                              }}
                              className="rounded-full border border-dashed border-base-600 px-2.5 py-1 text-[11px] font-medium text-neutral-300 transition hover:border-neutral-300 hover:bg-base-800 hover:text-white"
                            >
                              + Add key
                            </button>
                          )}

                          {modified && (
                            <button
                              type="button"
                              onClick={() => {
                                if (recording?.actionId === def.id) setRecording(null);
                                if (conflict?.actionId === def.id) setConflict(null);
                                if (notice?.actionId === def.id) setNotice(null);
                                onResetOne(def.id);
                              }}
                              title={`Reset "${def.label}" to default (${def.defaultKeys.map(formatShortcutCombo).join(', ')})`}
                              className="rounded-full px-2 py-1 text-[11px] text-neutral-400 transition hover:bg-base-800 hover:text-neutral-100"
                            >
                              Reset
                            </button>
                          )}

                          <button
                            type="button"
                            role="switch"
                            aria-checked={binding.enabled}
                            aria-label={`Enable ${def.label} shortcut`}
                            onClick={() =>
                              onUpdateBinding(def.id, binding.keys, !binding.enabled)
                            }
                            className={`relative ml-1 inline-flex h-5 w-9 shrink-0 items-center rounded-full transition ${
                              binding.enabled ? 'bg-neutral-100' : 'bg-base-700'
                            }`}
                          >
                            <span
                              className={`inline-block h-3.5 w-3.5 transform rounded-full transition ${
                                binding.enabled
                                  ? 'translate-x-[18px] bg-neutral-900'
                                  : 'translate-x-[3px] bg-neutral-400'
                              }`}
                            />
                          </button>
                        </div>
                      </div>

                      {/* Conflict prompt */}
                      {rowConflict && (
                        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                          <span>
                            <kbd className="rounded border border-amber-400/40 bg-black/30 px-1.5 py-0.5 font-mono text-[11px]">
                              {formatShortcutCombo(rowConflict.combo)}
                            </kbd>{' '}
                            is already assigned to{' '}
                            <strong className="font-medium text-amber-100">
                              {getShortcutDefinition(rowConflict.conflictWith.id).label}
                            </strong>
                            .
                          </span>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => {
                                onReassignKey(
                                  rowConflict.actionId,
                                  rowConflict.combo,
                                  rowConflict.conflictWith.id,
                                  rowConflict.replaceIndex,
                                );
                                setConflict(null);
                              }}
                              className="rounded-full bg-amber-400/20 px-2.5 py-1 text-[11px] font-medium text-amber-100 transition hover:bg-amber-400/30"
                            >
                              Move here
                            </button>
                            <button
                              type="button"
                              onClick={() => setConflict(null)}
                              className="rounded-full px-2 py-1 text-[11px] text-amber-200/80 transition hover:text-amber-100"
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      )}

                      {/* Reserved key notice */}
                      {rowNotice && (
                        <div className="mt-2.5 flex items-center justify-between gap-2 rounded-lg border border-base-700 bg-base-950/70 px-3 py-2 text-xs text-neutral-300">
                          <span>{rowNotice.text}</span>
                          <button
                            type="button"
                            onClick={() => setNotice(null)}
                            className="text-[11px] text-neutral-400 hover:text-white"
                          >
                            Dismiss
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      )}

      {/* Built-in behaviors note */}
      <div className="mt-6 rounded-card border border-base-800 bg-base-900/60 px-4 py-3 text-xs text-neutral-400">
        <span className="font-medium text-neutral-300">Built-in controls:</span>{' '}
        <kbd className="rounded border border-base-700 bg-base-950 px-1.5 py-0.5 font-mono text-[11px] text-neutral-200">
          Esc
        </kbd>{' '}
        always closes open popups, menus, or confirmation dialogs, and all shortcuts pause while
        typing in search or text inputs.
      </div>
    </div>
  );
}
