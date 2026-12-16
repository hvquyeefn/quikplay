import { useState } from 'react';
import {
  CAPTION_QUALITY_PROFILES,
  TRANSLATOR_ENGINE_OPTIONS,
  matchCaptionQualityProfile,
  type CaptionBeamSize,
  type CaptionGenerationConfig,
  type CaptionModelProgress,
  type CaptionQueueItem,
  type CaptionSettings,
  type TranslatorEngine,
  type VideoCaptionSummary,
  type WhisperModelPreset,
} from '../../types/captions';
import { getCaptionTrackId } from '../../utils/captionTracks';

interface CaptionQueuePanelProps {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  queue: CaptionQueueItem[];
  summaries?: Record<string, VideoCaptionSummary>;
  isRunning: boolean;
  modelPreset: WhisperModelPreset;
  numBeams?: CaptionBeamSize;
  translatorEngine?: TranslatorEngine;
  modelProgress: CaptionModelProgress | null;
  error: string | null;
  isWasmFallback?: boolean;
  canAddFolder: boolean;
  onUpdateQuality?: (patch: Partial<CaptionSettings>) => void;
  onUpdateItemQuality?: (videoId: string, quality: CaptionGenerationConfig) => void;
  onStart: () => void;
  onPause: () => void;
  onAddFolder: (quality?: CaptionGenerationConfig) => void;
  onMoveItem: (videoId: string, direction: 'up' | 'down' | 'top' | 'bottom') => void;
  onReorder: (fromVideoId: string, toVideoId: string) => void;
  onRemoveItem: (videoId: string) => void;
  onRetryItem: (videoId: string) => void;
  onClearFinished: () => void;
  onClearAll: () => void;
}

