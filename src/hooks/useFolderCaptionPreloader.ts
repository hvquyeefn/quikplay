import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { VideoAudioExtractor } from '../services/audioExtractor';
import { captionWorkerClient } from '../services/captionWorkerClient';
import { captionStore } from '../services/indexedDb';
import type {
  CaptionCue,
  CaptionModelProgress,
  CaptionQueueItem,
  CaptionRecord,
  CaptionWindow,
  FolderPreloadState,
  VideoCaptionSummary,
  WhisperModelPreset,
} from '../types/captions';
import type { LibraryVideo } from '../types/video';
import {
  CAPTION_CHUNK_DURATION_SEC,
  CAPTION_CHUNK_STEP_SEC,
  computeTotalCoveredSeconds,
  isRangeCovered,
  isRecordComplete,
  mergeCues,
  mergeWindows,
} from '../utils/captions';

interface UseFolderCaptionPreloaderOptions {
  videos: LibraryVideo[];
  allVideos: LibraryVideo[];
  modelPreset: WhisperModelPreset;
  onDurationKnown?: (videoId: string, duration: number) => void;
}

export function useFolderCaptionPreloader({
  videos,
  allVideos,
  modelPreset,
  onDurationKnown,
}: UseFolderCaptionPreloaderOptions) {
  const [summaries, setSummaries] = useState<Record<string, VideoCaptionSummary>>({});
  const [queue, setQueue] = useState<CaptionQueueItem[]>([]);
  const [isQueueRunning, setIsQueueRunning] = useState(false);
  const [queueError, setQueueError] = useState<string | null>(null);
  const [modelProgress, setModelProgress] = useState<CaptionModelProgress | null>(null);

  const queueRef = useRef<CaptionQueueItem[]>([]);
  queueRef.current = queue;
  const isQueueRunningRef = useRef(false);
  isQueueRunningRef.current = isQueueRunning;
  const loopActiveRef = useRef(false);
  const abortControllerRef = useRef<AbortController | null>(null);
  const removedWhileProcessingRef = useRef<Set<string>>(new Set());

  const modelPresetRef = useRef(modelPreset);
  modelPresetRef.current = modelPreset;
  const videosRef = useRef(videos);
  videosRef.current = videos;
  const allVideosRef = useRef(allVideos);
  allVideosRef.current = allVideos;
  const onDurationKnownRef = useRef(onDurationKnown);
  onDurationKnownRef.current = onDurationKnown;

  const updateQueue = useCallback((updater: (prev: CaptionQueueItem[]) => CaptionQueueItem[]) => {
    setQueue((prev) => {
      const next = updater(prev);
      queueRef.current = next;
      return next;
    });
  }, []);

  const refreshSummaries = useCallback(async () => {
    try {
      const allRecords = await captionStore.getAll();
      const byId = new Map<string, CaptionRecord>();
      for (const rec of allRecords) {
        if (rec.modelPreset === modelPresetRef.current) {
          byId.set(rec.videoId, rec);
        }
      }

      const next: Record<string, VideoCaptionSummary> = {};
      for (const v of allVideosRef.current) {
        const rec = byId.get(v.id);
        if (!rec) continue;
        const knownDuration = v.duration ?? rec.duration ?? null;
        next[v.id] = {
          videoId: v.id,
          cuesCount: rec.cues.length,
          processedSeconds: computeTotalCoveredSeconds(rec.processedWindows),
          duration: knownDuration,
          completed: isRecordComplete(rec, knownDuration),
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
    return () => {
      unsubCache();
      unsubProgress();
    };
  }, [refreshSummaries]);

  const pauseQueue = useCallback(() => {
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

  // Pause queue if the user switches Whisper model preset.
  useEffect(() => {
    if (isQueueRunningRef.current) {
      pauseQueue();
    }
  }, [modelPreset, pauseQueue]);

  // Remove queue items that no longer exist in the current library folder.
  useEffect(() => {
    const validIds = new Set(allVideos.map((v) => v.id));
    updateQueue((prev) => {
      const filtered = prev.filter((item) => validIds.has(item.videoId));
      return filtered.length === prev.length ? prev : filtered;
    });
  }, [allVideos, updateQueue]);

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

    const activePreset = modelPresetRef.current;

    try {
      const controller = new AbortController();
      abortControllerRef.current = controller;

      await captionWorkerClient.initModels(activePreset, 'low');
      if (!isQueueRunningRef.current || modelPresetRef.current !== activePreset) {
        return;
      }

      while (isQueueRunningRef.current && modelPresetRef.current === activePreset) {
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

        const itemController = new AbortController();
        abortControllerRef.current = itemController;
        removedWhileProcessingRef.current.delete(nextItem.videoId);

        updateQueue((prev) =>
          prev.map((item) =>
            item.videoId === nextItem.videoId
              ? { ...item, status: 'processing', error: undefined }
              : item,
          ),
        );

        let extractor: VideoAudioExtractor | null = null;
        try {
          const existing = await captionStore.get(liveVideo.id).catch(() => undefined);
          const matchingExisting =
            existing && existing.modelPreset === activePreset ? existing : undefined;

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

          for (let start = 0; start < totalDuration - 0.05; start += CAPTION_CHUNK_STEP_SEC) {
            if (itemController.signal.aborted || !isQueueRunningRef.current) {
              throw new DOMException('Aborted', 'AbortError');
            }

            const acceptEnd = Math.min(totalDuration, start + CAPTION_CHUNK_STEP_SEC);
            const pct = Math.min(100, Math.round((acceptEnd / totalDuration) * 100));

            if (isRangeCovered(windows, start, acceptEnd)) {
              updateQueue((prev) =>
                prev.map((item) =>
                  item.videoId === nextItem.videoId ? { ...item, progressPct: pct } : item,
                ),
              );
              continue;
            }

            const chunkEnd = Math.min(totalDuration, start + CAPTION_CHUNK_DURATION_SEC);
            const extracted = await extractor.extractChunk(start, chunkEnd);
            if (itemController.signal.aborted || !isQueueRunningRef.current) {
              throw new DOMException('Aborted', 'AbortError');
            }

            if (extracted.hasSpeechEnergy && extracted.audio.length > 0) {
              const res = await captionWorkerClient.processChunk({
                priority: 'low',
                modelPreset: activePreset,
                chunkStartSec: start,
                chunkEndSec: chunkEnd,
                audio: extracted.audio,
                signal: itemController.signal,
              });
              cues = mergeCues(cues, res.cues, start, acceptEnd);
            }

            windows = mergeWindows([...windows, { start, end: acceptEnd }]);
            const isNowDone = isRangeCovered(windows, 0, Math.max(0, totalDuration - 0.5));

            await captionStore
              .put({
                videoId: liveVideo.id,
                modelPreset: activePreset,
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
                item.videoId === nextItem.videoId ? { ...item, progressPct: pct } : item,
              ),
            );
          }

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
    isQueueRunningRef.current = true;
    setIsQueueRunning(true);
    setQueueError(null);
    void runQueueLoop();
  }, [runQueueLoop]);

  const enqueueVideos = useCallback(
    (
      targetVideos: LibraryVideo[],
      options: { autoStart?: boolean; moveToFront?: boolean } = {},
    ) => {
      if (targetVideos.length === 0) return;
      const { autoStart = true, moveToFront = false } = options;

      updateQueue((prev) => {
        const next = [...prev];
        for (const video of targetVideos) {
          const existingIdx = next.findIndex((item) => item.videoId === video.id);
          const summary = summaries[video.id];
          const initialPct =
            summary && summary.duration && summary.duration > 0
              ? Math.min(99, Math.round((summary.processedSeconds / summary.duration) * 100))
              : 0;

          if (existingIdx >= 0) {
            const existing = next[existingIdx];
            if (existing.status === 'processing') continue;

            const updated: CaptionQueueItem =
              existing.status === 'done' || existing.status === 'error'
                ? {
                    ...existing,
                    status: 'waiting',
                    progressPct: existing.status === 'done' ? initialPct : existing.progressPct,
                    error: undefined,
                  }
                : existing;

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
        isQueueRunningRef.current = true;
        setIsQueueRunning(true);
        setQueueError(null);
        void runQueueLoop();
      }
    },
    [runQueueLoop, summaries, updateQueue],
  );

  const enqueueVideo = useCallback(
    (video: LibraryVideo, options?: { autoStart?: boolean; moveToFront?: boolean }) => {
      enqueueVideos([video], options);
    },
    [enqueueVideos],
  );

  const enqueueFolder = useCallback(() => {
    const uncached = videosRef.current.filter((v) => !summaries[v.id]?.completed);
    enqueueVideos(uncached, { autoStart: true, moveToFront: false });
  }, [enqueueVideos, summaries]);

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

  return {
    summaries,
    readyVideosCount,
    queue,
    queuePositionMap,
    isQueueRunning,
    preloadState,
    modelProgress,
    preloadFolder: enqueueFolder,
    preloadSingleVideo: enqueueVideo,
    enqueueVideo,
    enqueueFolder,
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
