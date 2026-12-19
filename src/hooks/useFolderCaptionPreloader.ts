import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  VideoAudioExtractor,
  trimChunkAtNaturalPause,
  type AudioExtractOptions,
  type ExtractedAudioChunk,
} from '../services/audioExtractor';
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
  CaptionTrack,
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
  mergeCues,
  mergeWindows,
} from '../utils/captions';
import {
  getCaptionTrackId,
  hasPendingTranslations,
  isTrackAsrComplete,
  isTrackComplete,
  normalizeCaptionRecordTracks,
  removeTrackFromRecord,
  resolveActiveCaptionTrack,
  selectActiveTrackInRecord,
  summarizeCaptionTracks,
  upsertTrackIntoRecord,
} from '../utils/captionTracks';

const CAPTION_QUEUE_KEY = 'lvp:caption-queue';
const CAPTION_THROUGHPUT_KEY = 'lvp:caption-throughput';

function loadThroughputRate(): number | null {
  try {
    const raw = localStorage.getItem(CAPTION_THROUGHPUT_KEY);
    if (!raw) return null;
    const val = Number(raw);
    return Number.isFinite(val) && val >= 0.02 && val <= 8 ? val : null;
  } catch {
    return null;
  }
}

function saveThroughputRate(rate: number): void {
  try {
    localStorage.setItem(CAPTION_THROUGHPUT_KEY, rate.toFixed(4));
  } catch {
    // ignore
  }
}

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
    val === 'large-v3-turbo' ||
    val === 'mlx-large-v3'
  );
}

function isValidBeamSize(val: unknown): val is CaptionBeamSize {
  return val === 1 || val === 2 || val === 4;
}

function isValidTranslatorEngine(val: unknown): val is TranslatorEngine {
  return (
    val === 'opus-mt' ||
    val === 'nllb-600m' ||
    val === 'qwen-0.5b' ||
    val === 'qwen-1.5b' ||
    val === 'gemma-3-1b' ||
    val === 'ollama'
  );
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
      modelPreset: 'mlx-large-v3',
      numBeams: 1,
      translatorEngine: 'ollama',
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
  allVideos: LibraryVideo[];
  isScanning: boolean;
  modelPreset: WhisperModelPreset;
  numBeams?: CaptionBeamSize;
  translatorEngine?: TranslatorEngine;
  onDurationKnown?: (videoId: string, duration: number) => void;
}