export function CaptionQueuePanel({
  isOpen,
  onOpenChange,
  queue,
  summaries,
  isRunning,
  modelPreset,
  numBeams = 4,
  translatorEngine = 'qwen-1.5b',
  modelProgress,
  error,
  isWasmFallback = false,
  canAddFolder,
  onUpdateQuality,
  onUpdateItemQuality,
  onStart,
  onPause,
  onAddFolder,
  onMoveItem,
  onReorder,
  onRemoveItem,
  onRetryItem,
  onClearFinished,
  onClearAll,
}: CaptionQueuePanelProps) {
  const [draggedVideoId, setDraggedVideoId] = useState<string | null>(null);
  const [dragOverVideoId, setDragOverVideoId] = useState<string | null>(null);

  if (queue.length === 0 && !isOpen) {
    return null;
  }

  const activeItem = queue.find((item) => item.status === 'processing') ?? null;
  const activePreset = activeItem?.modelPreset ?? modelPreset;
  const waitingCount = queue.filter((item) => item.status === 'waiting').length;
  const doneCount = queue.filter((item) => item.status === 'done').length;
  const processingIdx = queue.findIndex((item) => item.status === 'processing');
  const minWaitingIdx = processingIdx >= 0 ? processingIdx + 1 : 0;

  return (
    <div className="fixed bottom-4 right-4 z-40 flex flex-col items-end gap-2">
      {isOpen && (
        <div
          role="dialog"
          aria-label="Subtitle generation queue"
          className="flex max-h-[70vh] w-[min(420px,calc(100vw-2rem))] flex-col overflow-hidden rounded-2xl border border-base-700 bg-neutral-900/95 shadow-card backdrop-blur-md animate-fadeIn"
        >
          {/* Header */}
          <div className="flex items-center justify-between border-b border-base-800 px-3.5 py-2.5">
            <div className="flex min-w-0 items-center gap-2">
              <span
                className={`h-2 w-2 shrink-0 rounded-full ${
                  isRunning
                    ? 'animate-pulse bg-emerald-400'
                    : waitingCount > 0
                      ? 'bg-amber-400'
                      : 'bg-neutral-500'
                }`}
              />
              <h3 className="truncate text-xs font-semibold text-neutral-100">
                Sub Queue ({queue.length})
              </h3>
              <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-medium text-neutral-300">
                {activePreset}
              </span>
            </div>
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              aria-label="Minimize queue panel"
              className="flex h-6 w-6 items-center justify-center rounded-md text-xs text-neutral-400 transition hover:bg-white/10 hover:text-white"
            >
              ✕
            </button>
          </div>

          {/* Model progress / error banner */}
          {modelProgress && (
            <div className="flex items-center gap-2 border-b border-base-800 bg-emerald-500/10 px-3.5 py-1.5 text-[11px] text-emerald-200">
              <span className="h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-emerald-400/40 border-t-emerald-300" />
              <span className="truncate">
                Loading{' '}
                {modelProgress.stage === 'asr' ? `Whisper (${activePreset})` : 'EN→VI translator'}{' '}
                {modelProgress.progress > 0 ? `${modelProgress.progress}%` : '...'}
              </span>
            </div>
          )}

          {error && (
            <div className="border-b border-base-800 bg-red-500/10 px-3.5 py-1.5 text-[11px] text-red-300">
              {error}
            </div>
          )}

          {isWasmFallback && (
            <div className="border-b border-base-800 bg-amber-500/10 px-3.5 py-1.5 text-[11px] text-amber-200">
              Running on CPU (WASM) — WebGPU unavailable or out of VRAM; speed will be slower.
            </div>
          )}

          {/* Controls toolbar */}
          {onUpdateQuality && (
            <div className="border-b border-base-800 bg-base-950/40 px-3.5 py-2">
              <div className="mb-1 flex items-center justify-between text-[10px] text-neutral-400">
                <span>Default for new items</span>
                <span className="truncate text-neutral-300">
                  {modelPreset} · {numBeams}x ·{' '}
                  {TRANSLATOR_ENGINE_OPTIONS.find((t) => t.value === translatorEngine)?.label ??
                    translatorEngine}
                </span>
              </div>
              <div className="grid grid-cols-4 gap-1 rounded-lg bg-base-950/80 p-0.5">
                {CAPTION_QUALITY_PROFILES.map((profile) => {
                  const activeProfile = matchCaptionQualityProfile({
                    modelPreset,
                    numBeams,
                    translatorEngine,
                  });
                  const isActive = activeProfile === profile.id;
                  return (
                    <button
                      key={profile.id}
                      type="button"
                      title={profile.hint}
                      onClick={() =>
                        onUpdateQuality({
                          modelPreset: profile.modelPreset,
                          numBeams: profile.numBeams,
                          translatorEngine: profile.translatorEngine,
                        })
                      }
                      className={`rounded-md px-1.5 py-1 text-[10px] font-medium transition ${
                        isActive
                          ? 'bg-emerald-500/25 text-emerald-200 ring-1 ring-emerald-500/40'
                          : 'text-neutral-300 hover:bg-white/5 hover:text-white'
                      }`}
                    >
                      {profile.label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-1.5 border-b border-base-800 px-3.5 py-2">
            <div className="flex items-center gap-1.5">
              {isRunning ? (
                <button
                  type="button"
                  onClick={onPause}
                  className="rounded-lg bg-amber-500/20 px-2.5 py-1 text-[11px] font-medium text-amber-200 transition hover:bg-amber-500/30"
                >
                  Pause
                </button>
              ) : (
                <button
                  type="button"
                  disabled={waitingCount === 0}
                  onClick={onStart}
                  className="rounded-lg bg-emerald-500/20 px-2.5 py-1 text-[11px] font-medium text-emerald-200 transition hover:bg-emerald-500/30 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  Start ({waitingCount})
                </button>
              )}

              {canAddFolder && (
                <button
                  type="button"
                  onClick={() =>
                    onAddFolder({
                      modelPreset,
                      numBeams,
                      translatorEngine,
                    })
                  }
                  className="rounded-lg border border-base-700 px-2.5 py-1 text-[11px] text-neutral-200 transition hover:bg-white/10"
                >
                  + Add folder
                </button>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              {doneCount > 0 && (
                <button
                  type="button"
                  onClick={onClearFinished}
                  className="rounded-lg px-2 py-1 text-[11px] text-neutral-400 transition hover:bg-white/10 hover:text-neutral-200"
                >
                  Clear done
                </button>
              )}
              {queue.length > 0 && (
                <button
                  type="button"
                  onClick={onClearAll}
                  className="rounded-lg px-2 py-1 text-[11px] text-red-400 transition hover:bg-red-500/15 hover:text-red-300"
                >
                  Clear all
                </button>
              )}
            </div>
          </div>

          {/* Queue items list */}
          <div className="flex-1 overflow-y-auto p-2">
            {queue.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-2 py-8 text-center">
                <p className="text-xs text-neutral-400">
                  No videos in the subtitle queue yet.
                </p>
                <p className="max-w-[260px] text-[11px] text-neutral-500">
                  Use the <span className="text-neutral-300">⋯</span> menu on any video card to add
                  it and manage the order here.
                </p>
              </div>
            ) : (
              <ul className="flex flex-col gap-1">
                {queue.map((item, idx) => {
                  const isProcessing = item.status === 'processing';
                  const isWaiting = item.status === 'waiting';
                  const isDone = item.status === 'done';
                  const isError = item.status === 'error';
                  const canReorder = !isProcessing;
                  const isFirstWaiting = idx === minWaitingIdx;
                  const isLast = idx === queue.length - 1;
                  const folderHint = item.relativePath.includes('/')
                    ? item.relativePath.slice(0, item.relativePath.lastIndexOf('/'))
                    : null;

                  return (
                    <li
                      key={item.videoId}
                      draggable={canReorder}
                      onDragStart={() => {
                        if (!canReorder) return;
                        setDraggedVideoId(item.videoId);
                      }}
                      onDragOver={(e) => {
                        if (!canReorder || !draggedVideoId || draggedVideoId === item.videoId) {
                          return;
                        }
                        e.preventDefault();
                        setDragOverVideoId(item.videoId);
                      }}
                      onDragLeave={() => {
                        if (dragOverVideoId === item.videoId) {
                          setDragOverVideoId(null);
                        }
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        if (draggedVideoId && draggedVideoId !== item.videoId && canReorder) {
                          onReorder(draggedVideoId, item.videoId);
                        }
                        setDraggedVideoId(null);
                        setDragOverVideoId(null);
                      }}
                      onDragEnd={() => {
                        setDraggedVideoId(null);
                        setDragOverVideoId(null);
                      }}
                      className={`group relative flex items-center gap-2 rounded-xl border px-2.5 py-2 transition ${
                        dragOverVideoId === item.videoId
                          ? 'border-emerald-400 bg-emerald-500/10'
                          : isProcessing
                            ? 'border-emerald-500/35 bg-emerald-500/10'
                            : 'border-base-800 bg-base-950/60 hover:border-base-700'
                      }`}
                    >
                      {/* Drag handle / status icon */}
                      <div className="flex w-6 shrink-0 items-center justify-center">
                        {isProcessing ? (
                          <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-emerald-400/35 border-t-emerald-300" />
                        ) : isDone ? (
                          <span className="text-xs font-semibold text-emerald-400">✓</span>
                        ) : isError ? (
                          <span className="text-xs font-bold text-red-400" title={item.error}>
                            !
                          </span>
                        ) : (
                          <span
                            title="Drag to reorder"
                            className="cursor-grab select-none text-[11px] font-medium text-neutral-500 group-hover:text-neutral-300 active:cursor-grabbing"
                          >
                            ⋮⋮
                          </span>
                        )}
                      </div>

                      {/* Title + progress */}
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="shrink-0 text-[10px] tabular-nums text-neutral-500">
                            #{idx + 1}
                          </span>
                          <p
                            title={item.relativePath}
                            className="truncate text-xs font-medium text-neutral-100"
                          >
                            {item.name}
                          </p>
                        </div>

                        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px] text-neutral-400">
                          {isProcessing && (
                            <span className="tabular-nums text-emerald-300">
                              Generating {item.progressPct}%
                            </span>
                          )}
                          {isWaiting && (
                            <span>
                              {item.progressPct > 0
                                ? `Waiting (${item.progressPct}% cached)`
                                : 'Waiting'}
                            </span>
                          )}
                          {isDone && <span className="text-emerald-300">Completed</span>}
                          {isError && (
                            <span className="truncate text-red-300" title={item.error}>
                              {item.error || 'Error'}
                            </span>
                          )}
                          {(() => {
                            const itemPreset = item.modelPreset ?? modelPreset;
                            const itemBeams = item.numBeams ?? numBeams;
                            const itemTranslator = item.translatorEngine ?? translatorEngine;
                            const profileId = matchCaptionQualityProfile({
                              modelPreset: itemPreset,
                              numBeams: itemBeams,
                              translatorEngine: itemTranslator,
                            });
                            const profileLabel =
                              CAPTION_QUALITY_PROFILES.find((p) => p.id === profileId)?.label ??
                              itemPreset;

                            if ((isWaiting || isError) && onUpdateItemQuality) {
                              return (
                                <select
                                  aria-label={`Subtitle quality for ${item.name}`}
                                  value={profileId}
                                  onClick={(e) => e.stopPropagation()}
                                  onChange={(e) => {
                                    const picked = CAPTION_QUALITY_PROFILES.find(
                                      (p) => p.id === e.target.value,
                                    );
                                    if (!picked) return;
                                    onUpdateItemQuality(item.videoId, {
                                      modelPreset: picked.modelPreset,
                                      numBeams: picked.numBeams,
                                      translatorEngine: picked.translatorEngine,
                                    });
                                  }}
                                  title={`${itemPreset} · Beam ${itemBeams}x · ${itemTranslator}`}
                                  className="cursor-pointer rounded bg-white/10 px-1.5 py-0.5 text-[9px] font-medium text-neutral-200 outline-none transition hover:bg-white/15"
                                >
                                  {profileId === 'custom' && (
                                    <option value="custom" className="bg-neutral-900">
                                      Custom ({itemPreset})
                                    </option>
                                  )}
                                  {CAPTION_QUALITY_PROFILES.map((p) => {
                                    const pTrackId = getCaptionTrackId(p);
                                    const alreadyDone = Boolean(
                                      summaries?.[item.videoId]?.tracks.some(
                                        (t) => t.trackId === pTrackId && t.completed,
                                      ),
                                    );
                                    return (
                                      <option
                                        key={p.id}
                                        value={p.id}
                                        disabled={alreadyDone}
                                        className="bg-neutral-900"
                                      >
                                        {p.label} ({p.modelPreset}){alreadyDone ? ' ✓ Saved' : ''}
                                      </option>
                                    );
                                  })}
                                </select>
                              );
                            }

                            return (
                              <span
                                title={`${itemPreset} · Beam ${itemBeams}x · ${itemTranslator}`}
                                className="rounded bg-white/10 px-1.5 py-0.5 text-[9px] font-medium text-neutral-300"
                              >
                                {profileLabel}
                              </span>
                            );
                          })()}
                          {folderHint && (
                            <span className="truncate text-neutral-500">· {folderHint}</span>
                          )}
                        </div>

                        {isProcessing && (
                          <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-white/10">
                            <div
                              className="h-full bg-emerald-400 transition-all duration-200"
                              style={{ width: `${item.progressPct}%` }}
                            />
                          </div>
                        )}
                      </div>

                      {/* Reorder & item controls */}
                      <div className="flex shrink-0 items-center gap-0.5">
                        {isWaiting && !isFirstWaiting && (
                          <>
                            <button
                              type="button"
                              onClick={() => onMoveItem(item.videoId, 'top')}
                              title="Move to next"
                              aria-label={`Move ${item.name} to top of waiting queue`}
                              className="flex h-6 w-6 items-center justify-center rounded-md text-[11px] text-neutral-400 transition hover:bg-white/10 hover:text-white"
                            >
                              ⤒
                            </button>
                            <button
                              type="button"
                              onClick={() => onMoveItem(item.videoId, 'up')}
                              title="Move up"
                              aria-label={`Move ${item.name} up`}
                              className="flex h-6 w-6 items-center justify-center rounded-md text-[11px] text-neutral-400 transition hover:bg-white/10 hover:text-white"
                            >
                              ↑
                            </button>
                          </>
                        )}
                        {isWaiting && !isLast && (
                          <button
                            type="button"
                            onClick={() => onMoveItem(item.videoId, 'down')}
                            title="Move down"
                            aria-label={`Move ${item.name} down`}
                            className="flex h-6 w-6 items-center justify-center rounded-md text-[11px] text-neutral-400 transition hover:bg-white/10 hover:text-white"
                          >
                            ↓
                          </button>
                        )}
                        {isError && (
                          <button
                            type="button"
                            onClick={() => onRetryItem(item.videoId)}
                            title="Retry"
                            aria-label={`Retry ${item.name}`}
                            className="flex h-6 w-6 items-center justify-center rounded-md text-[11px] text-amber-300 transition hover:bg-white/10"
                          >
                            ↻
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => onRemoveItem(item.videoId)}
                          title={isProcessing ? 'Stop and remove' : 'Remove from queue'}
                          aria-label={`Remove ${item.name} from queue`}
                          className="flex h-6 w-6 items-center justify-center rounded-md text-[11px] text-neutral-400 transition hover:bg-red-500/20 hover:text-red-300"
                        >
                          ✕
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      )}

      {/* Compact floating bar when queue has items */}
      {queue.length > 0 && (
        <div className="flex items-center gap-2 rounded-full border border-base-700 bg-neutral-900/95 px-3 py-1.5 text-xs shadow-card backdrop-blur-md">
          <button
            type="button"
            onClick={() => onOpenChange(!isOpen)}
            className="flex items-center gap-2 text-neutral-100 transition hover:text-white"
          >
            {isRunning ? (
              <span className="h-2.5 w-2.5 animate-spin rounded-full border-2 border-emerald-400/40 border-t-emerald-300" />
            ) : (
              <span
                className={`h-2 w-2 rounded-full ${
                  waitingCount > 0 ? 'bg-amber-400' : 'bg-emerald-400'
                }`}
              />
            )}
            <span className="max-w-[200px] truncate tabular-nums">
              {modelProgress
                ? `Loading AI ${modelProgress.progress}%`
                : activeItem
                  ? `${activeItem.name} (${activeItem.progressPct}%)`
                  : waitingCount > 0
                    ? `Sub Queue · ${waitingCount} waiting`
                    : `Sub Queue · ${doneCount} done`}
            </span>
          </button>

          {isRunning ? (
            <button
              type="button"
              onClick={onPause}
              className="rounded-full bg-white/10 px-2 py-0.5 text-[11px] font-medium text-neutral-200 transition hover:bg-white/20"
            >
              Pause
            </button>
          ) : waitingCount > 0 ? (
            <button
              type="button"
              onClick={onStart}
              className="rounded-full bg-emerald-500/20 px-2 py-0.5 text-[11px] font-medium text-emerald-200 transition hover:bg-emerald-500/30"
            >
              Start
            </button>
          ) : null}

          <button
            type="button"
            onClick={() => onOpenChange(!isOpen)}
            aria-label={isOpen ? 'Hide queue details' : 'Manage subtitle queue'}
            className="rounded-full bg-white/10 px-2 py-0.5 text-[11px] text-neutral-300 transition hover:bg-white/20 hover:text-white"
          >
            {isOpen ? 'Hide' : `Manage (${queue.length})`}
          </button>
        </div>
      )}
    </div>
  );
}
