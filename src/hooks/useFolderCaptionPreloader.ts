import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { VideoAudioExtractor } from '../services/audioExtractor';
import { captionWorkerClient } from '../services/captionWorkerClient';
import { captionStore } from '../services/indexedDb';
import type {
  CaptionCue,
  CaptionModelProgress,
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
  modelPreset: WhisperModelPreset;
  onDurationKnown?: (videoId: string, duration: number) => void;
}

const INITIAL_PRELOAD_STATE: FolderPreloadState = {
  isRunning: false,
  totalVideos: 0,
  completedVideos: 0,
  currentVideoId: null,
  currentVideoName: null,
  currentVideoPct: 0,
  error: null,
};

export function useFolderCaptionPreloader({
  videos,
  modelPreset,
  onDurationKnown,
}: UseFolderCaptionPreloaderOptions) {
  const [summaries, setSummaries] = useState<Record<string, VideoCaptionSummary>>({});
  const [preloadState, setPreloadState] = useState<FolderPreloadState>(INITIAL_PRELOAD_STATE);
  const [modelProgress, setModelProgress] = useState<CaptionModelProgress | null>(null);

  const abortControllerRef = useRef<AbortController | null>(null);
  const runningRef = useRef(false);
  const modelPresetRef = useRef(modelPreset);
  modelPresetRef.current = modelPreset;
  const videosRef = useRef(videos);
  videosRef.current = videos;
  const onDurationKnownRef = useRef(onDurationKnown);
  onDurationKnownRef.current = onDurationKnown;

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
      for (const v of videosRef.current) {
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
  }, [videos, modelPreset, refreshSummaries]);

  useEffect(() => {
    const unsubCache = captionWorkerClient.subscribeCacheUpdated(() => {
      void refreshSummaries();
    });
    const unsubProgress = captionWorkerClient.subscribeProgress((prog) => {
      if (runningRef.current) {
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

  const stopPreload = useCallback(() => {
    runningRef.current = false;
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    captionWorkerClient.cancelLowPriority();
    setModelProgress(null);
    setPreloadState((prev) => ({
      ...prev,
      isRunning: false,
      currentVideoId: null,
      currentVideoName: null,
      currentVideoPct: 0,
    }));
  }, []);

  // Stop background preload if the user changes model preset.
  useEffect(() => {
    if (runningRef.current) {
      stopPreload();
    }
  }, [modelPreset, stopPreload]);

  useEffect(() => {
    return () => {
      runningRef.current = false;
      abortControllerRef.current?.abort();
      captionWorkerClient.cancelLowPriority();
    };
  }, []);

  const preloadVideos = useCallback(
    async (targetVideos: LibraryVideo[]) => {
      if (targetVideos.length === 0) return;

      if (runningRef.current) {
        stopPreload();
      }

      const controller = new AbortController();
      abortControllerRef.current = controller;
      runningRef.current = true;
      const activePreset = modelPresetRef.current;

      setPreloadState({
        isRunning: true,
        totalVideos: targetVideos.length,
        completedVideos: 0,
        currentVideoId: null,
        currentVideoName: null,
        currentVideoPct: 0,
        error: null,
      });

      try {
        await captionWorkerClient.initModels(activePreset, 'low');
        if (controller.signal.aborted) return;

        let completedCount = 0;

        for (const video of targetVideos) {
          if (controller.signal.aborted) break;

          const existing = await captionStore.get(video.id).catch(() => undefined);
          const matchingExisting =
            existing && existing.modelPreset === activePreset ? existing : undefined;

          if (isRecordComplete(matchingExisting, video.duration)) {
            completedCount += 1;
            setPreloadState((prev) => ({
              ...prev,
              completedVideos: completedCount,
            }));
            continue;
          }

          setPreloadState((prev) => ({
            ...prev,
            completedVideos: completedCount,
            currentVideoId: video.id,
            currentVideoName: video.name,
            currentVideoPct: 0,
          }));

          let extractor: VideoAudioExtractor | null = null;
          try {
            const file = await video.handle.getFile();
            if (controller.signal.aborted) break;

            extractor = new VideoAudioExtractor(file);
            let totalDuration = video.duration ?? matchingExisting?.duration ?? 0;
            if (!totalDuration || totalDuration <= 0) {
              totalDuration = await extractor.getDuration();
              if (totalDuration > 0) {
                onDurationKnownRef.current?.(video.id, totalDuration);
              }
            }

            if (controller.signal.aborted) break;
            if (!totalDuration || totalDuration <= 0) {
              completedCount += 1;
              continue;
            }

            let cues: CaptionCue[] = matchingExisting ? [...matchingExisting.cues] : [];
            let windows: CaptionWindow[] = matchingExisting
              ? [...matchingExisting.processedWindows]
              : [];

            for (let start = 0; start < totalDuration - 0.05; start += CAPTION_CHUNK_STEP_SEC) {
              if (controller.signal.aborted) break;

              const acceptEnd = Math.min(totalDuration, start + CAPTION_CHUNK_STEP_SEC);
              const pct = Math.min(100, Math.round((acceptEnd / totalDuration) * 100));

              if (isRangeCovered(windows, start, acceptEnd)) {
                setPreloadState((prev) => ({ ...prev, currentVideoPct: pct }));
                continue;
              }

              const chunkEnd = Math.min(totalDuration, start + CAPTION_CHUNK_DURATION_SEC);
              const extracted = await extractor.extractChunk(start, chunkEnd);
              if (controller.signal.aborted) break;

              if (extracted.hasSpeechEnergy && extracted.audio.length > 0) {
                const res = await captionWorkerClient.processChunk({
                  priority: 'low',
                  modelPreset: activePreset,
                  chunkStartSec: start,
                  chunkEndSec: chunkEnd,
                  audio: extracted.audio,
                  signal: controller.signal,
                });
                cues = mergeCues(cues, res.cues, start, acceptEnd);
              }

              windows = mergeWindows([...windows, { start, end: acceptEnd }]);
              const isNowDone = isRangeCovered(windows, 0, Math.max(0, totalDuration - 0.5));

              await captionStore
                .put({
                  videoId: video.id,
                  modelPreset: activePreset,
                  cues,
                  processedWindows: windows,
                  duration: totalDuration,
                  completed: isNowDone,
                  updatedAt: Date.now(),
                })
                .catch(() => {});

              captionWorkerClient.emitCacheUpdated(video.id);
              setPreloadState((prev) => ({
                ...prev,
                currentVideoPct: pct,
              }));
            }

            if (!controller.signal.aborted) {
              completedCount += 1;
              setPreloadState((prev) => ({
                ...prev,
                completedVideos: completedCount,
                currentVideoPct: 100,
              }));
            }
          } finally {
            extractor?.dispose();
          }
        }

        if (!controller.signal.aborted) {
          runningRef.current = false;
          setPreloadState((prev) => ({
            ...prev,
            isRunning: false,
            completedVideos: targetVideos.length,
            currentVideoId: null,
            currentVideoName: null,
            currentVideoPct: 100,
          }));
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
        runningRef.current = false;
        setPreloadState((prev) => ({
          ...prev,
          isRunning: false,
          currentVideoId: null,
          currentVideoName: null,
          error: err instanceof Error ? err.message : 'Failed to preload subtitles.',
        }));
      }
    },
    [stopPreload],
  );

  const preloadFolder = useCallback(() => {
    void preloadVideos(videosRef.current);
  }, [preloadVideos]);

  const preloadSingleVideo = useCallback(
    (video: LibraryVideo) => {
      void preloadVideos([video]);
    },
    [preloadVideos],
  );

  const readyVideosCount = useMemo(() => {
    let count = 0;
    for (const v of videos) {
      if (summaries[v.id]?.completed) count += 1;
    }
    return count;
  }, [videos, summaries]);

  return {
    summaries,
    readyVideosCount,
    preloadState,
    modelProgress,
    preloadFolder,
    preloadSingleVideo,
    stopPreload,
  };
}
