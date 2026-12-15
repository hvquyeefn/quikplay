import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { VideoAudioExtractor } from '../services/audioExtractor';
import { captionWorkerClient } from '../services/captionWorkerClient';
import { captionStore } from '../services/indexedDb';
import { saveSyncedPref, subscribeRemoteDbUpdate } from '../services/sharedDbSync';
import type {
  CaptionBeamSize,
  CaptionCue,
  CaptionGenerationConfig,
  CaptionModelProgress,
  CaptionQueueItem,
  CaptionRecord,
  CaptionWindow,
  FolderPreloadState,
  TranslatorEngine,
  VideoCaptionSummary,
  WhisperModelPreset,
} from '../types/captions';
import type { LibraryVideo } from '../types/video';
import {
  PRELOAD_MAX_CHUNK_SEC,
  computeTotalCoveredSeconds,
  findNextUncoveredRange,
  isRangeCovered,
  isRecordComplete,
  mergeCues,
  mergeWindows,
} from '../utils/captions';

const CAPTION_QUEUE_KEY = 'lvp:caption-queue';

interface PersistedQueuePayload {
  items: CaptionQueueItem[];
  shouldRun: boolean;
}

function isValidWhisperPreset(val: unknown): val is WhisperModelPreset {
  return (
    val === 'tiny.en' ||
    val === 'base.en' ||
    val === 'small.en' ||
    val === 'distil-small.en' ||
    val === 'large-v3-turbo'
  );
}

function isValidBeamSize(val: unknown): val is CaptionBeamSize {
  return val === 1 || val === 2 || val === 4;
}

function isValidTranslatorEngine(val: unknown): val is TranslatorEngine {
  return val === 'opus-mt' || val === 'nllb-600m' || val === 'qwen-0.5b' || val === 'qwen-1.5b';
}

function normalizeRestoredItems(rawItems: unknown): CaptionQueueItem[] {
  if (!Array.isArray(rawItems)) return [];
  const valid: CaptionQueueItem[] = [];
  for (const item of rawItems) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Partial<CaptionQueueItem>;
    if (typeof obj.videoId !== 'string' || typeof obj.name !== 'string') continue;
    const status =
      obj.status === 'processing'
        ? 'waiting'
        : obj.status === 'waiting' || obj.status === 'done' || obj.status === 'error'
          ? obj.status
          : 'waiting';
    valid.push({
      videoId: obj.videoId,
      name: obj.name,
      relativePath: typeof obj.relativePath === 'string' ? obj.relativePath : obj.name,
      status,
      progressPct:
        typeof obj.progressPct === 'number' && Number.isFinite(obj.progressPct)
          ? Math.min(100, Math.max(0, obj.progressPct))
          : 0,
      ...(isValidWhisperPreset(obj.modelPreset) ? { modelPreset: obj.modelPreset } : {}),
      ...(isValidBeamSize(obj.numBeams) ? { numBeams: obj.numBeams } : {}),
      ...(isValidTranslatorEngine(obj.translatorEngine)
        ? { translatorEngine: obj.translatorEngine }
        : {}),
      ...(typeof obj.error === 'string' ? { error: obj.error } : {}),
    });
  }
  return valid;
}

function loadPersistedQueueState(): PersistedQueuePayload {
  try {
    const raw = localStorage.getItem(CAPTION_QUEUE_KEY);
    if (!raw) return { items: [], shouldRun: false };
    const parsed = JSON.parse(raw) as Partial<PersistedQueuePayload>;
    const items = normalizeRestoredItems(parsed?.items);
    const hasWaiting = items.some((item) => item.status === 'waiting');
    return {
      items,
      shouldRun: Boolean(parsed?.shouldRun && hasWaiting),
    };
  } catch {
    return { items: [], shouldRun: false };
  }
}

interface UseFolderCaptionPreloaderOptions {
  videos: LibraryVideo[];
  allVideos: LibraryVideo[];
  isScanning: boolean;
  modelPreset: WhisperModelPreset;
  numBeams?: CaptionBeamSize;
  translatorEngine?: TranslatorEngine;
  onDurationKnown?: (videoId: string, duration: number) => void;
}

