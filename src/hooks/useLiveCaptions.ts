import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { captionWorkerClient } from '../services/captionWorkerClient';
import { captionStore } from '../services/indexedDb';
import type {
  CaptionCue,
  CaptionEngineStatus,
  CaptionSettings,
  CaptionTrack,
  CaptionWindow,
} from '../types/captions';
import type { LibraryVideo } from '../types/video';
import {
  computeTotalCoveredSeconds,
  downloadSrtFile,
  findActiveCue,
} from '../utils/captions';
import {
  getSortedCaptionTracks,
  resolveActiveCaptionTrack,
  selectActiveTrackInRecord,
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
  settings,
}: UseLiveCaptionsOptions) {
  const [cues, setCues] = useState<CaptionCue[]>([]);
  const [processedWindows, setProcessedWindows] = useState<CaptionWindow[]>([]);
  const [tracks, setTracks] = useState<CaptionTrack[]>([]);
  const [activeTrackId, setActiveTrackId] = useState<string | null>(null);
  const [status, setStatus] = useState<CaptionEngineStatus>('idle');

  const cuesRef = useRef<CaptionCue[]>([]);
  cuesRef.current = cues;
  const tracksRef = useRef<CaptionTrack[]>(tracks);
  tracksRef.current = tracks;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const videoRef = useRef(video);
  videoRef.current = video;
  const ignoreNextSelfCacheEventRef = useRef(false);

  const applyLoadedTrack = useCallback(
    (allTracks: CaptionTrack[], active: CaptionTrack | undefined) => {
      tracksRef.current = allTracks;
      setTracks(allTracks);
      if (active) {
        cuesRef.current = active.cues;
        setActiveTrackId(active.trackId);
        setCues(active.cues);
        setProcessedWindows(active.processedWindows);
        setStatus(active.cues.length > 0 ? 'ready' : 'idle');
      } else {
        cuesRef.current = [];
        setActiveTrackId(null);
        setCues([]);
        setProcessedWindows([]);
        setStatus('idle');
      }
    },
    [],
  );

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
    tracks,
    activeTrackId,
    status,
    processedSeconds,
    selectTrack,
    exportSrt,
  };
}
