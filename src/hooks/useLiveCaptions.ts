import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { captionWorkerClient } from '../services/captionWorkerClient';
import { captionStore } from '../services/indexedDb';
import type {
  CaptionCue,
  CaptionEngineStatus,
  CaptionSettings,
  CaptionWindow,
} from '../types/captions';
import type { LibraryVideo } from '../types/video';
import {
  computeTotalCoveredSeconds,
  downloadSrtFile,
  findActiveCue,
  isRangeCovered,
} from '../utils/captions';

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
  const [error, setError] = useState<string | null>(null);
  const [isRetranslating, setIsRetranslating] = useState(false);

  const cuesRef = useRef<CaptionCue[]>([]);
  cuesRef.current = cues;
  const windowsRef = useRef<CaptionWindow[]>([]);
  windowsRef.current = processedWindows;
  const durationRef = useRef(duration);
  durationRef.current = duration;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const videoRef = useRef(video);
  videoRef.current = video;

  const retranslateAbortRef = useRef<AbortController | null>(null);
  const retranslateGenRef = useRef(0);
  const ignoreNextSelfCacheEventRef = useRef(false);

  const loadCacheForVideo = useCallback(
    async (targetVideo: LibraryVideo, preset: CaptionSettings['modelPreset']) => {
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
          setStatus(record.cues.length > 0 ? 'ready' : 'idle');
        } else {
          cuesRef.current = [];
          windowsRef.current = [];
          setCues([]);
          setProcessedWindows([]);
          setStatus('idle');
        }
      } catch {
        cuesRef.current = [];
        windowsRef.current = [];
        setCues([]);
        setProcessedWindows([]);
        setStatus('idle');
      }
    },
    [],
  );

  useEffect(() => {
    retranslateGenRef.current += 1;
    retranslateAbortRef.current?.abort();
    retranslateAbortRef.current = null;
    setIsRetranslating(false);
    setError(null);

    if (!video) {
      cuesRef.current = [];
      windowsRef.current = [];
      setCues([]);
      setProcessedWindows([]);
      setStatus('idle');
      return;
    }

    void loadCacheForVideo(video, settings.modelPreset);
  }, [video?.id, settings.modelPreset, loadCacheForVideo]);

  // Pick up subtitle updates written by Sub Queue or card actions.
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

  useEffect(() => {
    return captionWorkerClient.subscribeState((state) => {
      if (state.backend) setBackend(state.backend);
    });
  }, []);

  useEffect(() => {
    return () => {
      retranslateGenRef.current += 1;
      retranslateAbortRef.current?.abort();
    };
  }, []);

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
          ignoreNextSelfCacheEventRef.current = true;
          captionWorkerClient.emitCacheUpdated(videoId);
        })
        .catch(() => {});
    },
    [],
  );

  const deleteVideoCaptions = useCallback(async () => {
    if (!video) return;
    retranslateGenRef.current += 1;
    retranslateAbortRef.current?.abort();
    setIsRetranslating(false);
    cuesRef.current = [];
    windowsRef.current = [];
    setCues([]);
    setProcessedWindows([]);
    setError(null);
    setStatus('idle');
    await captionStore.delete(video.id).catch(() => {});
    ignoreNextSelfCacheEventRef.current = true;
    captionWorkerClient.emitCacheUpdated(video.id);
  }, [video]);

  const retranslateVideoCaptions = useCallback(async () => {
    const curVideo = videoRef.current;
    const existingCues = cuesRef.current;
    if (!curVideo || existingCues.length === 0) return;

    retranslateGenRef.current += 1;
    retranslateAbortRef.current?.abort();
    const gen = retranslateGenRef.current;
    const controller = new AbortController();
    retranslateAbortRef.current = controller;
    setError(null);
    setIsRetranslating(true);

    const activePreset = settingsRef.current.modelPreset;
    const activeTranslator = settingsRef.current.translatorEngine ?? 'opus-mt';

    try {
      const BATCH_SIZE = 12;
      const updatedCues = [...existingCues];

      for (let i = 0; i < updatedCues.length; i += BATCH_SIZE) {
        if (gen !== retranslateGenRef.current || videoRef.current?.id !== curVideo.id) {
          return;
        }
        const batch = updatedCues.slice(i, i + BATCH_SIZE);
        const contextBefore = updatedCues
          .slice(Math.max(0, i - 2), i)
          .map((c) => c.en);

        const translatedBatch = await captionWorkerClient.translateSegments({
          priority: 'high',
          translatorEngine: activeTranslator,
          chunkStartSec: batch[0].start,
          segments: batch.map((c) => ({ start: c.start, end: c.end, en: c.en })),
          contextBefore,
          signal: controller.signal,
        });

        for (let j = 0; j < translatedBatch.length; j++) {
          updatedCues[i + j] = {
            ...updatedCues[i + j],
            vi: translatedBatch[j].vi,
          };
        }

        cuesRef.current = [...updatedCues];
        setCues([...updatedCues]);
      }

      persistCaptions(
        curVideo.id,
        activePreset,
        updatedCues,
        windowsRef.current,
        durationRef.current,
      );
      setStatus('ready');
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setError(err instanceof Error ? err.message : 'Failed to re-translate captions.');
        setStatus('error');
      }
    } finally {
      if (retranslateAbortRef.current === controller) {
        retranslateAbortRef.current = null;
      }
      setIsRetranslating(false);
    }
  }, [persistCaptions]);

  const activeCue = useMemo(() => {
    if (!settings.enabled) return null;
    return findActiveCue(cues, currentTime);
  }, [settings.enabled, cues, currentTime]);

  const processedSeconds = useMemo(
    () => computeTotalCoveredSeconds(processedWindows),
    [processedWindows],
  );

  const exportSrt = useCallback(() => {
    if (!video || cuesRef.current.length === 0) return;
    downloadSrtFile(video.name, cuesRef.current, settingsRef.current.displayMode);
  }, [video]);

  return {
    cues,
    activeCue,
    status,
    backend,
    error,
    isRetranslating,
    processedSeconds,
    deleteVideoCaptions,
    retranslateVideoCaptions,
    exportSrt,
  };
}
