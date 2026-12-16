import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { captionWorkerClient } from '../services/captionWorkerClient';
import { captionStore } from '../services/indexedDb';
import {
  MAX_BEAM_SIZE,
  MAX_TRANSLATOR_ENGINE,
  type CaptionCue,
  type CaptionEngineStatus,
  type CaptionModelProgress,
  type CaptionSettings,
  type CaptionTrack,
  type CaptionWindow,
  type WhisperModelPreset,
} from '../types/captions';
import type { LibraryVideo } from '../types/video';
import {
  computeTotalCoveredSeconds,
  downloadSrtFile,
  findActiveCue,
  isRangeCovered,
} from '../utils/captions';
import {
  getCaptionTrackId,
  getSortedCaptionTracks,
  removeTrackFromRecord,
  resolveActiveCaptionTrack,
  selectActiveTrackInRecord,
  upsertTrackIntoRecord,
} from '../utils/captionTracks';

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
  const [cachedModelPreset, setCachedModelPreset] = useState<WhisperModelPreset | null>(null);
  const [tracks, setTracks] = useState<CaptionTrack[]>([]);
  const [activeTrackId, setActiveTrackId] = useState<string | null>(null);
  const [status, setStatus] = useState<CaptionEngineStatus>('idle');
  const [backend, setBackend] = useState<'webgpu' | 'wasm' | null>(() =>
    captionWorkerClient.getBackend(),
  );
  const [translatorBackend, setTranslatorBackend] = useState<'webgpu' | 'wasm' | null>(() =>
    captionWorkerClient.getTranslatorBackend(),
  );
  const [error, setError] = useState<string | null>(null);
  const [isRetranslating, setIsRetranslating] = useState(false);
  const [retranslateProgress, setRetranslateProgress] = useState<CaptionModelProgress | null>(null);

  const cuesRef = useRef<CaptionCue[]>([]);
  cuesRef.current = cues;
  const windowsRef = useRef<CaptionWindow[]>([]);
  windowsRef.current = processedWindows;
  const cachedPresetRef = useRef<WhisperModelPreset | null>(cachedModelPreset);
  cachedPresetRef.current = cachedModelPreset;
  const tracksRef = useRef<CaptionTrack[]>(tracks);
  tracksRef.current = tracks;
  const activeTrackIdRef = useRef<string | null>(activeTrackId);
  activeTrackIdRef.current = activeTrackId;
  const durationRef = useRef(duration);
  durationRef.current = duration;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const videoRef = useRef(video);
  videoRef.current = video;
  const isRetranslatingRef = useRef(false);
  isRetranslatingRef.current = isRetranslating;

  const retranslateAbortRef = useRef<AbortController | null>(null);
  const retranslateGenRef = useRef(0);
  const ignoreNextSelfCacheEventRef = useRef(false);

  const applyLoadedTrack = useCallback((allTracks: CaptionTrack[], active: CaptionTrack | undefined) => {
    tracksRef.current = allTracks;
    setTracks(allTracks);
    if (active) {
      activeTrackIdRef.current = active.trackId;
      cuesRef.current = active.cues;
      windowsRef.current = active.processedWindows;
      cachedPresetRef.current = active.modelPreset;
      setActiveTrackId(active.trackId);
      setCues(active.cues);
      setProcessedWindows(active.processedWindows);
      setCachedModelPreset(active.modelPreset);
      setStatus(active.cues.length > 0 ? 'ready' : 'idle');
    } else {
      activeTrackIdRef.current = null;
      cuesRef.current = [];
      windowsRef.current = [];
      cachedPresetRef.current = null;
      setActiveTrackId(null);
      setCues([]);
      setProcessedWindows([]);
      setCachedModelPreset(null);
      setStatus('idle');
    }
  }, []);

  const loadCacheForVideo = useCallback(
    async (targetVideo: LibraryVideo) => {
      try {
        const record = await captionStore.get(targetVideo.id);
        if (videoRef.current?.id !== targetVideo.id) {
          return;
        }
        if (record) {
          const allTracks = getSortedCaptionTracks(record);
          const active = resolveActiveCaptionTrack(record, settingsRef.current);
          applyLoadedTrack(allTracks, active);
        } else {
          applyLoadedTrack([], undefined);
        }
      } catch {
        applyLoadedTrack([], undefined);
      }
    },
    [applyLoadedTrack],
  );

  useEffect(() => {
    retranslateGenRef.current += 1;
    retranslateAbortRef.current?.abort();
    retranslateAbortRef.current = null;
    isRetranslatingRef.current = false;
    setIsRetranslating(false);
    setRetranslateProgress(null);
    setError(null);

    if (!video) {
      applyLoadedTrack([], undefined);
      return;
    }

    void loadCacheForVideo(video);
  }, [video?.id, loadCacheForVideo, applyLoadedTrack]);

  // Pick up subtitle updates written by Sub Queue or card actions.
  useEffect(() => {
    return captionWorkerClient.subscribeCacheUpdated((updatedVideoId) => {
      const cur = videoRef.current;
      if (cur && cur.id === updatedVideoId) {
        if (ignoreNextSelfCacheEventRef.current) {
          ignoreNextSelfCacheEventRef.current = false;
          return;
        }
        void loadCacheForVideo(cur);
      }
    });
  }, [loadCacheForVideo]);

  useEffect(() => {
    const unsubState = captionWorkerClient.subscribeState((state) => {
      if (state.backend) setBackend(state.backend);
      if (state.translatorBackend) setTranslatorBackend(state.translatorBackend);
    });
    const unsubProgress = captionWorkerClient.subscribeProgress((prog) => {
      if (isRetranslatingRef.current) {
        setRetranslateProgress(prog);
      } else if (!prog) {
        setRetranslateProgress(null);
      }
    });
    return () => {
      unsubState();
      unsubProgress();
    };
  }, []);

  useEffect(() => {
    return () => {
      retranslateGenRef.current += 1;
      retranslateAbortRef.current?.abort();
    };
  }, []);

  const persistTrackCaptions = useCallback(
    async (
      videoId: string,
      trackConfig: {
        trackId: string;
        modelPreset: CaptionSettings['modelPreset'];
        numBeams: CaptionSettings['numBeams'];
        translatorEngine: CaptionSettings['translatorEngine'];
      },
      nextCues: CaptionCue[],
      nextWindows: CaptionWindow[],
      knownDuration: number,
    ) => {
      const completed =
        knownDuration > 0 && isRangeCovered(nextWindows, 0, Math.max(0, knownDuration - 0.5));
      const existing = await captionStore.get(videoId).catch(() => undefined);
      const nextTrack: CaptionTrack = {
        trackId: trackConfig.trackId,
        modelPreset: trackConfig.modelPreset,
        numBeams: trackConfig.numBeams ?? MAX_BEAM_SIZE,
        translatorEngine: trackConfig.translatorEngine ?? MAX_TRANSLATOR_ENGINE,
        cues: nextCues,
        processedWindows: nextWindows,
        duration: knownDuration > 0 ? knownDuration : existing?.duration,
        completed,
        updatedAt: Date.now(),
      };
      const updated = upsertTrackIntoRecord(existing, videoId, nextTrack, { setActive: true });
      await captionStore.put(updated).catch(() => {});
      tracksRef.current = getSortedCaptionTracks(updated);
      setTracks(tracksRef.current);
      ignoreNextSelfCacheEventRef.current = true;
      captionWorkerClient.emitCacheUpdated(videoId);
    },
    [],
  );

  const selectTrack = useCallback(
    async (trackId: string) => {
      const curVideo = videoRef.current;
      if (!curVideo) return;
      const picked = tracksRef.current.find((t) => t.trackId === trackId);
      if (picked) {
        applyLoadedTrack(tracksRef.current, picked);
      }
      const existing = await captionStore.get(curVideo.id).catch(() => undefined);
      if (!existing) return;
      const updated = selectActiveTrackInRecord(existing, trackId);
      if (!updated) return;
      await captionStore.put(updated).catch(() => {});
      ignoreNextSelfCacheEventRef.current = true;
      captionWorkerClient.emitCacheUpdated(curVideo.id);
    },
    [applyLoadedTrack],
  );

  const deleteTrack = useCallback(
    async (trackId?: string) => {
      const curVideo = videoRef.current;
      if (!curVideo) return;
      const targetTrackId = trackId ?? activeTrackIdRef.current;
      if (!targetTrackId) return;

      if (targetTrackId === activeTrackIdRef.current) {
        retranslateGenRef.current += 1;
        retranslateAbortRef.current?.abort();
        isRetranslatingRef.current = false;
        setIsRetranslating(false);
        setRetranslateProgress(null);
      }

      const existing = await captionStore.get(curVideo.id).catch(() => undefined);
      if (!existing) return;

      const updated = removeTrackFromRecord(existing, targetTrackId);
      if (updated) {
        await captionStore.put(updated).catch(() => {});
        const nextTracks = getSortedCaptionTracks(updated);
        const nextActive = resolveActiveCaptionTrack(updated, settingsRef.current);
        applyLoadedTrack(nextTracks, nextActive);
      } else {
        applyLoadedTrack([], undefined);
        await captionStore.delete(curVideo.id).catch(() => {});
      }
      ignoreNextSelfCacheEventRef.current = true;
      captionWorkerClient.emitCacheUpdated(curVideo.id);
    },
    [applyLoadedTrack],
  );

  const deleteVideoCaptions = useCallback(async () => {
    if (!video) return;
    retranslateGenRef.current += 1;
    retranslateAbortRef.current?.abort();
    isRetranslatingRef.current = false;
    setIsRetranslating(false);
    setRetranslateProgress(null);
    applyLoadedTrack([], undefined);
    setError(null);
    await captionStore.delete(video.id).catch(() => {});
    ignoreNextSelfCacheEventRef.current = true;
    captionWorkerClient.emitCacheUpdated(video.id);
  }, [video, applyLoadedTrack]);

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
    isRetranslatingRef.current = true;
    setIsRetranslating(true);
    setRetranslateProgress(null);

    const activeTrack = tracksRef.current.find((t) => t.trackId === activeTrackIdRef.current);
    const recordPreset = activeTrack?.modelPreset ?? cachedPresetRef.current ?? settingsRef.current.modelPreset;
    const recordBeams = activeTrack?.numBeams ?? settingsRef.current.numBeams ?? MAX_BEAM_SIZE;
    const activeTranslator =
      settingsRef.current.translatorEngine ??
      activeTrack?.translatorEngine ??
      MAX_TRANSLATOR_ENGINE;
    const targetTrackId =
      activeTrack?.trackId ??
      getCaptionTrackId({
        modelPreset: recordPreset,
        numBeams: recordBeams,
        translatorEngine: activeTrack?.translatorEngine ?? activeTranslator,
      });

    try {
      const BATCH_SIZE = 12;
      const updatedCues = [...existingCues];

      for (let i = 0; i < updatedCues.length; i += BATCH_SIZE) {
        if (gen !== retranslateGenRef.current || videoRef.current?.id !== curVideo.id) {
          return;
        }
        const batch = updatedCues.slice(i, i + BATCH_SIZE);
        const contextBefore = updatedCues
          .slice(Math.max(0, i - 3), i)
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

      await persistTrackCaptions(
        curVideo.id,
        {
          trackId: targetTrackId,
          modelPreset: recordPreset,
          numBeams: recordBeams,
          translatorEngine: activeTrack?.translatorEngine ?? activeTranslator,
        },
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
      isRetranslatingRef.current = false;
      setIsRetranslating(false);
      setRetranslateProgress(null);
    }
  }, [persistTrackCaptions]);

  const activeCue = useMemo(() => {
    if (!settings.enabled) return null;
    return findActiveCue(cues, currentTime);
  }, [settings.enabled, cues, currentTime]);

  const processedSeconds = useMemo(
    () => computeTotalCoveredSeconds(processedWindows),
    [processedWindows],
  );

  const isCompleted = useMemo(
    () => duration > 0 && isRangeCovered(processedWindows, 0, Math.max(0, duration - 0.5)),
    [processedWindows, duration],
  );

  const exportSrt = useCallback(() => {
    if (!video || cuesRef.current.length === 0) return;
    downloadSrtFile(video.name, cuesRef.current, settingsRef.current.displayMode);
  }, [video]);

  return {
    cues,
    activeCue,
    tracks,
    activeTrackId,
    cachedModelPreset,
    status,
    backend,
    translatorBackend,
    error,
    isRetranslating,
    retranslateProgress,
    processedSeconds,
    isCompleted,
    selectTrack,
    deleteTrack,
    deleteVideoCaptions,
    retranslateVideoCaptions,
    exportSrt,
  };
}
