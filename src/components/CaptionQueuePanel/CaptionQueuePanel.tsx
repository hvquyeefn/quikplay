import { useCallback, useEffect, useState } from 'react';
import {
  CAPTION_QUALITY_PROFILES,
  matchCaptionQualityProfile,
  type CaptionBeamSize,
  type CaptionGenerationConfig,
  type CaptionModelProgress,
  type CaptionQueueItem,
  type TranslatorEngine,
  type VideoCaptionSummary,
  type WhisperModelPreset,
} from '../../types/captions';
import { getCaptionTrackId } from '../../utils/captionTracks';
import {
  checkMlxAsrStatus,
  DEFAULT_MLX_ASR_CONFIG,
  startMlxAsrServer,
  stopMlxAsrServer,
  type MlxAsrConfig,
  type MlxAsrStatus,
} from '../../services/mlxAsrService';
import {
  checkOllamaConnection,
  DEFAULT_OLLAMA_CONFIG,
  normalizeOllamaUrl,
  startOllamaServer,
  stopOllamaServer,
  type OllamaConfig,
  type OllamaConnectionStatus,
} from '../../services/ollamaService';

interface CaptionQueuePanelProps {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  queue: CaptionQueueItem[];
  summaries?: Record<string, VideoCaptionSummary>;
  isRunning: boolean;
  modelPreset: WhisperModelPreset;
  numBeams?: CaptionBeamSize;
  translatorEngine?: TranslatorEngine;
  ollamaConfig?: OllamaConfig;
  onOllamaConfigChange?: (config: OllamaConfig) => void;
  mlxConfig?: MlxAsrConfig;
  onMlxConfigChange?: (config: MlxAsrConfig) => void;
  modelProgress: CaptionModelProgress | null;
  error: string | null;
  isWasmFallback?: boolean;
  onUpdateItemQuality?: (videoId: string, quality: CaptionGenerationConfig) => void;
  onStart: () => void;
  onPause: () => void;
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
  translatorEngine = 'gemma-3-1b',
  ollamaConfig = DEFAULT_OLLAMA_CONFIG,
  onOllamaConfigChange,
  mlxConfig = DEFAULT_MLX_ASR_CONFIG,
  onMlxConfigChange,
  modelProgress,
  error,
  isWasmFallback = false,
  onUpdateItemQuality,
  onStart,
  onPause,
  onMoveItem,
  onReorder,
  onRemoveItem,
  onRetryItem,
  onClearFinished,
  onClearAll,
}: CaptionQueuePanelProps) {
  const [draggedVideoId, setDraggedVideoId] = useState<string | null>(null);
  const [dragOverVideoId, setDragOverVideoId] = useState<string | null>(null);
  const [ollamaOpen, setOllamaOpen] = useState(false);
  const [ollamaStatus, setOllamaStatus] = useState<OllamaConnectionStatus | null>(null);
  const [checkingOllama, setCheckingOllama] = useState(false);
  const [togglingOllama, setTogglingOllama] = useState<'starting' | 'stopping' | null>(null);
  const [ollamaActionError, setOllamaActionError] = useState<string | null>(null);

  const [mlxStatus, setMlxStatus] = useState<MlxAsrStatus | null>(null);
  const [checkingMlx, setCheckingMlx] = useState(false);
  const [togglingMlx, setTogglingMlx] = useState<'starting' | 'stopping' | null>(null);
  const [mlxActionError, setMlxActionError] = useState<string | null>(null);

  const hasOllamaQueueItem = queue.some((item) => item.translatorEngine === 'ollama');
  const hasMlxQueueItem = queue.some((item) => item.modelPreset === 'mlx-large-v3');
  const showLocalAiPanel = ollamaOpen || hasOllamaQueueItem || hasMlxQueueItem;

  const handleCheckOllama = useCallback(async () => {
    setCheckingOllama(true);
    try {
      const nextStatus = await checkOllamaConnection(ollamaConfig);
      setOllamaStatus(nextStatus);
    } finally {
      setCheckingOllama(false);
    }
  }, [ollamaConfig]);

  const handleCheckMlx = useCallback(async () => {
    setCheckingMlx(true);
    try {
      const nextStatus = await checkMlxAsrStatus(mlxConfig);
      setMlxStatus(nextStatus);
    } finally {
      setCheckingMlx(false);
    }
  }, [mlxConfig]);

  const handleStartOllama = useCallback(async () => {
    setTogglingOllama('starting');
    setOllamaActionError(null);
    try {
      const res = await startOllamaServer(ollamaConfig);
      if (!res.ok) {
        setOllamaActionError(res.error || 'Failed to start Ollama');
      }
      const nextStatus = await checkOllamaConnection(ollamaConfig);
      setOllamaStatus(nextStatus);
    } catch (err) {
      setOllamaActionError(err instanceof Error ? err.message : 'Failed to start Ollama');
    } finally {
      setTogglingOllama(null);
    }
  }, [ollamaConfig]);

  const handleStopOllama = useCallback(async () => {
    setTogglingOllama('stopping');
    setOllamaActionError(null);
    try {
      const res = await stopOllamaServer(ollamaConfig);
      if (!res.ok) {
        setOllamaActionError(res.error || 'Failed to stop Ollama');
      }
      const nextStatus = await checkOllamaConnection(ollamaConfig);
      setOllamaStatus(nextStatus);
    } catch (err) {
      setOllamaActionError(err instanceof Error ? err.message : 'Failed to stop Ollama');
    } finally {
      setTogglingOllama(null);
    }
  }, [ollamaConfig]);

  const handleStartMlx = useCallback(async () => {
    setTogglingMlx('starting');
    setMlxActionError(null);
    try {
      const res = await startMlxAsrServer(mlxConfig);
      if (!res.ok) {
        setMlxActionError(res.error || 'Failed to start MLX ASR');
      }
      const nextStatus = await checkMlxAsrStatus(mlxConfig);
      setMlxStatus(nextStatus);
    } catch (err) {
      setMlxActionError(err instanceof Error ? err.message : 'Failed to start MLX ASR');
    } finally {
      setTogglingMlx(null);
    }
  }, [mlxConfig]);

  const handleStopMlx = useCallback(async () => {
    setTogglingMlx('stopping');
    setMlxActionError(null);
    try {
      const res = await stopMlxAsrServer(mlxConfig);
      if (!res.ok) {
        setMlxActionError(res.error || 'Failed to stop MLX ASR');
      }
      const nextStatus = await checkMlxAsrStatus(mlxConfig);
      setMlxStatus(nextStatus);
    } catch (err) {
      setMlxActionError(err instanceof Error ? err.message : 'Failed to stop MLX ASR');
    } finally {
      setTogglingMlx(null);
    }
  }, [mlxConfig]);

  useEffect(() => {
    if (isOpen && showLocalAiPanel) {
      void handleCheckOllama();
      void handleCheckMlx();
    }
  }, [handleCheckMlx, handleCheckOllama, isOpen, showLocalAiPanel]);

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
              {isRunning && activeItem?.modelPreset && (
                <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-medium text-neutral-300">
                  {activeItem.modelPreset}
                </span>
              )}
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
              <button
                type="button"
                onClick={() => setOllamaOpen((prev) => !prev)}
                title="Manage Local AI servers (MLX Whisper Large-v3 & Ollama)"
                className={`flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] transition ${
                  showLocalAiPanel
                    ? 'bg-white/15 text-neutral-100'
                    : 'text-neutral-400 hover:bg-white/10 hover:text-neutral-200'
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    ollamaStatus?.ok || mlxStatus?.ok ? 'bg-emerald-400' : 'bg-neutral-500'
                  }`}
                />
                <span>Local AI</span>
              </button>
            </div>
          </div>

          {showLocalAiPanel && (
            <div className="flex flex-col gap-2 border-b border-base-800 bg-base-950/70 px-3.5 py-2 text-[11px]">
              {/* MLX Whisper Large-v3 + Demucs section */}
              <div className="flex flex-col gap-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 font-medium text-neutral-200">
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        mlxStatus?.ok ? 'bg-emerald-400' : 'bg-neutral-500'
                      }`}
                    />
                    <span>
                      MLX ASR (large-v3)
                      {mlxStatus?.ok
                        ? mlxStatus.whisperLoaded
                          ? ' · Ready'
                          : mlxStatus.loading
                            ? ' · Loading...'
                            : ' · Running'
                        : ' · Stopped'}
                    </span>
                  </span>
                  <div className="flex items-center gap-1">
                    {mlxStatus?.ok ? (
                      <button
                        type="button"
                        disabled={togglingMlx !== null || checkingMlx}
                        onClick={() => void handleStopMlx()}
                        className="rounded bg-red-500/20 px-2 py-0.5 text-[10px] font-medium text-red-200 transition hover:bg-red-500/30 disabled:opacity-50"
                      >
                        {togglingMlx === 'stopping' ? 'Stopping...' : 'Stop'}
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={togglingMlx !== null || checkingMlx}
                        onClick={() => void handleStartMlx()}
                        className="rounded bg-emerald-500/20 px-2 py-0.5 text-[10px] font-medium text-emerald-200 transition hover:bg-emerald-500/30 disabled:opacity-50"
                      >
                        {togglingMlx === 'starting' ? 'Starting...' : 'Start'}
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={checkingMlx || togglingMlx !== null}
                      onClick={() => void handleCheckMlx()}
                      className="rounded bg-white/10 px-2 py-0.5 text-[10px] text-neutral-200 transition hover:bg-white/20 disabled:opacity-50"
                    >
                      {checkingMlx ? '...' : 'Refresh'}
                    </button>
                  </div>
                </div>

                {onMlxConfigChange && (
                  <div className="flex items-center justify-between gap-2">
                    <label className="flex cursor-pointer items-center gap-1.5 text-[10px] text-neutral-300">
                      <input
                        type="checkbox"
                        checked={mlxConfig.vocalSeparation}
                        onChange={(e) =>
                          onMlxConfigChange({
                            ...mlxConfig,
                            vocalSeparation: e.target.checked,
                          })
                        }
                        className="h-3 w-3 accent-emerald-400"
                      />
                      <span>Tách giọng Demucs (lọc tiếng ồn)</span>
                    </label>
                    <select
                      aria-label="MLX source audio language"
                      value={mlxConfig.language}
                      onChange={(e) =>
                        onMlxConfigChange({
                          ...mlxConfig,
                          language: e.target.value,
                        })
                      }
                      className="rounded border border-white/10 bg-neutral-900 px-1.5 py-0.5 text-[10px] text-neutral-200 outline-none focus:border-emerald-400/50"
                    >
                      <option value="auto">Auto (Đa ngôn ngữ)</option>
                      <option value="en">English</option>
                      <option value="ja">Japanese</option>
                      <option value="ko">Korean</option>
                      <option value="zh">Chinese</option>
                      <option value="fr">French</option>
                      <option value="vi">Vietnamese</option>
                    </select>
                  </div>
                )}

                {mlxActionError && (
                  <p className="text-[10px] leading-snug text-red-300">{mlxActionError}</p>
                )}
              </div>

              <div className="border-t border-white/5 pt-1.5" />

              {/* Ollama Local section */}
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 font-medium text-neutral-200">
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      ollamaStatus?.ok && ollamaStatus.resolvedModel
                        ? 'bg-emerald-400'
                        : ollamaStatus?.ok
                          ? 'bg-amber-400'
                          : 'bg-neutral-500'
                    }`}
                  />
                  <span>
                    Ollama Local
                    {ollamaStatus?.ok
                      ? ollamaStatus.resolvedModel
                        ? ` · ${ollamaStatus.resolvedModel}`
                        : ' · Running'
                      : ' · Stopped'}
                  </span>
                </span>
                <div className="flex items-center gap-1">
                  {ollamaStatus?.ok ? (
                    <button
                      type="button"
                      disabled={togglingOllama !== null || checkingOllama}
                      onClick={() => void handleStopOllama()}
                      className="rounded bg-red-500/20 px-2 py-0.5 text-[10px] font-medium text-red-200 transition hover:bg-red-500/30 disabled:opacity-50"
                    >
                      {togglingOllama === 'stopping' ? 'Stopping...' : 'Stop'}
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={togglingOllama !== null || checkingOllama}
                      onClick={() => void handleStartOllama()}
                      className="rounded bg-emerald-500/20 px-2 py-0.5 text-[10px] font-medium text-emerald-200 transition hover:bg-emerald-500/30 disabled:opacity-50"
                    >
                      {togglingOllama === 'starting' ? 'Starting...' : 'Start'}
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={checkingOllama || togglingOllama !== null}
                    onClick={() => void handleCheckOllama()}
                    className="rounded bg-white/10 px-2 py-0.5 text-[10px] text-neutral-200 transition hover:bg-white/20 disabled:opacity-50"
                  >
                    {checkingOllama ? '...' : 'Refresh'}
                  </button>
                </div>
              </div>

              {onOllamaConfigChange && (
                <div className="grid grid-cols-2 gap-1.5">
                  <input
                    type="url"
                    aria-label="Local Ollama URL"
                    value={ollamaConfig.url}
                    onChange={(e) =>
                      onOllamaConfigChange({
                        ...ollamaConfig,
                        url: e.target.value,
                      })
                    }
                    onBlur={(e) =>
                      onOllamaConfigChange({
                        ...ollamaConfig,
                        url: normalizeOllamaUrl(e.target.value),
                      })
                    }
                    placeholder="http://127.0.0.1:11434"
                    className="rounded border border-white/10 bg-neutral-900 px-2 py-1 text-[10px] text-neutral-200 outline-none focus:border-emerald-400/50"
                  />
                  <select
                    aria-label="Ollama translation model"
                    value={ollamaConfig.model}
                    onChange={(e) =>
                      onOllamaConfigChange({
                        ...ollamaConfig,
                        model: e.target.value,
                      })
                    }
                    className="rounded border border-white/10 bg-neutral-900 px-2 py-1 text-[10px] text-neutral-200 outline-none focus:border-emerald-400/50"
                  >
                    <option value="auto">Auto (best installed)</option>
                    {ollamaConfig.model !== 'auto' &&
                      !ollamaStatus?.models.some((m) => m.name === ollamaConfig.model) && (
                        <option value={ollamaConfig.model}>{ollamaConfig.model}</option>
                      )}
                    {ollamaStatus?.models
                      .filter((m) => !/embed/i.test(m.name))
                      .map((m) => (
                        <option key={m.name} value={m.name}>
                          {m.name}
                        </option>
                      ))}
                  </select>
                </div>
              )}

              {ollamaActionError && (
                <p className="text-[10px] leading-snug text-red-300">{ollamaActionError}</p>
              )}

              {ollamaStatus && !ollamaStatus.ok && !ollamaActionError && (
                <p className="text-[10px] leading-snug text-neutral-400">
                  Ollama đang tắt. Bấm <span className="font-medium text-emerald-300">Start</span>{' '}
                  để bật khi cần dịch, hoặc <span className="font-medium text-red-300">Stop</span>{' '}
                  để giải phóng RAM.
                </p>
              )}
              {ollamaStatus?.ok && !ollamaStatus.resolvedModel && (
                <p className="text-[10px] leading-snug text-amber-300/90">
                  Chưa có model dịch. Chạy{' '}
                  <code className="rounded bg-white/10 px-1 text-neutral-100">
                    ollama pull gemma3:4b
                  </code>{' '}
                  hoặc{' '}
                  <code className="rounded bg-white/10 px-1 text-neutral-100">
                    ollama pull translategemma:4b
                  </code>
                </p>
              )}
            </div>
          )}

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
                            <span
                              className="line-clamp-2 break-words text-red-300"
                              title={item.error}
                            >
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
                                        {p.label} (
                                        {p.modelPreset === 'mlx-large-v3'
                                          ? 'mlx-v3 + Demucs'
                                          : `${p.modelPreset === 'large-v3-turbo' ? 'turbo' : p.modelPreset} · ${p.numBeams}x`}
                                        ){alreadyDone ? ' ✓ Saved' : ''}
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

      {/* Pinned bottom-right Sub Queue pill */}
      <div
        className={`flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs shadow-card backdrop-blur-md transition ${
          isRunning || waitingCount > 0 || error
            ? 'border-base-700 bg-neutral-900/95'
            : 'border-base-700 bg-base-900/90 hover:border-neutral-500'
        }`}
      >
        <button
          type="button"
          onClick={() => onOpenChange(!isOpen)}
          title="Manage subtitle generation queue & order"
          className="flex items-center gap-2 text-neutral-100 transition hover:text-white"
        >
          {isRunning ? (
            <span className="h-2.5 w-2.5 animate-spin rounded-full border-2 border-emerald-400/40 border-t-emerald-300" />
          ) : (
            <span
              className={`h-2 w-2 rounded-full ${
                error
                  ? 'bg-red-400'
                  : waitingCount > 0
                    ? 'bg-amber-400'
                    : doneCount > 0
                      ? 'bg-emerald-400'
                      : 'bg-neutral-500'
              }`}
            />
          )}
          <span className="max-w-[220px] truncate tabular-nums font-medium">
            {modelProgress
              ? `Loading AI (${modelProgress.stage === 'asr' ? activePreset : 'EN→VI'}) ${modelProgress.progress}%`
              : activeItem
                ? `${activeItem.name} (${activeItem.progressPct}%)`
                : waitingCount > 0
                  ? `Sub Queue · ${waitingCount} waiting`
                  : queue.length > 0
                    ? `Sub Queue · ${doneCount} done`
                    : 'Sub Queue (0)'}
          </span>
        </button>

        {queue.length > 0 && (
          <>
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
          </>
        )}
      </div>
    </div>
  );
}
