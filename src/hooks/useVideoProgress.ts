import { useCallback, useEffect, useRef, useState } from 'react';
import { progressStore } from '../services/indexedDb';
import type { VideoProgress } from '../types/video';

const AUTOSAVE_INTERVAL_MS = 3000;
const COMPLETED_THRESHOLD = 0.95;

interface UseVideoProgressOptions {
  videoId: string | null;
  videoRef: React.RefObject<HTMLVideoElement>;
  onSaved?: (progress: VideoProgress) => void;
}

export function useVideoProgress({ videoId, videoRef, onSaved }: UseVideoProgressOptions) {
  const [savedProgress, setSavedProgress] = useState<VideoProgress | null>(null);
  // Identifies the video for which `savedProgress` has finished loading. This
  // avoids treating a previous video's value as the selected video's progress
  // while IndexedDB is resolving the next lookup.
  const [loadedProgressVideoId, setLoadedProgressVideoId] = useState<string | null>(null);
  const [isLoadingProgress, setIsLoadingProgress] = useState(false);
  const lastSaveRef = useRef(0);

  // Load any saved progress whenever the active video changes.
  useEffect(() => {
    if (!videoId) {
      setSavedProgress(null);
      setLoadedProgressVideoId(null);
      return;
    }
    let cancelled = false;
    setIsLoadingProgress(true);
    progressStore
      .get(videoId)
      .then((progress) => {
        if (!cancelled) {
          setSavedProgress(progress ?? null);
          setLoadedProgressVideoId(videoId);
        }
      })
      .finally(() => {
        if (!cancelled) setIsLoadingProgress(false);
      });
    return () => {
      cancelled = true;
    };
  }, [videoId]);

  const persist = useCallback(
    async (currentTime: number, duration: number) => {
      if (!videoId || !Number.isFinite(duration) || duration <= 0) return;

      const ratio = currentTime / duration;
      const progress: VideoProgress = {
        videoId,
        currentTime,
        duration,
        progress: Math.min(100, Math.max(0, ratio * 100)),
        completed: ratio >= COMPLETED_THRESHOLD,
        updatedAt: Date.now(),
        lastPlayedAt: Date.now(),
      };

      await progressStore.put(progress);
      setSavedProgress(progress);
      onSaved?.(progress);
    },
    [videoId, onSaved],
  );

  // Autosave on a timer plus on pause/seek/ended, without depending fully on
  // beforeunload (which is not guaranteed to fire).
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !videoId) return;

    const maybeSave = (force = false) => {
      const now = Date.now();
      if (!force && now - lastSaveRef.current < AUTOSAVE_INTERVAL_MS) return;
      lastSaveRef.current = now;
      persist(video.currentTime, video.duration);
    };

    const handleTimeUpdate = () => maybeSave(false);
    const handlePause = () => maybeSave(true);
    const handleSeeked = () => maybeSave(true);
    const handleEnded = () => maybeSave(true);

    video.addEventListener('timeupdate', handleTimeUpdate);
    video.addEventListener('pause', handlePause);
    video.addEventListener('seeked', handleSeeked);
    video.addEventListener('ended', handleEnded);

    const handleBeforeUnload = () => maybeSave(true);
    window.addEventListener('beforeunload', handleBeforeUnload);

    return () => {
      video.removeEventListener('timeupdate', handleTimeUpdate);
      video.removeEventListener('pause', handlePause);
      video.removeEventListener('seeked', handleSeeked);
      video.removeEventListener('ended', handleEnded);
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [videoId, videoRef, persist]);

  return { savedProgress, loadedProgressVideoId, isLoadingProgress, persist };
}