export function useFolderCaptionPreloader({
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
  const [throughputRate, setThroughputRate] = useState<number | null>(() => loadThroughputRate());
  const [activeEtaSeconds, setActiveEtaSeconds] = useState<number | null>(null);
  const throughputRateRef = useRef<number | null>(throughputRate);
  throughputRateRef.current = throughputRate;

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

  const buildSummary = useCallback(
    (
      v: LibraryVideo,
      rec: CaptionRecord,
      targetTrackId: string,
    ): VideoCaptionSummary => {
      const knownDuration = v.duration ?? rec.duration ?? null;
      const trackSummaries = summarizeCaptionTracks(rec, knownDuration);
      const activeTrack = resolveActiveCaptionTrack(rec);
      const activeSummary = activeTrack
        ? trackSummaries.find((t) => t.trackId === activeTrack.trackId)
        : undefined;
      const targetTrack = trackSummaries.find((t) => t.trackId === targetTrackId);
      const matchingAnyPreset = trackSummaries.find(
        (t) => t.modelPreset === modelPresetRef.current,
      );
      const primaryTrack = targetTrack ?? activeSummary ?? trackSummaries[0];

      return {
        videoId: v.id,
        cuesCount: activeTrack ? activeTrack.cues.length : (rec.cues?.length ?? 0),
        processedSeconds: primaryTrack?.processedSeconds ?? 0,
        duration: knownDuration,
        completed: Boolean(targetTrack?.completed),
        recordCompleted: trackSummaries.some((t) => t.completed),
        modelPreset: activeTrack?.modelPreset ?? rec.modelPreset,
        isTargetPreset: Boolean(targetTrack ?? matchingAnyPreset),
        activeTrackId: activeTrack?.trackId,
        tracks: trackSummaries,
      };
    },
    [],
  );

  const refreshSummaries = useCallback(async () => {
    try {
      const allRecords = await captionStore.getAll();
      const byId = new Map<string, CaptionRecord>();
      for (const rec of allRecords) {
        byId.set(rec.videoId, rec);
      }

      const targetTrackId = getCaptionTrackId({
        modelPreset: modelPresetRef.current,
        numBeams: numBeamsRef.current,
        translatorEngine: translatorEngineRef.current,
      });

      const next: Record<string, VideoCaptionSummary> = {};
      for (const v of allVideosRef.current) {
        const rec = byId.get(v.id);
        if (!rec) continue;
        next[v.id] = buildSummary(v, rec, targetTrackId);
      }
      setSummaries(next);
    } catch {
      // ignore cache read errors
    }
  }, [buildSummary]);

  const refreshSummaryForVideo = useCallback(
    async (videoId: string) => {
      try {
        const v = allVideosRef.current.find((item) => item.id === videoId);
        if (!v) return;
        const rec = await captionStore.get(videoId);
        const targetTrackId = getCaptionTrackId({
          modelPreset: modelPresetRef.current,
          numBeams: numBeamsRef.current,
          translatorEngine: translatorEngineRef.current,
        });
        setSummaries((prev) => {
          if (!rec) {
            if (!prev[videoId]) return prev;
            const next = { ...prev };
            delete next[videoId];
            return next;
          }
          return {
            ...prev,
            [videoId]: buildSummary(v, rec, targetTrackId),
          };
        });
      } catch {
        // ignore cache read errors
      }
    },
    [buildSummary],
  );

  useEffect(() => {
    void refreshSummaries();
  }, [allVideos, modelPreset, numBeams, translatorEngine, refreshSummaries]);

  useEffect(() => {
    const unsubCache = captionWorkerClient.subscribeCacheUpdated((updatedVideoId) => {
      void refreshSummaryForVideo(updatedVideoId);
    });
    const unsubProgress = captionWorkerClient.subscribeProgress((prog) => {
      if (loopActiveRef.current) {
        setModelProgress(prog);
      } else if (!prog) {
        setModelProgress(null);
      }
    });
    return () => {
      unsubCache();
      unsubProgress();
    };
  }, [refreshSummaryForVideo]);

  // Smooth 1s countdown between 30s chunks while active generation is running.
  useEffect(() => {
    if (!isQueueRunning || activeEtaSeconds === null || activeEtaSeconds <= 1) return;
    const timer = window.setInterval(() => {
      setActiveEtaSeconds((prev) => (prev !== null && prev > 1 ? prev - 1 : prev));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isQueueRunning, activeEtaSeconds !== null && activeEtaSeconds > 1]);

  const pauseQueue = useCallback(() => {
    pendingAutoResumeRef.current = false;
    isQueueRunningRef.current = false;
    setIsQueueRunning(false);
    setActiveEtaSeconds(null);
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
        const itemTrackId = getCaptionTrackId({
          modelPreset: itemPreset,
          numBeams: itemBeams,
          translatorEngine: itemTranslator,
        });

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
        let flushPendingSilentOnAbort: (() => Promise<void>) | null = null;

        try {
          const existing = await captionStore.get(liveVideo.id).catch(() => undefined);
          const matchingTrack = normalizeCaptionRecordTracks(existing)[itemTrackId];

          if (matchingTrack && isTrackComplete(matchingTrack, liveVideo.duration ?? null)) {
            updateQueue((prev) =>
              prev.map((item) =>
                item.videoId === nextItem.videoId
                  ? { ...item, status: 'done', progressPct: 100, phase: undefined }
                  : item,
              ),
            );
            continue;
          }

          let totalDuration = liveVideo.duration ?? matchingTrack?.duration ?? existing?.duration ?? 0;
          const asrAlreadyDone = matchingTrack
            ? isTrackAsrComplete(matchingTrack, totalDuration || null)
            : false;

          if (!totalDuration || totalDuration <= 0 || !asrAlreadyDone) {
            if (!liveVideo.handle) {
              throw new Error('Subtitle generation requires opening this folder on your MacBook.');
            }
            const file = await liveVideo.handle.getFile();
            if (itemController.signal.aborted || !isQueueRunningRef.current) {
              throw new DOMException('Aborted', 'AbortError');
            }
            extractor = new VideoAudioExtractor(file);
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
                    ? { ...item, status: 'done', progressPct: 100, phase: undefined }
                    : item,
                ),
              );
              continue;
            }
          }

          let cues: CaptionCue[] = matchingTrack ? [...matchingTrack.cues] : [];
          let windows: CaptionWindow[] = matchingTrack
            ? [...matchingTrack.processedWindows]
            : [];
          let silentChunksPendingFlush = 0;

          const persistTrackProgress = async (opts: {
            nextCues: CaptionCue[];
            nextWindows: CaptionWindow[];
            asrDone: boolean;
            pct: number;
            phase: 'asr' | 'translating';
          }) => {
            silentChunksPendingFlush = 0;
            flushPendingSilentOnAbort = null;
            const isNowComplete = opts.asrDone && !hasPendingTranslations(opts.nextCues);
            const latestRecord = await captionStore.get(liveVideo.id).catch(() => undefined);
            const track: CaptionTrack = {
              trackId: itemTrackId,
              modelPreset: itemPreset,
              numBeams: itemBeams,
              translatorEngine: itemTranslator,
              cues: opts.nextCues,
              processedWindows: opts.nextWindows,
              duration: totalDuration,
              asrCompleted: opts.asrDone,
              completed: isNowComplete,
              updatedAt: Date.now(),
            };
            const mergedRecord = upsertTrackIntoRecord(latestRecord, liveVideo.id, track, {
              setActive:
                !latestRecord?.activeTrackId ||
                latestRecord.activeTrackId === itemTrackId ||
                isNowComplete,
            });
            await captionStore.put(mergedRecord).catch(() => {});
            captionWorkerClient.emitCacheUpdated(liveVideo.id);
            updateQueue((prev) =>
              prev.map((item) =>
                item.videoId === nextItem.videoId
                  ? { ...item, progressPct: opts.pct, phase: opts.phase }
                  : item,
              ),
            );
          };

          // Phase 1 (MLX ASR): transcribe entire video into original cues first, then stop MLX.
          const needAsrPhase = !isTrackAsrComplete(
            {
              trackId: itemTrackId,
              modelPreset: itemPreset,
              numBeams: itemBeams,
              translatorEngine: itemTranslator,
              cues,
              processedWindows: windows,
              duration: totalDuration,
              asrCompleted: matchingTrack?.asrCompleted,
              completed: matchingTrack?.completed,
              updatedAt: matchingTrack?.updatedAt ?? Date.now(),
            },
            totalDuration,
          );

          if (needAsrPhase) {
            updateQueue((prev) =>
              prev.map((item) =>
                item.videoId === nextItem.videoId ? { ...item, phase: 'asr' } : item,
              ),
            );

            await captionWorkerClient.startAsrPhase(itemController.signal);
            if (itemController.signal.aborted || !isQueueRunningRef.current) {
              throw new DOMException('Aborted', 'AbortError');
            }

            let cursor = 0;
            const itemLoopStartAt = Date.now();
            const initialCoveredSec = computeTotalCoveredSeconds(windows);
            const initialRemainingMediaSec = Math.max(0, totalDuration - initialCoveredSec);

            if (throughputRateRef.current !== null && initialRemainingMediaSec > 0) {
              setActiveEtaSeconds(
                Math.max(1, Math.round(initialRemainingMediaSec * throughputRateRef.current)),
              );
            } else {
              setActiveEtaSeconds(null);
            }

            const updateEtaFromCovered = (coveredNow: number) => {
              const deltaMedia = Math.max(0, coveredNow - initialCoveredSec);
              if (deltaMedia < 5) return;
              const elapsedSec = Math.max(0.5, (Date.now() - itemLoopStartAt) / 1000);
              const sessionRate = elapsedSec / deltaMedia;
              const prevRate = throughputRateRef.current;
              const blended =
                prevRate !== null && deltaMedia < 90
                  ? prevRate * 0.35 + sessionRate * 0.65
                  : sessionRate;
              const clampedRate = Math.max(0.02, Math.min(8, blended));
              throughputRateRef.current = clampedRate;
              setThroughputRate(clampedRate);
              if (deltaMedia >= 15) {
                saveThroughputRate(clampedRate);
              }
              const remainingMedia = Math.max(0, totalDuration - coveredNow);
              setActiveEtaSeconds(
                remainingMedia > 0.5 ? Math.max(1, Math.round(remainingMedia * clampedRate)) : 0,
              );
            };

            let prefetchedChunk: {
              start: number;
              end: number;
              promise: Promise<ExtractedAudioChunk>;
            } | null = null;
            const isMlxPreset = itemPreset === 'mlx-large-v3';
            const rawAudioOpts: AudioExtractOptions = {
              rawUncompressed: isMlxPreset,
              fullBandStereo: isMlxPreset && captionWorkerClient.isVocalSeparationEnabled(),
            };
            let nextBoundaryLookbackSec = 0;
            let prevChunkPrompt =
              cues.length > 0
                ? cues
                    .slice(-2)
                    .map((c) => c.en)
                    .join(' ')
                    .slice(-160)
                : '';

            while (cursor < totalDuration - 0.05) {
              if (itemController.signal.aborted || !isQueueRunningRef.current) {
                throw new DOMException('Aborted', 'AbortError');
              }

              const nextRange = findNextUncoveredRange(
                windows,
                cursor,
                totalDuration,
                PRELOAD_MAX_CHUNK_SEC,
              );
              if (!nextRange) break;

              const segStart = nextRange.start;
              const chunkEnd = nextRange.end;
              const extractStart =
                nextBoundaryLookbackSec > 0 ? Math.max(0, segStart - nextBoundaryLookbackSec) : segStart;
              const appliedLookback = segStart - extractStart;

              const rawExtracted =
                prefetchedChunk &&
                Math.abs(prefetchedChunk.start - extractStart) < 0.01 &&
                Math.abs(prefetchedChunk.end - chunkEnd) < 0.01
                  ? await prefetchedChunk.promise
                  : await extractor!.extractChunk(extractStart, chunkEnd, rawAudioOpts);
              prefetchedChunk = null;

              if (itemController.signal.aborted || !isQueueRunningRef.current) {
                throw new DOMException('Aborted', 'AbortError');
              }

              if (rawExtracted.hasSpeechEnergy && rawExtracted.audio.length > 0) {
                const splitRes = nextRange.canSplit
                  ? trimChunkAtNaturalPause(rawExtracted)
                  : { chunk: rawExtracted, foundCleanPause: true };
                const readyChunk = splitRes.chunk;
                const plannedEnd = Math.min(
                  chunkEnd,
                  Math.max(segStart + 1, readyChunk.actualEnd),
                );
                // Only overlap the next chunk by 0.85s if no clean pause existed near the boundary.
                nextBoundaryLookbackSec =
                  nextRange.canSplit && !splitRes.foundCleanPause ? 0.85 : 0;

                const projectedWindows = mergeWindows([
                  ...windows,
                  { start: segStart, end: plannedEnd },
                ]);
                const upcomingRange = findNextUncoveredRange(
                  projectedWindows,
                  plannedEnd,
                  totalDuration,
                  PRELOAD_MAX_CHUNK_SEC,
                );
                if (upcomingRange && extractor) {
                  const upcomingExtractStart =
                    nextBoundaryLookbackSec > 0
                      ? Math.max(0, upcomingRange.start - nextBoundaryLookbackSec)
                      : upcomingRange.start;
                  const p = extractor.extractChunk(
                    upcomingExtractStart,
                    upcomingRange.end,
                    rawAudioOpts,
                  );
                  p.catch(() => {});
                  prefetchedChunk = {
                    start: upcomingExtractStart,
                    end: upcomingRange.end,
                    promise: p,
                  };
                }

                const asrResult = await captionWorkerClient.transcribeChunk({
                  priority: 'low',
                  modelPreset: itemPreset,
                  numBeams: itemBeams,
                  chunkStartSec: readyChunk.actualStart,
                  chunkEndSec: plannedEnd,
                  allowSmartSplit: false,
                  videoId: liveVideo.id,
                  audio: readyChunk.audio,
                  sampleRate: readyChunk.sampleRate,
                  channels: readyChunk.channels,
                  initialPrompt: prevChunkPrompt || undefined,
                  signal: itemController.signal,
                });

                const segEnd = Math.min(
                  plannedEnd,
                  Math.max(segStart + 1, asrResult.effectiveEndSec),
                );
                cursor = segEnd;
                const originalCues = captionWorkerClient.buildOriginalCues(
                  readyChunk.actualStart,
                  asrResult.segments,
                );
                const acceptStart = appliedLookback > 0 ? Math.max(0, segStart - 0.35) : segStart;
                cues = mergeCues(cues, originalCues, acceptStart, segEnd);
                windows = mergeWindows([...windows, { start: segStart, end: segEnd }]);

                const recentTailCues = cues.filter((c) => c.end >= segEnd - 18).slice(-2);
                prevChunkPrompt = recentTailCues
                  .map((c) => c.en)
                  .join(' ')
                  .slice(-160);

                const coveredSec = computeTotalCoveredSeconds(windows);
                updateEtaFromCovered(coveredSec);
                const asrDone = isRangeCovered(windows, 0, Math.max(0, totalDuration - 0.5));
                const phase1Pct = Math.min(80, Math.round((coveredSec / totalDuration) * 80));
                await persistTrackProgress({
                  nextCues: cues,
                  nextWindows: windows,
                  asrDone,
                  pct: phase1Pct,
                  phase: 'asr',
                });
              } else {
                nextBoundaryLookbackSec = 0;
                prevChunkPrompt = '';
                const segEnd = chunkEnd;
                cursor = segEnd;
                windows = mergeWindows([...windows, { start: segStart, end: segEnd }]);
                silentChunksPendingFlush += 1;
                const coveredSec = computeTotalCoveredSeconds(windows);
                const phase1Pct = Math.min(80, Math.round((coveredSec / totalDuration) * 80));
                flushPendingSilentOnAbort = async () => {
                  const partialPct = Math.min(79, Math.round((coveredSec / totalDuration) * 80));
                  await persistTrackProgress({
                    nextCues: cues,
                    nextWindows: windows,
                    asrDone: false,
                    pct: partialPct,
                    phase: 'asr',
                  }).catch(() => {});
                };
                const isTailDone = isRangeCovered(windows, 0, Math.max(0, totalDuration - 0.5));
                if (isTailDone || silentChunksPendingFlush >= 4) {
                  updateEtaFromCovered(coveredSec);
                  await persistTrackProgress({
                    nextCues: cues,
                    nextWindows: windows,
                    asrDone: isTailDone,
                    pct: isTailDone ? 80 : phase1Pct,
                    phase: 'asr',
                  });
                } else {
                  updateEtaFromCovered(coveredSec);
                  updateQueue((prev) =>
                    prev.map((item) =>
                      item.videoId === nextItem.videoId
                        ? { ...item, progressPct: phase1Pct, phase: 'asr' }
                        : item,
                    ),
                  );
                }
              }
            }

            if (silentChunksPendingFlush > 0 && !itemController.signal.aborted) {
              await persistTrackProgress({
                nextCues: cues,
                nextWindows: windows,
                asrDone: true,
                pct: hasPendingTranslations(cues) ? 80 : 100,
                phase: 'asr',
              });
            }

            // Free audio extractor & shut down MLX ASR cleanly before starting Ollama Phase 2.
            extractor?.dispose();
            extractor = null;
            await captionWorkerClient.stopAsrServer();
          }

          if (itemController.signal.aborted || !isQueueRunningRef.current) {
            throw new DOMException('Aborted', 'AbortError');
          }

          // Phase 2 (Ollama Local): translate all original cues of this video into Vietnamese.
          const pendingIndices: number[] = [];
          for (let i = 0; i < cues.length; i++) {
            if (cues[i].translated === false) {
              pendingIndices.push(i);
            }
          }

          if (pendingIndices.length > 0) {
            const initialDoneCount = cues.length - pendingIndices.length;
            const initialPhase2Pct = Math.min(
              99,
              80 + Math.round((initialDoneCount / Math.max(1, cues.length)) * 20),
            );
            setActiveEtaSeconds(null);
            updateQueue((prev) =>
              prev.map((item) =>
                item.videoId === nextItem.videoId
                  ? { ...item, phase: 'translating', progressPct: initialPhase2Pct }
                  : item,
              ),
            );

            await captionWorkerClient.startTranslatorPhase(itemController.signal);
            if (itemController.signal.aborted || !isQueueRunningRef.current) {
              throw new DOMException('Aborted', 'AbortError');
            }

            // Preserve dialogue continuity from up to 5 already-translated cues prior to resume point.
            const initialContextPairs: Array<{ en: string; vi: string }> = [];
            for (
              let i = Math.max(0, pendingIndices[0] - 5);
              i < pendingIndices[0];
              i++
            ) {
              const prevCue = cues[i];
              if (prevCue && prevCue.translated !== false) {
                initialContextPairs.push({ en: prevCue.en, vi: prevCue.vi || prevCue.en });
              }
            }

            const phase2StartAt = Date.now();
            await captionWorkerClient.translateLines({
              texts: pendingIndices.map((idx) => cues[idx].en),
              timings: pendingIndices.map((idx) => ({
                start: cues[idx].start,
                end: cues[idx].end,
              })),
              contextPairs: initialContextPairs,
              signal: itemController.signal,
              onBatchComplete: async (batchStart, batchEnd, cleanBatchVi) => {
                const updatedCues = [...cues];
                for (let k = batchStart; k < batchEnd; k++) {
                  const cueIdx = pendingIndices[k];
                  updatedCues[cueIdx] = {
                    ...updatedCues[cueIdx],
                    vi: cleanBatchVi[k - batchStart] ?? updatedCues[cueIdx].en,
                    translated: true,
                  };
                }
                cues = updatedCues;

                const translatedTotal = cues.reduce(
                  (cnt, c) => (c.translated === false ? cnt : cnt + 1),
                  0,
                );
                const remainingCues = Math.max(0, pendingIndices.length - batchEnd);
                const elapsedSec = Math.max(0.2, (Date.now() - phase2StartAt) / 1000);
                if (batchEnd > 0) {
                  setActiveEtaSeconds(
                    remainingCues > 0
                      ? Math.max(1, Math.round((elapsedSec / batchEnd) * remainingCues))
                      : 0,
                  );
                }

                const phase2Pct =
                  translatedTotal >= cues.length
                    ? 100
                    : Math.min(99, 80 + Math.round((translatedTotal / cues.length) * 20));
                await persistTrackProgress({
                  nextCues: cues,
                  nextWindows: windows,
                  asrDone: true,
                  pct: phase2Pct,
                  phase: 'translating',
                });
              },
            });
          } else {
            await persistTrackProgress({
              nextCues: cues,
              nextWindows: windows,
              asrDone: true,
              pct: 100,
              phase: 'translating',
            });
          }

          if (!itemController.signal.aborted) {
            updateQueue((prev) =>
              prev.map((item) =>
                item.videoId === nextItem.videoId
                  ? { ...item, status: 'done', progressPct: 100, phase: undefined }
                  : item,
              ),
            );
          }
        } catch (err) {
          if (err instanceof DOMException && err.name === 'AbortError') {
            if (!removedWhileProcessingRef.current.has(nextItem.videoId)) {
              await flushPendingSilentOnAbort?.();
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
      setActiveEtaSeconds(null);

      if (!isQueueRunningRef.current) {
        // Stop MLX ASR and Ollama automatically whenever no active task remains.
        void captionWorkerClient.shutdownServices();
      } else if (queueRef.current.some((item) => item.status === 'waiting')) {
        void runQueueLoop();
      }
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
        force?: boolean;
      } = {},
    ) => {
      if (targetVideos.length === 0) return;
      const { autoStart = true, moveToFront = false, quality, force = false } = options;
      const targetQuality: CaptionGenerationConfig = quality ?? {
        modelPreset: modelPresetRef.current,
        numBeams: numBeamsRef.current ?? 4,
        translatorEngine: translatorEngineRef.current,
      };
      const targetTrackId = getCaptionTrackId(targetQuality);
      const videosToEnqueue = force
        ? targetVideos
        : targetVideos.filter((video) => {
            const summary = summaries[video.id];
            return !summary?.tracks.some((t) => t.trackId === targetTrackId && t.completed);
          });
      if (videosToEnqueue.length === 0) return;

      updateQueue((prev) => {
        const next = [...prev];
        for (const video of videosToEnqueue) {
          const existingIdx = next.findIndex((item) => item.videoId === video.id);
          const summary = summaries[video.id];
          const matchingTrack = summary?.tracks.find((t) => t.trackId === targetTrackId);
          const summaryDuration = summary?.duration ?? video.duration ?? 0;
          const initialPct =
            matchingTrack?.progressPct ??
            (matchingTrack && summaryDuration > 0
              ? Math.min(79, Math.round((matchingTrack.processedSeconds / summaryDuration) * 80))
              : 0);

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
            const resolvedTrackId = getCaptionTrackId({
              modelPreset: resolvedPreset,
              numBeams: resolvedBeams,
              translatorEngine: resolvedTranslator,
            });
            const prevTrackId = existing.modelPreset
              ? getCaptionTrackId({
                  modelPreset: existing.modelPreset,
                  numBeams: existing.numBeams,
                  translatorEngine: existing.translatorEngine,
                })
              : null;
            const sameExistingTrack = resolvedTrackId === prevTrackId;
            const resolvedMatchingTrack = summary?.tracks.find(
              (t) => t.trackId === resolvedTrackId,
            );
            const resolvedInitialPct =
              resolvedMatchingTrack?.progressPct ??
              (resolvedMatchingTrack && summaryDuration > 0
                ? Math.min(
                    79,
                    Math.round((resolvedMatchingTrack.processedSeconds / summaryDuration) * 80),
                  )
                : 0);

            const updated: CaptionQueueItem =
              existing.status === 'done' || existing.status === 'error'
                ? {
                    ...existing,
                    status: 'waiting',
                    modelPreset: resolvedPreset,
                    numBeams: resolvedBeams,
                    translatorEngine: resolvedTranslator,
                    progressPct:
                      existing.status === 'done' || !sameExistingTrack
                        ? resolvedInitialPct
                        : existing.progressPct,
                    error: undefined,
                  }
                : {
                    ...existing,
                    modelPreset: resolvedPreset,
                    numBeams: resolvedBeams,
                    translatorEngine: resolvedTranslator,
                    progressPct: sameExistingTrack ? existing.progressPct : resolvedInitialPct,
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
      const targetTrackId = getCaptionTrackId(quality);
      const summary = summaries[videoId];
      if (summary?.tracks.some((t) => t.trackId === targetTrackId && t.completed)) {
        return;
      }
      updateQueue((prev) =>
        prev.map((item) => {
          if (item.videoId !== videoId || item.status === 'processing') return item;
          const matchingTrack = summary?.tracks.find((t) => t.trackId === targetTrackId);
          const summaryDuration = summary?.duration ?? 0;
          const cachedPct =
            matchingTrack?.progressPct ??
            (matchingTrack && summaryDuration > 0
              ? Math.min(79, Math.round((matchingTrack.processedSeconds / summaryDuration) * 80))
              : 0);
          const prevTrackId = item.modelPreset
            ? getCaptionTrackId({
                modelPreset: item.modelPreset,
                numBeams: item.numBeams,
                translatorEngine: item.translatorEngine,
              })
            : null;
          return {
            ...item,
            modelPreset: quality.modelPreset,
            numBeams: quality.numBeams,
            translatorEngine: quality.translatorEngine,
            ...(prevTrackId !== targetTrackId ? { progressPct: cachedPct } : {}),
          };
        }),
      );
    },
    [summaries, updateQueue],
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

  const selectCaptionTrackForVideo = useCallback(async (videoId: string, trackId: string) => {
    const existing = await captionStore.get(videoId).catch(() => undefined);
    if (!existing) return;
    const updated = selectActiveTrackInRecord(existing, trackId);
    if (!updated) return;
    await captionStore.put(updated).catch(() => {});
    captionWorkerClient.emitCacheUpdated(videoId);
  }, []);

  const deleteCaptionsForVideo = useCallback(
    async (videoId: string, trackId?: string) => {
      if (trackId) {
        const queued = queueRef.current.find((item) => item.videoId === videoId);
        if (queued) {
          const queuedTrackId = getCaptionTrackId({
            modelPreset: queued.modelPreset ?? modelPresetRef.current,
            numBeams: queued.numBeams ?? numBeamsRef.current,
            translatorEngine: queued.translatorEngine ?? translatorEngineRef.current,
          });
          if (queuedTrackId === trackId) {
            removeFromQueue(videoId);
          }
        }
        const existing = await captionStore.get(videoId).catch(() => undefined);
        if (existing) {
          const updated = removeTrackFromRecord(existing, trackId);
          if (updated) {
            await captionStore.put(updated).catch(() => {});
          } else {
            await captionStore.delete(videoId).catch(() => {});
          }
        }
      } else {
        removeFromQueue(videoId);
        await captionStore.delete(videoId).catch(() => {});
      }
      captionWorkerClient.emitCacheUpdated(videoId);
    },
    [removeFromQueue],
  );

  const resetCaptionsForVideo = useCallback(
    async (
      video: LibraryVideo,
      options: { enqueue?: boolean; quality?: CaptionGenerationConfig; trackId?: string } = {},
    ) => {
      const { enqueue = true, quality, trackId } = options;
      const targetQuality: CaptionGenerationConfig = quality ?? {
        modelPreset: modelPresetRef.current,
        numBeams: numBeamsRef.current ?? 4,
        translatorEngine: translatorEngineRef.current,
      };
      const targetTrackId = trackId ?? getCaptionTrackId(targetQuality);
      await deleteCaptionsForVideo(video.id, targetTrackId);
      if (enqueue) {
        enqueueVideos([video], {
          autoStart: true,
          moveToFront: true,
          quality: targetQuality,
          force: true,
        });
      }
    },
    [deleteCaptionsForVideo, enqueueVideos],
  );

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

  const { waitingEtaMap, totalEtaSeconds } = useMemo(() => {
    const waitingMap: Record<string, number> = {};
    let total = 0;
    let hasAny = false;

    const durationById = new Map<string, number>();
    for (const v of allVideos) {
      if (v.duration && v.duration > 0) {
        durationById.set(v.id, v.duration);
      }
    }

    for (const item of queue) {
      if (item.status === 'processing') {
        if (activeEtaSeconds !== null) {
          total += activeEtaSeconds;
          hasAny = true;
        } else if (throughputRate !== null) {
          const dur = durationById.get(item.videoId) ?? summaries[item.videoId]?.duration ?? 0;
          if (dur > 0) {
            const rem = Math.max(0, dur * (1 - item.progressPct / 100));
            total += Math.max(1, Math.round(rem * throughputRate));
            hasAny = true;
          }
        }
      } else if (item.status === 'waiting' && throughputRate !== null) {
        const dur = durationById.get(item.videoId) ?? summaries[item.videoId]?.duration ?? 0;
        if (dur > 0) {
          const covered = summaries[item.videoId]?.processedSeconds ?? dur * (item.progressPct / 100);
          const rem = Math.max(0, dur - covered);
          const eta = Math.max(1, Math.round(rem * throughputRate));
          waitingMap[item.videoId] = eta;
          total += eta;
          hasAny = true;
        }
      }
    }

    return {
      waitingEtaMap: waitingMap,
      totalEtaSeconds: hasAny ? total : null,
    };
  }, [activeEtaSeconds, allVideos, queue, summaries, throughputRate]);

  const isWasmFallback = false;

  return {
    summaries,
    queue,
    queuePositionMap,
    isQueueRunning,
    preloadState,
    modelProgress,
    activeEtaSeconds,
    waitingEtaMap,
    totalEtaSeconds,
    isWasmFallback,
    preloadSingleVideo: enqueueVideo,
    enqueueVideo,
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
    selectCaptionTrackForVideo,
    deleteCaptionsForVideo,
    resetCaptionsForVideo,
  };
}
