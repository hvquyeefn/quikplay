import { useCallback, useEffect, useRef, useState } from 'react';

const HOVER_DELAY_MS = 250;
const SEGMENT_RATIOS = [0.1, 0.3, 0.5, 0.7, 0.9] as const;
const SEGMENT_PLAY_MS = 2200;
const MIN_SEGMENTED_DURATION = 12;
const PREVIEW_PLAYBACK_RATE = 1.25;
const SCRUB_THROTTLE_MS = 100;

let activePreviewStopper: (() => void) | null = null;

interface UseVideoPreviewOptions {
  videoId: string;
  handle?: FileSystemFileHandle;
  streamUrl?: string;
  duration: number | null;
}

export function useVideoPreview({ videoId, handle, streamUrl, duration }: UseVideoPreviewOptions) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const attachVideoRef = useCallback((el: HTMLVideoElement | null) => {
    videoRef.current = el;
    if (el) {
      el.muted = true;
      el.defaultMuted = true;
      el.playsInline = true;
      el.setAttribute('muted', '');
      el.setAttribute('playsinline', '');
      el.setAttribute('webkit-playsinline', '');
    }
  }, []);
  const objectUrlRef = useRef<string | null>(null);
  const hoverTimerRef = useRef<number | null>(null);
  const scrubTimerRef = useRef<number | null>(null);
  const lastScrubAtRef = useRef<number>(0);
  const sessionTokenRef = useRef<number>(0);

  const segmentsRef = useRef<number[]>([]);
  const segmentIndexRef = useRef<number>(0);
  const isReadyRef = useRef<boolean>(false);
  const isSegmentedRef = useRef<boolean>(false);
  const isScrubbingRef = useRef<boolean>(false);

  const [isLoading, setIsLoading] = useState(false);
  const [isReady, setIsReady] = useState(false);
  const [hasError, setHasError] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewTime, setPreviewTime] = useState(0);
  const [previewDuration, setPreviewDuration] = useState<number>(duration ?? 0);
  const [isSegmented, setIsSegmented] = useState(false);
  const [activeSegment, setActiveSegment] = useState(0);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [scrubRatio, setScrubRatio] = useState<number | null>(null);

  useEffect(() => {
    if (duration != null && Number.isFinite(duration) && duration > 0) {
      setPreviewDuration((prev) => (prev > 0 ? prev : duration));
    }
  }, [duration]);

  const stopPreview = useCallback(() => {
    if (activePreviewStopper === stopPreview) {
      activePreviewStopper = null;
    }
    sessionTokenRef.current += 1;

    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    if (scrubTimerRef.current !== null) {
      window.clearTimeout(scrubTimerRef.current);
      scrubTimerRef.current = null;
    }

    const el = videoRef.current;
    if (el) {
      el.pause();
      el.removeAttribute('src');
      el.load();
    }

    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }

    segmentsRef.current = [];
    segmentIndexRef.current = 0;
    isReadyRef.current = false;
    isSegmentedRef.current = false;
    isScrubbingRef.current = false;

    setPreviewUrl(null);
    setIsLoading(false);
    setIsReady(false);
    setIsSegmented(false);
    setActiveSegment(0);
    setPreviewTime(0);
    setIsScrubbing(false);
    setScrubRatio(null);
  }, []);

  // Clean up on unmount or when the card switches to a different video.
  useEffect(() => {
    return () => {
      stopPreview();
    };
  }, [videoId, stopPreview]);

  // Cycle through evenly distributed highlight segments while hovering passively.
  useEffect(() => {
    if (!isReady || !isSegmented || isScrubbing) return;
    const segments = segmentsRef.current;
    if (segments.length <= 1) return;

    const timer = window.setInterval(() => {
      const el = videoRef.current;
      if (!el) return;
      const nextIndex = (segmentIndexRef.current + 1) % segments.length;
      segmentIndexRef.current = nextIndex;
      setActiveSegment(nextIndex);
      el.currentTime = segments[nextIndex];
    }, SEGMENT_PLAY_MS);

    return () => window.clearInterval(timer);
  }, [isReady, isSegmented, isScrubbing]);

  const startPreview = useCallback(
    (immediate = false) => {
      if (hoverTimerRef.current !== null) {
        window.clearTimeout(hoverTimerRef.current);
        hoverTimerRef.current = null;
      }

      if (activePreviewStopper && activePreviewStopper !== stopPreview) {
        activePreviewStopper();
      }
      activePreviewStopper = stopPreview;

      setHasError(false);
      const token = ++sessionTokenRef.current;

      const load = async () => {
        if (sessionTokenRef.current !== token) return;
        setIsLoading(true);
        try {
          if (handle) {
            const file = await handle.getFile();
            if (sessionTokenRef.current !== token) return;

            if (objectUrlRef.current) {
              URL.revokeObjectURL(objectUrlRef.current);
            }
            const url = URL.createObjectURL(file);
            objectUrlRef.current = url;
            setPreviewUrl(url);
          } else if (streamUrl) {
            setPreviewUrl(streamUrl);
          } else {
            setIsLoading(false);
            setHasError(true);
          }
        } catch {
          if (sessionTokenRef.current !== token) return;
          setIsLoading(false);
          setHasError(true);
        }
      };

      if (immediate) {
        void load();
      } else {
        hoverTimerRef.current = window.setTimeout(() => {
          hoverTimerRef.current = null;
          void load();
        }, HOVER_DELAY_MS);
      }
    },
    [handle, streamUrl, stopPreview],
  );

  const onMouseEnter = useCallback(() => {
    startPreview(false);
  }, [startPreview]);

  const onMouseLeave = useCallback(() => {
    stopPreview();
  }, [stopPreview]);

  const onLoadedMetadata = useCallback(() => {
    const el = videoRef.current;
    if (!el) return;

    const vidDuration = el.duration;
    if (!Number.isFinite(vidDuration) || vidDuration <= 0) {
      setHasError(true);
      stopPreview();
      return;
    }

    setPreviewDuration(vidDuration);
    el.playbackRate = PREVIEW_PLAYBACK_RATE;

    const segmented = vidDuration > MIN_SEGMENTED_DURATION;
    isSegmentedRef.current = segmented;
    setIsSegmented(segmented);

    if (segmented) {
      const segments = SEGMENT_RATIOS.map((ratio) => ratio * vidDuration);
      segmentsRef.current = segments;
      segmentIndexRef.current = 0;
      setActiveSegment(0);
      setPreviewTime(segments[0]);
      el.currentTime = segments[0];
    } else {
      segmentsRef.current = [0];
      segmentIndexRef.current = 0;
      setActiveSegment(0);
      setPreviewTime(0);
      if (el.readyState >= 2) {
        isReadyRef.current = true;
        setIsReady(true);
        setIsLoading(false);
        el.play().catch(() => {});
      }
    }
  }, [stopPreview]);

  const onCanPlay = useCallback(() => {
    const el = videoRef.current;
    if (!el || isSegmentedRef.current || isReadyRef.current) return;

    isReadyRef.current = true;
    setIsReady(true);
    setIsLoading(false);
    if (!isScrubbingRef.current) {
      el.play().catch(() => {});
    }
  }, []);

  const onSeeked = useCallback(() => {
    const el = videoRef.current;
    if (!el) return;

    if (!isReadyRef.current) {
      isReadyRef.current = true;
      setIsReady(true);
      setIsLoading(false);
    }

    if (!isScrubbingRef.current) {
      el.play().catch(() => {});
    }
  }, []);

  const onTimeUpdate = useCallback(() => {
    const el = videoRef.current;
    if (!el || isScrubbingRef.current) return;
    setPreviewTime(el.currentTime);
  }, []);

  const onEnded = useCallback(() => {
    const el = videoRef.current;
    if (!el) return;
    if (isSegmentedRef.current && segmentsRef.current.length > 0) {
      segmentIndexRef.current = 0;
      setActiveSegment(0);
      el.currentTime = segmentsRef.current[0];
    }
  }, []);

  const onError = useCallback(() => {
    setHasError(true);
    stopPreview();
  }, [stopPreview]);

  const onScrubMove = useCallback(
    (clientX: number, rect: DOMRect) => {
      const el = videoRef.current;
      if (!el || !isReadyRef.current || rect.width <= 0) return;

      const total = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : previewDuration;
      if (total <= 0) return;

      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      const targetTime = ratio * total;

      if (!isScrubbingRef.current) {
        isScrubbingRef.current = true;
        setIsScrubbing(true);
        el.pause();
      }

      setScrubRatio(ratio);
      setPreviewTime(targetTime);

      const now = performance.now();
      const applySeek = () => {
        if (videoRef.current && isScrubbingRef.current) {
          videoRef.current.currentTime = targetTime;
        }
      };

      if (scrubTimerRef.current !== null) {
        window.clearTimeout(scrubTimerRef.current);
        scrubTimerRef.current = null;
      }

      if (now - lastScrubAtRef.current >= SCRUB_THROTTLE_MS) {
        lastScrubAtRef.current = now;
        applySeek();
      } else {
        scrubTimerRef.current = window.setTimeout(() => {
          lastScrubAtRef.current = performance.now();
          applySeek();
        }, SCRUB_THROTTLE_MS);
      }
    },
    [previewDuration],
  );

  const onScrubLeave = useCallback(() => {
    if (!isScrubbingRef.current) return;
    isScrubbingRef.current = false;
    setIsScrubbing(false);
    setScrubRatio(null);

    if (scrubTimerRef.current !== null) {
      window.clearTimeout(scrubTimerRef.current);
      scrubTimerRef.current = null;
    }

    const el = videoRef.current;
    if (!el || !isReadyRef.current) return;

    // Snap segment index to whichever highlight checkpoint is closest to the scrubbed spot.
    if (isSegmentedRef.current && segmentsRef.current.length > 0) {
      const current = el.currentTime;
      let nearestIdx = 0;
      let bestDiff = Infinity;
      segmentsRef.current.forEach((segTime, idx) => {
        const diff = Math.abs(segTime - current);
        if (diff < bestDiff) {
          bestDiff = diff;
          nearestIdx = idx;
        }
      });
      segmentIndexRef.current = nearestIdx;
      setActiveSegment(nearestIdx);
    }

    el.play().catch(() => {});
  }, []);

  return {
    videoRef: attachVideoRef,
    previewUrl,
    isLoading,
    isReady,
    hasError,
    previewTime,
    previewDuration,
    isSegmented,
    activeSegment,
    segmentRatios: SEGMENT_RATIOS,
    isScrubbing,
    scrubRatio,
    startPreview,
    stopPreview,
    handlers: {
      onMouseEnter,
      onMouseLeave,
      onLoadedMetadata,
      onCanPlay,
      onSeeked,
      onTimeUpdate,
      onEnded,
      onError,
      onScrubMove,
      onScrubLeave,
    },
  };
}