export function useFolderCaptionPreloader({
  videos,
  allVideos,
  isScanning,
  modelPreset,
  numBeams,
  translatorEngine = 'opus-mt',
  onDurationKnown,
}: UseFolderCaptionPreloaderOptions) {
  const initialQueueStateRef = useRef<PersistedQueuePayload | null>(null);
  if (initialQueueStateRef.current === null) {
    initialQueueStateRef.current = loadPersistedQueueState();
  }

  const [summaries, setSummaries] = useState<Record<string, VideoCaptionSummary>>({});
  const [queue, setQueue] = useState<CaptionQueueItem[]>(
    () => initialQueueStateRef.current?.items ?? [],
  );
  const [isQueueRunning, setIsQueueRunning] = useState(false);
  const [queueError, setQueueError] = useState<string | null>(null);
  const [modelProgress, setModelProgress] = useState<CaptionModelProgress | null>(null);
  const [asrBackend, setAsrBackend] = useState<'webgpu' | 'wasm' | null>(() =>
    captionWorkerClient.getBackend(),
  );
  const [translatorBackend, setTranslatorBackend] = useState<'webgpu' | 'wasm' | null>(() =>
    captionWorkerClient.getTranslatorBackend(),
  );

  const queueRef = useRef<CaptionQueueItem[]>(queue);
  queueRef.current = queue;
  const isQueueRunningRef = useRef(false);
  isQueueRunningRef.current = isQueueRunning;
  const loopActiveRef = useRef(false);
  const abortControllerRef = useRef<AbortController | null>(null);
  const removedWhileProcessingRef = useRef<Set<string>>(new Set());
  const pendingAutoResumeRef = useRef(Boolean(initialQueueStateRef.current?.shouldRun));
  const mountedRef = useRef(false);
  const skipNextQueueSyncRef = useRef(false);
  const lastLocalQueueMutationAtRef = useRef(0);

  const modelPresetRef = useRef(modelPreset);
  modelPresetRef.current = modelPreset;
  const numBeamsRef = useRef(numBeams);
  numBeamsRef.current = numBeams;
  const translatorEngineRef = useRef<TranslatorEngine>(translatorEngine);
  translatorEngineRef.current = translatorEngine;
  const videosRef = useRef(videos);
  videosRef.current = videos;
  const allVideosRef = useRef(allVideos);
  allVideosRef.current = allVideos;
  const onDurationKnownRef = useRef(onDurationKnown);
  onDurationKnownRef.current = onDurationKnown;

  const updateQueue = useCallback(
    (
      updater: (prev: CaptionQueueItem[]) => CaptionQueueItem[],
      options: { fromRemote?: boolean } = {},
    ) => {
      if (!options.fromRemote) {
        lastLocalQueueMutationAtRef.current = Date.now();
      }
      setQueue((prev) => {
        const next = updater(prev);
        queueRef.current = next;
        return next;
      });
    },
    [],
  );

  // Persist queue + running intent across F5 reloads and across ports.
  useEffect(() => {
    if (!mountedRef.current || skipNextQueueSyncRef.current) return;
    const payload: PersistedQueuePayload = {
      items: queue,
      shouldRun: isQueueRunning,
    };
    saveSyncedPref(CAPTION_QUEUE_KEY, JSON.stringify(payload));
  }, [queue, isQueueRunning]);

  useEffect(() => {
    skipNextQueueSyncRef.current = false;
  }, [queue, isQueueRunning]);

  useEffect(() => {
    mountedRef.current = true;
  }, []);

  // Pull queue updates synced from another port only when lv:caption-queue actually changed remotely.
  useEffect(() => {
    return subscribeRemoteDbUpdate((info) => {
      if (loopActiveRef.current) return;
      if (!info.changedPrefKeys.has(CAPTION_QUEUE_KEY)) return;
      if (Date.now() - lastLocalQueueMutationAtRef.current < 1000) return;

      const remoteState = loadPersistedQueueState();
      if (JSON.stringify(remoteState.items) === JSON.stringify(queueRef.current)) {
        return;
      }
      skipNextQueueSyncRef.current = true;
      updateQueue(() => remoteState.items, { fromRemote: true });
    });
  }, [updateQueue]);

  const refreshSummaries = useCallback(async () => {
    try {
      const allRecords = await captionStore.getAll();
      const byId = new Map<string, CaptionRecord>();
      for (const rec of allRecords) {
        byId.set(rec.videoId, rec);
      }

      const next: Record<string, VideoCaptionSummary> = {};
      for (const v of allVideosRef.current) {
        const rec = byId.get(v.id);
        if (!rec) continue;
        const knownDuration = v.duration ?? rec.duration ?? null;
        const isTargetPreset = rec.modelPreset === modelPresetRef.current;
        const recordCompleted = isRecordComplete(rec, knownDuration);
        next[v.id] = {
          videoId: v.id,
          cuesCount: rec.cues.length,
          processedSeconds: computeTotalCoveredSeconds(rec.processedWindows),
          duration: knownDuration,
          completed: isTargetPreset && recordCompleted,
          recordCompleted,
          modelPreset: rec.modelPreset,
          isTargetPreset,
        };
      }
      setSummaries(next);
    } catch {
      // ignore cache read errors
    }
  }, []);

  useEffect(() => {
    void refreshSummaries();
  }, [allVideos, modelPreset, refreshSummaries]);

  useEffect(() => {
    const unsubCache = captionWorkerClient.subscribeCacheUpdated(() => {
      void refreshSummaries();
    });
    const unsubProgress = captionWorkerClient.subscribeProgress((prog) => {
      if (loopActiveRef.current) {
        setModelProgress(prog);
      } else if (!prog) {
        setModelProgress(null);
      }
    });
    const unsubState = captionWorkerClient.subscribeState((state) => {
      if (state.backend) setAsrBackend(state.backend);
      if (state.translatorBackend) setTranslatorBackend(state.translatorBackend);
    });
    return () => {
      unsubCache();
      unsubProgress();
      unsubState();
    };
  }, [refreshSummaries]);

  const pauseQueue = useCallback(() => {
    pendingAutoResumeRef.current = false;
    isQueueRunningRef.current = false;
    setIsQueueRunning(false);
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    captionWorkerClient.cancelLowPriority();
    setModelProgress(null);

    updateQueue((prev) =>
      prev.map((item) =>
        item.status === 'processing' ? { ...item, status: 'waiting' } : item,
      ),
    );
  }, [updateQueue]);

  useEffect(() => {
    return () => {
      isQueueRunningRef.current = false;
      abortControllerRef.current?.abort();
      captionWorkerClient.cancelLowPriority();
    };
  }, []);

  const runQueueLoop = useCallback(async () => {
    if (loopActiveRef.current) return;
    loopActiveRef.current = true;
    setQueueError(null);

    try {
      while (isQueueRunningRef.current) {
        const nextItem = queueRef.current.find((item) => item.status === 'waiting');
        if (!nextItem) {
          isQueueRunningRef.current = false;
          setIsQueueRunning(false);
          break;
        }

        const liveVideo = allVideosRef.current.find((v) => v.id === nextItem.videoId);
        if (!liveVideo) {
          updateQueue((prev) => prev.filter((item) => item.videoId !== nextItem.videoId));
          continue;
        }

        const itemPreset = nextItem.modelPreset ?? modelPresetRef.current;
        const itemBeams = nextItem.numBeams ?? numBeamsRef.current ?? 4;
        const itemTranslator = nextItem.translatorEngine ?? translatorEngineRef.current;

        const itemController = new AbortController();
        abortControllerRef.current = itemController;
        removedWhileProcessingRef.current.delete(nextItem.videoId);

        updateQueue((prev) =>
          prev.map((item) =>
            item.videoId === nextItem.videoId
              ? {
                  ...item,
                  status: 'processing',
                  modelPreset: itemPreset,
                  numBeams: itemBeams,
                  translatorEngine: itemTranslator,
                  error: undefined,
                }
              : item,
          ),
        );

        let extractor: VideoAudioExtractor | null = null;
        let pendingTranslatePromise: Promise<void> = Promise.resolve();

        try {
          await captionWorkerClient.initModels(itemPreset, 'low', itemTranslator);
          if (itemController.signal.aborted || !isQueueRunningRef.current) {
            throw new DOMException('Aborted', 'AbortError');
          }

          const existing = await captionStore.get(liveVideo.id).catch(() => undefined);
          const matchingExisting =
            existing && existing.modelPreset === itemPreset ? existing : undefined;

          if (isRecordComplete(matchingExisting, liveVideo.duration)) {
            updateQueue((prev) =>
              prev.map((item) =>
                item.videoId === nextItem.videoId
                  ? { ...item, status: 'done', progressPct: 100 }
                  : item,
              ),
            );
            continue;
          }

          const file = await liveVideo.handle.getFile();
          if (itemController.signal.aborted || !isQueueRunningRef.current) {
            throw new DOMException('Aborted', 'AbortError');
          }

          extractor = new VideoAudioExtractor(file);
          let totalDuration = liveVideo.duration ?? matchingExisting?.duration ?? 0;
          if (!totalDuration || totalDuration <= 0) {
            totalDuration = await extractor.getDuration();
            if (totalDuration > 0) {
              onDurationKnownRef.current?.(liveVideo.id, totalDuration);
            }
          }

          if (itemController.signal.aborted || !isQueueRunningRef.current) {
            throw new DOMException('Aborted', 'AbortError');
          }

          if (!totalDuration || totalDuration <= 0) {
            updateQueue((prev) =>
              prev.map((item) =>
                item.videoId === nextItem.videoId
                  ? { ...item, status: 'done', progressPct: 100 }
                  : item,
              ),
            );
            continue;
          }

          let cues: CaptionCue[] = matchingExisting ? [...matchingExisting.cues] : [];
          let windows: CaptionWindow[] = matchingExisting
            ? [...matchingExisting.processedWindows]
            : [];
          let plannedWindows: CaptionWindow[] = [...windows];
          let cursor = 0;

          while (cursor < totalDuration - 0.05) {
            if (itemController.signal.aborted || !isQueueRunningRef.current) {
              throw new DOMException('Aborted', 'AbortError');
            }

            const nextRange = findNextUncoveredRange(
              plannedWindows,
              cursor,
              totalDuration,
              PRELOAD_MAX_CHUNK_SEC,
            );
            if (!nextRange) break;

            const segStart = nextRange.start;
            const chunkEnd = nextRange.end;

            const extracted = await extractor.extractChunk(segStart, chunkEnd);
            if (itemController.signal.aborted || !isQueueRunningRef.current) {
              throw new DOMException('Aborted', 'AbortError');
            }

            if (extracted.hasSpeechEnergy && extracted.audio.length > 0) {
              // Step A: Run Silero VAD + Whisper ASR on asrWorker with smart boundary splitting.
              const asrResult = await captionWorkerClient.transcribeChunk({
                priority: 'low',
                modelPreset: itemPreset,
                numBeams: itemBeams,
                chunkStartSec: segStart,
                chunkEndSec: chunkEnd,
                allowSmartSplit: nextRange.canSplit,
                audio: extracted.audio,
                signal: itemController.signal,
              });

              const segEnd = Math.min(
                chunkEnd,
                Math.max(segStart + 1, asrResult.effectiveEndSec),
              );
              cursor = segEnd;
              plannedWindows = mergeWindows([...plannedWindows, { start: segStart, end: segEnd }]);
              const segPct = Math.min(100, Math.round((segEnd / totalDuration) * 100));

              // Step B: Ensure previous chunk's translation & persistence completed in order.
              await pendingTranslatePromise;
              if (itemController.signal.aborted || !isQueueRunningRef.current) {
                throw new DOMException('Aborted', 'AbortError');
              }

              // Step C: Dispatch translation to translatorWorker WITHOUT blocking next Whisper ASR chunk!
              pendingTranslatePromise = (async () => {
                const contextBefore = cues
                  .filter((c) => c.end <= segStart + 0.2)
                  .slice(-3)
                  .map((c) => c.en);
                const incomingCues =
                  asrResult.segments.length > 0
                    ? await captionWorkerClient.translateSegments({
                        priority: 'low',
                        translatorEngine: itemTranslator,
                        chunkStartSec: segStart,
                        segments: asrResult.segments,
                        contextBefore,
                        signal: itemController.signal,
                      })
                    : [];

                if (itemController.signal.aborted) return;

                cues = mergeCues(cues, incomingCues, segStart, segEnd);
                windows = mergeWindows([...windows, { start: segStart, end: segEnd }]);
                const isNowDone = isRangeCovered(windows, 0, Math.max(0, totalDuration - 0.5));

                await captionStore
                  .put({
                    videoId: liveVideo.id,
                    modelPreset: itemPreset,
                    cues,
                    processedWindows: windows,
                    duration: totalDuration,
                    completed: isNowDone,
                    updatedAt: Date.now(),
                  })
                  .catch(() => {});

                captionWorkerClient.emitCacheUpdated(liveVideo.id);
                updateQueue((prev) =>
                  prev.map((item) =>
                    item.videoId === nextItem.videoId ? { ...item, progressPct: segPct } : item,
                  ),
                );
              })();
              // Prevent unhandledrejection warnings while outer loop awaits next ASR chunk.
              pendingTranslatePromise.catch(() => {});
            } else {
              const segEnd = chunkEnd;
              cursor = segEnd;
              plannedWindows = mergeWindows([...plannedWindows, { start: segStart, end: segEnd }]);
              const segPct = Math.min(100, Math.round((segEnd / totalDuration) * 100));

              await pendingTranslatePromise;
              if (itemController.signal.aborted || !isQueueRunningRef.current) {
                throw new DOMException('Aborted', 'AbortError');
              }

              windows = mergeWindows([...windows, { start: segStart, end: segEnd }]);
              const isNowDone = isRangeCovered(windows, 0, Math.max(0, totalDuration - 0.5));

              await captionStore
                .put({
                  videoId: liveVideo.id,
                  modelPreset: itemPreset,
                  cues,
                  processedWindows: windows,
                  duration: totalDuration,
                  completed: isNowDone,
                  updatedAt: Date.now(),
                })
                .catch(() => {});

              captionWorkerClient.emitCacheUpdated(liveVideo.id);
              updateQueue((prev) =>
                prev.map((item) =>
                  item.videoId === nextItem.videoId ? { ...item, progressPct: segPct } : item,
                ),
              );
            }
          }

          await pendingTranslatePromise;

          if (!itemController.signal.aborted) {
            updateQueue((prev) =>
              prev.map((item) =>
                item.videoId === nextItem.videoId
                  ? { ...item, status: 'done', progressPct: 100 }
                  : item,
              ),
            );
          }
        } catch (err) {
          await pendingTranslatePromise.catch(() => {});
          if (err instanceof DOMException && err.name === 'AbortError') {
            if (!removedWhileProcessingRef.current.has(nextItem.videoId)) {
              updateQueue((prev) =>
                prev.map((item) =>
                  item.videoId === nextItem.videoId && item.status === 'processing'
                    ? { ...item, status: 'waiting' }
                    : item,
                ),
              );
            }
            if (!isQueueRunningRef.current) {
              break;
            }
          } else {
            const msg = err instanceof Error ? err.message : 'Failed to generate subtitles.';
            updateQueue((prev) =>
              prev.map((item) =>
                item.videoId === nextItem.videoId
                  ? { ...item, status: 'error', error: msg }
                  : item,
              ),
            );
          }
        } finally {
          extractor?.dispose();
        }
      }
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        isQueueRunningRef.current = false;
        setIsQueueRunning(false);
        setQueueError(err instanceof Error ? err.message : 'Failed to initialize AI models.');
      }
    } finally {
      abortControllerRef.current = null;
      loopActiveRef.current = false;
      setModelProgress(null);
    }
  }, [updateQueue]);

  const startQueue = useCallback(() => {
    if (!queueRef.current.some((item) => item.status === 'waiting')) {
      return;
    }
    pendingAutoResumeRef.current = false;
    isQueueRunningRef.current = true;
    setIsQueueRunning(true);
    setQueueError(null);
    void runQueueLoop();
  }, [runQueueLoop]);

  // Once the initial folder scan finishes after F5 reload:
  // 1) Prune videos that no longer exist on disk.
  // 2) Auto-resume queue if it was actively running before F5.
  useEffect(() => {
    if (isScanning || allVideos.length === 0) return;

    const validIds = new Set(allVideos.map((v) => v.id));
    updateQueue((prev) => {
      let changed = false;
      const filtered = prev.filter((item) => {
        const keep = validIds.has(item.videoId);
        if (!keep) changed = true;
        return keep;
      });
      return changed ? filtered : prev;
    });

    if (pendingAutoResumeRef.current) {
      pendingAutoResumeRef.current = false;
      if (queueRef.current.some((item) => item.status === 'waiting')) {
        startQueue();
      }
    }
  }, [isScanning, allVideos, updateQueue, startQueue]);

  const enqueueVideos = useCallback(
    (
      targetVideos: LibraryVideo[],
      options: {
        autoStart?: boolean;
        moveToFront?: boolean;
        quality?: CaptionGenerationConfig;
      } = {},
    ) => {
      if (targetVideos.length === 0) return;
      const { autoStart = true, moveToFront = false, quality } = options;
      const targetQuality: CaptionGenerationConfig = quality ?? {
        modelPreset: modelPresetRef.current,
        numBeams: numBeamsRef.current ?? 4,
        translatorEngine: translatorEngineRef.current,
      };

      updateQueue((prev) => {
        const next = [...prev];
        for (const video of targetVideos) {
          const existingIdx = next.findIndex((item) => item.videoId === video.id);
          const summary = summaries[video.id];
          const initialPct =
            summary &&
            summary.modelPreset === targetQuality.modelPreset &&
            summary.duration &&
            summary.duration > 0
              ? Math.min(99, Math.round((summary.processedSeconds / summary.duration) * 100))
              : 0;

          if (existingIdx >= 0) {
            const existing = next[existingIdx];
            if (existing.status === 'processing') continue;

            const applyExplicitQuality = Boolean(quality);
            const resolvedPreset = applyExplicitQuality
              ? targetQuality.modelPreset
              : (existing.modelPreset ?? targetQuality.modelPreset);
            const resolvedBeams = applyExplicitQuality
              ? targetQuality.numBeams
              : (existing.numBeams ?? targetQuality.numBeams);
            const resolvedTranslator = applyExplicitQuality
              ? targetQuality.translatorEngine
              : (existing.translatorEngine ?? targetQuality.translatorEngine);
            const sameExistingPreset = resolvedPreset === existing.modelPreset;

            const updated: CaptionQueueItem =
              existing.status === 'done' || existing.status === 'error'
                ? {
                    ...existing,
                    status: 'waiting',
                    modelPreset: resolvedPreset,
                    numBeams: resolvedBeams,
                    translatorEngine: resolvedTranslator,
                    progressPct:
                      existing.status === 'done' || !sameExistingPreset
                        ? initialPct
                        : existing.progressPct,
                    error: undefined,
                  }
                : {
                    ...existing,
                    modelPreset: resolvedPreset,
                    numBeams: resolvedBeams,
                    translatorEngine: resolvedTranslator,
                    progressPct: sameExistingPreset ? existing.progressPct : initialPct,
                  };

            if (moveToFront) {
              next.splice(existingIdx, 1);
              const processingIdx = next.findIndex((item) => item.status === 'processing');
              const insertAt = processingIdx >= 0 ? processingIdx + 1 : 0;
              next.splice(insertAt, 0, updated);
            } else {
              next[existingIdx] = updated;
            }
          } else {
            const newItem: CaptionQueueItem = {
              videoId: video.id,
              name: video.name,
              relativePath: video.relativePath,
              status: 'waiting',
              progressPct: initialPct,
              modelPreset: targetQuality.modelPreset,
              numBeams: targetQuality.numBeams,
              translatorEngine: targetQuality.translatorEngine,
            };
            if (moveToFront) {
              const processingIdx = next.findIndex((item) => item.status === 'processing');
              const insertAt = processingIdx >= 0 ? processingIdx + 1 : 0;
              next.splice(insertAt, 0, newItem);
            } else {
              next.push(newItem);
            }
          }
        }
        return next;
      });

      if (autoStart) {
        pendingAutoResumeRef.current = false;
        isQueueRunningRef.current = true;
        setIsQueueRunning(true);
        setQueueError(null);
        void runQueueLoop();
      }
    },
    [runQueueLoop, summaries, updateQueue],
  );

  const enqueueVideo = useCallback(
    (
      video: LibraryVideo,
      options?: { autoStart?: boolean; moveToFront?: boolean; quality?: CaptionGenerationConfig },
    ) => {
      enqueueVideos([video], options);
    },
    [enqueueVideos],
  );

  const updateQueueItemQuality = useCallback(
    (videoId: string, quality: CaptionGenerationConfig) => {
      updateQueue((prev) =>
        prev.map((item) => {
          if (item.videoId !== videoId || item.status === 'processing') return item;
          const summary = summaries[videoId];
          const cachedPct =
            summary &&
            summary.modelPreset === quality.modelPreset &&
            summary.duration &&
            summary.duration > 0
              ? Math.min(99, Math.round((summary.processedSeconds / summary.duration) * 100))
              : 0;
          return {
            ...item,
            modelPreset: quality.modelPreset,
            numBeams: quality.numBeams,
            translatorEngine: quality.translatorEngine,
            ...(item.modelPreset !== quality.modelPreset ? { progressPct: cachedPct } : {}),
          };
        }),
      );
    },
    [summaries, updateQueue],
  );

  const enqueueFolder = useCallback(
    (quality?: CaptionGenerationConfig) => {
      const targetPreset = quality?.modelPreset ?? modelPresetRef.current;
      const uncached = videosRef.current.filter((v) => {
        const s = summaries[v.id];
        return !(s?.recordCompleted && s.modelPreset === targetPreset);
      });
      enqueueVideos(uncached, { autoStart: true, moveToFront: false, quality });
    },
    [enqueueVideos, summaries],
  );

  const removeFromQueue = useCallback(
    (videoId: string) => {
      const target = queueRef.current.find((item) => item.videoId === videoId);
      if (target?.status === 'processing') {
        removedWhileProcessingRef.current.add(videoId);
        abortControllerRef.current?.abort();
        captionWorkerClient.cancelLowPriority();
      }
      updateQueue((prev) => prev.filter((item) => item.videoId !== videoId));
    },
    [updateQueue],
  );

  const moveQueueItem = useCallback(
    (videoId: string, direction: 'up' | 'down' | 'top' | 'bottom') => {
      updateQueue((prev) => {
        const idx = prev.findIndex((item) => item.videoId === videoId);
        if (idx < 0 || prev[idx].status === 'processing') return prev;

        const processingIdx = prev.findIndex((item) => item.status === 'processing');
        const minTargetIdx = processingIdx >= 0 ? processingIdx + 1 : 0;
        const maxTargetIdx = prev.length - 1;

        let targetIdx = idx;
        if (direction === 'up') targetIdx = Math.max(minTargetIdx, idx - 1);
        else if (direction === 'down') targetIdx = Math.min(maxTargetIdx, idx + 1);
        else if (direction === 'top') targetIdx = minTargetIdx;
        else if (direction === 'bottom') targetIdx = maxTargetIdx;

        if (targetIdx === idx) return prev;
        const next = [...prev];
        const [moved] = next.splice(idx, 1);
        next.splice(targetIdx, 0, moved);
        return next;
      });
    },
    [updateQueue],
  );

  const reorderQueue = useCallback(
    (fromVideoId: string, toVideoId: string) => {
      if (fromVideoId === toVideoId) return;
      updateQueue((prev) => {
        const fromIdx = prev.findIndex((item) => item.videoId === fromVideoId);
        const toIdx = prev.findIndex((item) => item.videoId === toVideoId);
        if (fromIdx < 0 || toIdx < 0) return prev;
        if (prev[fromIdx].status === 'processing' || prev[toIdx].status === 'processing') {
          return prev;
        }
        const next = [...prev];
        const [moved] = next.splice(fromIdx, 1);
        next.splice(toIdx, 0, moved);
        return next;
      });
    },
    [updateQueue],
  );

  const retryQueueItem = useCallback(
    (videoId: string) => {
      const video = allVideosRef.current.find((v) => v.id === videoId);
      if (!video) return;
      enqueueVideos([video], { autoStart: true, moveToFront: false });
    },
    [enqueueVideos],
  );

  const clearFinishedFromQueue = useCallback(() => {
    updateQueue((prev) => prev.filter((item) => item.status !== 'done'));
  }, [updateQueue]);

  const clearQueue = useCallback(() => {
    pendingAutoResumeRef.current = false;
    isQueueRunningRef.current = false;
    setIsQueueRunning(false);
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    captionWorkerClient.cancelLowPriority();
    setModelProgress(null);
    setQueueError(null);
    updateQueue(() => []);
  }, [updateQueue]);

  const deleteCaptionsForVideo = useCallback(
    async (videoId: string) => {
      removeFromQueue(videoId);
      await captionStore.delete(videoId).catch(() => {});
      captionWorkerClient.emitCacheUpdated(videoId);
    },
    [removeFromQueue],
  );

  const resetCaptionsForVideo = useCallback(
    async (video: LibraryVideo, options: { enqueue?: boolean } = {}) => {
      const { enqueue = true } = options;
      await deleteCaptionsForVideo(video.id);
      if (enqueue) {
        enqueueVideos([video], { autoStart: true, moveToFront: true });
      }
    },
    [deleteCaptionsForVideo, enqueueVideos],
  );

  const readyVideosCount = useMemo(() => {
    let count = 0;
    for (const v of videos) {
      if (summaries[v.id]?.completed) count += 1;
    }
    return count;
  }, [videos, summaries]);

  const queuePositionMap = useMemo(() => {
    const map: Record<string, { position: number; status: CaptionQueueItem['status']; progressPct: number }> = {};
    let waitingPos = 1;
    for (const item of queue) {
      if (item.status === 'processing') {
        map[item.videoId] = { position: 0, status: item.status, progressPct: item.progressPct };
      } else if (item.status === 'waiting') {
        map[item.videoId] = {
          position: waitingPos++,
          status: item.status,
          progressPct: item.progressPct,
        };
      }
    }
    return map;
  }, [queue]);

  const preloadState: FolderPreloadState = useMemo(() => {
    const active = queue.find((item) => item.status === 'processing') ?? null;
    const doneCount = queue.filter((item) => item.status === 'done').length;
    return {
      isRunning: isQueueRunning,
      totalVideos: queue.length,
      completedVideos: doneCount,
      currentVideoId: active?.videoId ?? null,
      currentVideoName: active?.name ?? null,
      currentVideoPct: active?.progressPct ?? 0,
      error: queueError,
    };
  }, [isQueueRunning, queue, queueError]);

  const isWasmFallback = asrBackend === 'wasm' || translatorBackend === 'wasm';

  return {
    summaries,
    readyVideosCount,
    queue,
    queuePositionMap,
    isQueueRunning,
    preloadState,
    modelProgress,
    isWasmFallback,
    preloadFolder: enqueueFolder,
    preloadSingleVideo: enqueueVideo,
    enqueueVideo,
    enqueueFolder,
    updateQueueItemQuality,
    removeFromQueue,
    moveQueueItem,
    reorderQueue,
    retryQueueItem,
    startQueue,
    pauseQueue,
    stopPreload: pauseQueue,
    clearFinishedFromQueue,
    clearQueue,
    deleteCaptionsForVideo,
    resetCaptionsForVideo,
  };
}
