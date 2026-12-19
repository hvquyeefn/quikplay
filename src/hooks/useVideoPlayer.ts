import { useCallback, useEffect, useRef, useState } from 'react';

export const SMALL_PLAYER_WIDTH = 480;
export const MIN_PIP_WIDTH = 260;

interface UseVideoPlayerOptions {
  playbackRate?: number;
  onPlaybackRateChange?: (rate: number) => void;
}

export function computeMaxPipWidth(aspectRatio: number): number {
  if (typeof window === 'undefined') return 960;
  const maxByViewportWidth = Math.max(MIN_PIP_WIDTH, window.innerWidth - 32);
  const maxByViewportHeight = Math.max(
    MIN_PIP_WIDTH,
    Math.floor((window.innerHeight - 64) * aspectRatio),
  );
  return Math.max(MIN_PIP_WIDTH, Math.min(1200, maxByViewportWidth, maxByViewportHeight));
}

export function useVideoPlayer(options: UseVideoPlayerOptions = {}) {
  const { playbackRate: controlledPlaybackRate, onPlaybackRateChange } = options;
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [videoElement, setVideoElement] = useState<HTMLVideoElement | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  const attachVideoRef = useCallback((node: HTMLVideoElement | null) => {
    videoRef.current = node;
    setVideoElement(node);
  }, []);

  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [videoAspectRatio, setVideoAspectRatio] = useState(16 / 9);
  const [internalPlaybackRate, setInternalPlaybackRate] = useState(1);
  const playbackRate = controlledPlaybackRate ?? internalPlaybackRate;
  const playbackRateRef = useRef(playbackRate);
  playbackRateRef.current = playbackRate;
  const [isDomFullscreen, setIsDomFullscreen] = useState(false);
  const [isWebFullscreen, setIsWebFullscreen] = useState(false);
  const [isNativeVideoFullscreen, setIsNativeVideoFullscreen] = useState(false);
  const isFullscreen = isDomFullscreen || isWebFullscreen || isNativeVideoFullscreen;
  const [pipMode, setPipMode] = useState<'none' | 'auto' | 'manual'>('none');
  const isPipActive = pipMode !== 'none';
  const [pipWidth, setPipWidth] = useState(SMALL_PLAYER_WIDTH);
  const [viewportTick, setViewportTick] = useState(0);
  const isPipSupported = true;
  const togglePlayInterceptorRef = useRef<(() => boolean) | null>(null);

  const registerTogglePlayInterceptor = useCallback((fn: (() => boolean) | null) => {
    togglePlayInterceptorRef.current = fn;
  }, []);

  const resetPlaybackState = useCallback(() => {
    setIsPlaying(false);
    setCurrentTime(0);
    setDuration(0);
  }, []);

  useEffect(() => {
    const onWindowResize = () => setViewportTick((t) => t + 1);
    window.addEventListener('resize', onWindowResize);
    return () => window.removeEventListener('resize', onWindowResize);
  }, []);

  useEffect(() => {
    const video = videoElement;
    if (!video) {
      resetPlaybackState();
      return;
    }

    const applyPlaybackRate = () => {
      const target = playbackRateRef.current;
      if (Math.abs(video.playbackRate - target) > 0.001) {
        video.playbackRate = target;
      }
    };

    const syncAspectRatio = () => {
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        setVideoAspectRatio(video.videoWidth / video.videoHeight);
      }
    };

    const onPlay = () => {
      applyPlaybackRate();
      setIsPlaying(true);
    };
    const onPause = () => setIsPlaying(false);
    const onEnded = () => setIsPlaying(false);
    const onTimeUpdate = () => setCurrentTime(video.currentTime);
    const onSeeked = () => setCurrentTime(video.currentTime);
    const onLoadedMetadata = () => {
      applyPlaybackRate();
      syncAspectRatio();
      setDuration(Number.isFinite(video.duration) ? video.duration : 0);
      setCurrentTime(Number.isFinite(video.currentTime) ? video.currentTime : 0);
    };
    const onCanPlay = () => {
      applyPlaybackRate();
      syncAspectRatio();
    };
    const onDurationChange = () => {
      setDuration(Number.isFinite(video.duration) ? video.duration : 0);
    };
    const onEmptied = () => {
      resetPlaybackState();
    };

    // Rely on device volume: keep the <video> element unmuted at full level.
    video.volume = 1;
    video.muted = false;
    applyPlaybackRate();

    video.addEventListener('play', onPlay);
    video.addEventListener('pause', onPause);
    video.addEventListener('ended', onEnded);
    video.addEventListener('timeupdate', onTimeUpdate);
    video.addEventListener('seeked', onSeeked);
    video.addEventListener('loadedmetadata', onLoadedMetadata);
    video.addEventListener('canplay', onCanPlay);
    const onWebkitBeginFullscreen = () => {
      setIsNativeVideoFullscreen(true);
      const wantCaptions = video.dataset.captionsEnabled === 'true';
      for (let i = 0; i < video.textTracks.length; i++) {
        video.textTracks[i].mode = wantCaptions ? 'showing' : 'disabled';
      }
    };
    const onWebkitEndFullscreen = () => {
      setIsNativeVideoFullscreen(false);
      for (let i = 0; i < video.textTracks.length; i++) {
        video.textTracks[i].mode = 'hidden';
      }
    };

    video.addEventListener('durationchange', onDurationChange);
    video.addEventListener('emptied', onEmptied);
    video.addEventListener('webkitbeginfullscreen', onWebkitBeginFullscreen);
    video.addEventListener('webkitendfullscreen', onWebkitEndFullscreen);

    return () => {
      video.removeEventListener('play', onPlay);
      video.removeEventListener('pause', onPause);
      video.removeEventListener('ended', onEnded);
      video.removeEventListener('timeupdate', onTimeUpdate);
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('loadedmetadata', onLoadedMetadata);
      video.removeEventListener('canplay', onCanPlay);
      video.removeEventListener('durationchange', onDurationChange);
      video.removeEventListener('emptied', onEmptied);
      video.removeEventListener('webkitbeginfullscreen', onWebkitBeginFullscreen);
      video.removeEventListener('webkitendfullscreen', onWebkitEndFullscreen);
    };
  }, [videoElement, resetPlaybackState]);

  useEffect(() => {
    const video = videoElement ?? videoRef.current;
    if (video && Math.abs(video.playbackRate - playbackRate) > 0.001) {
      video.playbackRate = playbackRate;
    }
  }, [videoElement, playbackRate]);

  useEffect(() => {
    const onFullscreenChange = () => {
      setIsDomFullscreen(document.fullscreenElement === containerRef.current);
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange);
  }, []);

  useEffect(() => {
    if (isFullscreen) {
      const orientation = screen?.orientation as
        | (ScreenOrientation & { lock?: (o: string) => Promise<void> })
        | undefined;
      if (orientation?.lock && isDomFullscreen) {
        const target =
          videoAspectRatio > 1.02
            ? 'landscape'
            : videoAspectRatio < 0.98
              ? 'portrait'
              : null;
        if (target) {
          orientation.lock(target).catch(() => {});
        }
      }
      return;
    }

    const orientation = screen?.orientation as
      | (ScreenOrientation & { unlock?: () => void })
      | undefined;
    try {
      orientation?.unlock?.();
    } catch {
      // ignore unsupported orientation unlock
    }
  }, [isFullscreen, isDomFullscreen, videoAspectRatio]);

  useEffect(() => {
    if (!isWebFullscreen) return;
    const prevHtmlOverflow = document.documentElement.style.overflow;
    const prevBodyOverflow = document.body.style.overflow;
    document.documentElement.style.overflow = 'hidden';
    document.body.style.overflow = 'hidden';

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsWebFullscreen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);

    return () => {
      document.documentElement.style.overflow = prevHtmlOverflow;
      document.body.style.overflow = prevBodyOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [isWebFullscreen]);

  const play = useCallback(() => videoRef.current?.play().catch(() => {}), []);
  const pause = useCallback(() => videoRef.current?.pause(), []);
  const togglePlay = useCallback(() => {
    if (togglePlayInterceptorRef.current?.()) {
      return;
    }
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) video.play().catch(() => {});
    else video.pause();
  }, []);

  const seekTo = useCallback((time: number) => {
    const video = videoRef.current;
    if (!video) return;
    video.currentTime = Math.min(Math.max(time, 0), video.duration || time);
  }, []);

  const seekBy = useCallback(
    (deltaSeconds: number) => {
      const video = videoRef.current;
      if (!video) return;
      seekTo(video.currentTime + deltaSeconds);
    },
    [seekTo],
  );

  const changePlaybackRate = useCallback(
    (rate: number) => {
      const video = videoRef.current;
      if (video) {
        video.playbackRate = rate;
      }
      if (onPlaybackRateChange) {
        onPlaybackRateChange(rate);
      } else {
        setInternalPlaybackRate(rate);
      }
    },
    [onPlaybackRateChange],
  );

  const exitPip = useCallback(async () => {
    setPipMode('none');
  }, []);

  const setAutoPip = useCallback((active: boolean) => {
    setPipMode((prev) => {
      if (active) {
        return prev === 'none' ? 'auto' : prev;
      }
      return prev === 'auto' ? 'none' : prev;
    });
  }, []);

  const togglePip = useCallback(async () => {
    if (!videoRef.current) return;
    if (document.fullscreenElement) {
      await document.exitFullscreen().catch(() => {});
    }
    setIsWebFullscreen(false);
    setPipMode((prev) => (prev === 'none' ? 'manual' : 'none'));
  }, []);

  const exitFullscreen = useCallback(async () => {
    setIsWebFullscreen(false);
    if (document.fullscreenElement) {
      await document.exitFullscreen().catch(() => {});
    }
  }, []);

  const toggleFullscreen = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
      return;
    }
    if (isWebFullscreen) {
      setIsWebFullscreen(false);
      return;
    }

    setPipMode('none');
    if (typeof container.requestFullscreen === 'function') {
      container.requestFullscreen().catch(() => {
        setIsWebFullscreen(true);
      });
    } else {
      setIsWebFullscreen(true);
    }
  }, [isWebFullscreen]);

  const updatePipWidth = useCallback(
    (nextWidth: number) => {
      const maxW = computeMaxPipWidth(videoAspectRatio);
      setPipWidth(Math.round(Math.min(maxW, Math.max(MIN_PIP_WIDTH, nextWidth))));
    },
    [videoAspectRatio],
  );

  // Recompute clamped PiP dimensions whenever viewport or video aspect ratio changes.
  void viewportTick;
  const maxPipWidth = computeMaxPipWidth(videoAspectRatio);
  const effectivePipWidth = Math.min(maxPipWidth, Math.max(MIN_PIP_WIDTH, pipWidth));
  const pipHeight = isPipActive ? Math.round(effectivePipWidth / videoAspectRatio) : 0;

  return {
    videoRef,
    attachVideoRef,
    containerRef,
    resetPlaybackState,
    isPlaying,
    currentTime,
    duration,
    videoAspectRatio,
    playbackRate,
    isFullscreen,
    isWebFullscreen,
    isNativeVideoFullscreen,
    isPipActive,
    isPipSupported,
    pipWidth: effectivePipWidth,
    pipHeight,
    setPipWidth: updatePipWidth,
    play,
    pause,
    togglePlay,
    registerTogglePlayInterceptor,
    seekTo,
    seekBy,
    changePlaybackRate,
    toggleFullscreen,
    exitFullscreen,
    togglePip,
    setAutoPip,
    exitPip,
  };
}
