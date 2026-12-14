import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { VideoAudioExtractor } from '../services/audioExtractor';
import { captionWorkerClient } from '../services/captionWorkerClient';
import { captionStore } from '../services/indexedDb';
import type {
  CaptionCue,
  CaptionEngineStatus,
  CaptionModelProgress,
  CaptionSettings,
  CaptionWindow,
} from '../types/captions';
import type { LibraryVideo } from '../types/video';
import {
  CAPTION_CHUNK_DURATION_SEC,
  CAPTION_CHUNK_STEP_SEC,
  computeTotalCoveredSeconds,
  downloadSrtFile,
  findActiveCue,
  isRangeCovered,
  mergeCues,
  mergeWindows,
} from '../utils/captions';

const LOOKAHEAD_SEC = 30;

interface UseLiveCaptionsOptions {
  video: LibraryVideo | null;
  currentTime: number;
  duration: number;
  settings: CaptionSettings;
}

export function useLiveCaptions({
  video,
  currentTime,
  duration,
  settings,
}: UseLiveCaptionsOptions) {
  const [cues, setCues] = useState<CaptionCue[]>([]);
  const [processedWindows, setProcessedWindows] = useState<CaptionWindow[]>([]);
  const [status, setStatus] = useState<CaptionEngineStatus>('idle');
  const [backend, setBackend] = useState<'webgpu' | 'wasm' | null>(() =>
    captionWorkerClient.getBackend(),
  );
  const [modelProgress, setModelProgress] = useState<CaptionModelProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cacheLoadedKey, setCacheLoadedKey] = useState<string | null>(null);

  const cuesRef = useRef<CaptionCue[]>([]);
  cuesRef.current = cues;
  const windowsRef = useRef<CaptionWindow[]>([]);
  windowsRef.current = processedWindows;
  const currentTimeRef = useRef(currentTime);
  currentTimeRef.current = currentTime;
  const durationRef = useRef(duration);
  durationRef.current = duration;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const videoRef = useRef(video);
  videoRef.current = video;

  const extractorRef = useRef<VideoAudioExtractor | null>(null);
  const extractorVideoIdRef = useRef<string | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const inFlightRef = useRef(false);
  const generationRef = useRef(0);
  const ignoreNextSelfCacheEventRef = useRef(false);
  const runLoopRef = useRef<() => Promise<void>>(async () => {});

  const activeCacheKey = video ? `${video.id}:${settings.modelPreset}` : null;

  const disposeExtractor = useCallback(() => {
    if (extractorRef.current) {
      extractorRef.current.dispose();
      extractorRef.current = null;
    }
    extractorVideoIdRef.current = null;
  }, []);

  const cancelActiveWork = useCallback(() => {
    generationRef.current += 1;
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    inFlightRef.current = false;
  }, []);

  const loadCacheForVideo = useCallback(async (targetVideo: LibraryVideo, preset: CaptionSettings['modelPreset']) => {
    try {
      const record = await captionStore.get(targetVideo.id);
      if (videoRef.current?.id !== targetVideo.id || settingsRef.current.modelPreset !== preset) {
        return;
      }
      if (record && record.modelPreset === preset) {
        cuesRef.current = record.cues;
        windowsRef.current = record.processedWindows;
        setCues(record.cues);
        setProcessedWindows(record.processedWindows);
      } else {
        cancelActiveWork();
        cuesRef.current = [];
        windowsRef.current = [];
        setCues([]);
        setProcessedWindows([]);
        if (settingsRef.current.enabled && durationRef.current > 0) {
          void runLoopRef.current();
        }
      }
    } catch {
      cuesRef.current = [];
      windowsRef.current = [];
      setCues([]);
      setProcessedWindows([]);
    }
  }, [cancelActiveWork]);

  // Load cached captions for the active video + model preset.
  useEffect(() => {
    let cancelled = false;
    cancelActiveWork();

    if (extractorVideoIdRef.current !== (video?.id ?? null)) {
      disposeExtractor();
    }

    if (!video) {
      setCues([]);
      setProcessedWindows([]);
      setCacheLoadedKey(null);
      setError(null);
      setStatus('idle');
      return;
    }

    const expectedKey = `${video.id}:${settings.modelPreset}`;
    setError(null);
    setCues([]);
    setProcessedWindows([]);
    setCacheLoadedKey(null);

    captionStore
      .get(video.id)
      .then((record) => {
        if (cancelled) return;
        if (record && record.modelPreset === settings.modelPreset) {
          setCues(record.cues);
          setProcessedWindows(record.processedWindows);
        } else {
          setCues([]);
          setProcessedWindows([]);
        }
        setCacheLoadedKey(expectedKey);
      })
      .catch(() => {
        if (cancelled) return;
        setCues([]);
        setProcessedWindows([]);
        setCacheLoadedKey(expectedKey);
      });

    return () => {
      cancelled = true;
    };
  }, [video?.id, settings.modelPreset, cancelActiveWork, disposeExtractor]);

  // Pick up updates written by the background folder preloader or card actions for the active video.
  useEffect(() => {
    return captionWorkerClient.subscribeCacheUpdated((updatedVideoId) => {
      const cur = videoRef.current;
      if (cur && cur.id === updatedVideoId) {
        if (ignoreNextSelfCacheEventRef.current) {
          ignoreNextSelfCacheEventRef.current = false;
          return;
        }
        void loadCacheForVideo(cur, settingsRef.current.modelPreset);
      }
    });
  }, [loadCacheForVideo]);

  // Track model loading progress & backend updates from the shared worker.
  useEffect(() => {
    const unsubProgress = captionWorkerClient.subscribeProgress((prog) => {
      if (settingsRef.current.enabled && !captionWorkerClient.isReady(settingsRef.current.modelPreset)) {
        setModelProgress(prog);
      } else if (!prog) {
        setModelProgress(null);
      }
    });
    const unsubState = captionWorkerClient.subscribeState((state) => {
      if (state.backend) setBackend(state.backend);
    });
    return () => {
      unsubProgress();
      unsubState();
    };
  }, []);

  useEffect(() => {
    return () => {
      cancelActiveWork();
      disposeExtractor();
    };
  }, [cancelActiveWork, disposeExtractor]);

  const persistCaptions = useCallback(
    (
      videoId: string,
      modelPreset: CaptionSettings['modelPreset'],
      nextCues: CaptionCue[],
      nextWindows: CaptionWindow[],
      knownDuration: number,
    ) => {
      const completed =
        knownDuration > 0 && isRangeCovered(nextWindows, 0, Math.max(0, knownDuration - 0.5));
      void captionStore
        .put({
          videoId,
          modelPreset,
          cues: nextCues,
          processedWindows: nextWindows,
          duration: knownDuration > 0 ? knownDuration : undefined,
          completed,
          updatedAt: Date.now(),
        })
        .then(() => {
          captionWorkerClient.emitCacheUpdated(videoId);
        })
        .catch(() => {});
    },
    [],
  );

  const findNextUncoveredWindow = useCallback((): {
    start: number;
    end: number;
    acceptEnd: number;
  } | null => {
    const dur = durationRef.current;
    if (!Number.isFinite(dur) || dur <= 0) return null;

    const cur = Math.max(0, Math.min(currentTimeRef.current, dur));
    const baseBucket = Math.floor(cur / CAPTION_CHUNK_STEP_SEC) * CAPTION_CHUNK_STEP_SEC;
    const maxLookaheadEnd = Math.min(dur, baseBucket + LOOKAHEAD_SEC);

    for (let start = baseBucket; start < maxLookaheadEnd - 0.05; start += CAPTION_CHUNK_STEP_SEC) {
      const acceptEnd = Math.min(dur, start + CAPTION_CHUNK_STEP_SEC);
      if (!isRangeCovered(windowsRef.current, start, acceptEnd)) {
        const end = Math.min(dur, start + CAPTION_CHUNK_DURATION_SEC);
        return { start, end, acceptEnd };
      }
    }
    return null;
  }, []);

  const runLoop = useCallback(async () => {
    const curVideo = videoRef.current;
    const curSettings = settingsRef.current;
    if (!curVideo || !curSettings.enabled) {
      setStatus('idle');
      return;
    }

    const expectedKey = `${curVideo.id}:${curSettings.modelPreset}`;
    if (cacheLoadedKey !== expectedKey || inFlightRef.current) return;

    inFlightRef.current = true;
    const gen = generationRef.current;
    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      if (!captionWorkerClient.isReady(curSettings.modelPreset)) {
        setStatus('loading-models');
        const resolvedBackend = await captionWorkerClient.initModels(
          curSettings.modelPreset,
          'high',
        );
        if (resolvedBackend) setBackend(resolvedBackend);
        if (gen !== generationRef.current || !settingsRef.current.enabled) return;
      }

      while (gen === generationRef.current && settingsRef.current.enabled) {
        const activeVid = videoRef.current;
        const activePreset = settingsRef.current.modelPreset;
        if (!activeVid || activeVid.id !== curVideo.id || activePreset !== curSettings.modelPreset) {
          break;
        }

        const nextWin = findNextUncoveredWindow();
        if (!nextWin) {
          setStatus('ready');
          break;
        }

        setStatus('extracting');

        if (!extractorRef.current || extractorVideoIdRef.current !== activeVid.id) {
          disposeExtractor();
          const file = await activeVid.handle.getFile();
          if (gen !== generationRef.current || !settingsRef.current.enabled) break;
          extractorRef.current = new VideoAudioExtractor(file);
          extractorVideoIdRef.current = activeVid.id;
        }

        const extracted = await extractorRef.current.extractChunk(nextWin.start, nextWin.end);
        if (gen !== generationRef.current || !settingsRef.current.enabled) break;

        let incomingCues: CaptionCue[] = [];
        if (extracted.hasSpeechEnergy && extracted.audio.length > 0) {
          setStatus('transcribing');
          const res = await captionWorkerClient.processChunk({
            priority: 'high',
            modelPreset: activePreset,
            numBeams: settingsRef.current.numBeams,
            chunkStartSec: nextWin.start,
            chunkEndSec: nextWin.end,
            audio: extracted.audio,
            signal: controller.signal,
          });
          if (res.backend) setBackend(res.backend);
          incomingCues = res.cues;
        }

        if (gen !== generationRef.current || !settingsRef.current.enabled) break;

        const nextCues = mergeCues(
          cuesRef.current,
          incomingCues,
          nextWin.start,
          nextWin.acceptEnd,
        );
        const nextWindows = mergeWindows([
          ...windowsRef.current,
          { start: nextWin.start, end: nextWin.acceptEnd },
        ]);

        cuesRef.current = nextCues;
        windowsRef.current = nextWindows;
        setCues(nextCues);
        setProcessedWindows(nextWindows);
        persistCaptions(activeVid.id, activePreset, nextCues, nextWindows, durationRef.current);
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return;
      }
      if (gen === generationRef.current) {
        setError(err instanceof Error ? err.message : 'Failed to generate captions.');
        setStatus('error');
      }
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      inFlightRef.current = false;
    }
  }, [cacheLoadedKey, disposeExtractor, findNextUncoveredWindow, persistCaptions]);

  runLoopRef.current = runLoop;

  useEffect(() => {
    if (!settings.enabled) {
      cancelActiveWork();
      setStatus('idle');
      setError(null);
      return;
    }

    if (!video || !activeCacheKey || cacheLoadedKey !== activeCacheKey) return;
    if (error || duration <= 0) return;

    void runLoop();
  }, [
    settings.enabled,
    settings.modelPreset,
    video,
    activeCacheKey,
    cacheLoadedKey,
    duration,
    Math.floor(currentTime / CAPTION_CHUNK_STEP_SEC),
    error,
    cancelActiveWork,
    runLoop,
  ]);

  const activeCue = useMemo(() => {
    if (!settings.enabled) return null;
    return findActiveCue(cues, currentTime);
  }, [settings.enabled, cues, currentTime]);

  const isCurrentTimePending = useMemo(() => {
    if (!settings.enabled || !video || duration <= 0 || error) return false;
    const clamped = Math.max(0, Math.min(currentTime, duration));
    const bucketStart = Math.floor(clamped / CAPTION_CHUNK_STEP_SEC) * CAPTION_CHUNK_STEP_SEC;
    const bucketEnd = Math.min(duration, bucketStart + CAPTION_CHUNK_STEP_SEC);
    return !isRangeCovered(processedWindows, bucketStart, bucketEnd);
  }, [settings.enabled, video, duration, error, currentTime, processedWindows]);

  const processedSeconds = useMemo(
    () => computeTotalCoveredSeconds(processedWindows),
    [processedWindows],
  );

  const wipeCachedCaptions = useCallback(async () => {
    if (!video) return;
    cancelActiveWork();
    cuesRef.current = [];
    windowsRef.current = [];
    setCues([]);
    setProcessedWindows([]);
    setError(null);
    await captionStore.delete(video.id).catch(() => {});
    ignoreNextSelfCacheEventRef.current = true;
    captionWorkerClient.emitCacheUpdated(video.id);
  }, [video, cancelActiveWork]);

  const deleteVideoCaptions = useCallback(async () => {
    await wipeCachedCaptions();
    setStatus('idle');
  }, [wipeCachedCaptions]);

  const resetVideoCaptions = useCallback(async () => {
    await wipeCachedCaptions();
    if (settingsRef.current.enabled) {
      void runLoop();
    }
  }, [wipeCachedCaptions, runLoop]);

  const retryCaptions = useCallback(() => {
    setError(null);
    cancelActiveWork();
    void runLoop();
  }, [cancelActiveWork, runLoop]);

  const exportSrt = useCallback(() => {
    if (!video || cuesRef.current.length === 0) return;
    downloadSrtFile(video.name, cuesRef.current, settingsRef.current.displayMode);
  }, [video]);

  return {
    cues,
    activeCue,
    status,
    backend,
    modelProgress,
    error,
    isCurrentTimePending,
    processedSeconds,
    deleteVideoCaptions,
    resetVideoCaptions,
    retryCaptions,
    exportSrt,
  };
}
