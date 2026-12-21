import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  MIN_PIP_WIDTH,
  SMALL_PLAYER_WIDTH,
  type useVideoPlayer,
} from '../../hooks/useVideoPlayer';
import { useLiveCaptions } from '../../hooks/useLiveCaptions';
import type { CaptionSettings } from '../../types/captions';
import type { LibraryVideo, PlayerSizeSetting, VideoProgress } from '../../types/video';
import { buildVttContent } from '../../utils/captions';
import { formatTime } from '../../utils/format';
import { LiveCaptionOverlay } from './LiveCaptionOverlay';
import { VideoControls } from './VideoControls';

const SIZE_PRESET_WIDTH: Record<string, number> = {
  small: SMALL_PLAYER_WIDTH,
  medium: 720,
  large: 960,
};

const MIN_CUSTOM_WIDTH = 320;
const MAX_CUSTOM_WIDTH = 1400;

interface VideoPlayerProps {
  video: LibraryVideo | null;
  player: ReturnType<typeof useVideoPlayer>;
  seekSeconds: number;
  savedProgress: VideoProgress | null;
  loadedProgressVideoId: string | null;
  sizeSetting: PlayerSizeSetting;
  captionSettings: CaptionSettings;
  shortcutHints?: {
    togglePlay?: string | null;
    togglePip?: string | null;
    toggleFullscreen?: string | null;
    toggleCaptions?: string | null;
  };
  onSizeChange: (setting: PlayerSizeSetting) => void;
  onDurationKnown: (videoId: string, duration: number) => void;
  onToggleCaptions: () => void;
  onUpdateCaptionSettings: (patch: Partial<CaptionSettings>) => void;
  onRequestDelete?: (video: LibraryVideo) => void;
}

const DOUBLE_TAP_WINDOW_MS = 320;
const SEEK_STREAK_WINDOW_MS = 700;
const SINGLE_TAP_DELAY_MS = 240;
const TAP_MAX_MOVE_PX = 16;
const TAP_MAX_DURATION_MS = 280;

export function VideoPlayer({
  video,
  player,
  seekSeconds,
  savedProgress,
  loadedProgressVideoId,
  sizeSetting,
  captionSettings,
  shortcutHints,
  onSizeChange,
  onDurationKnown,
  onToggleCaptions,
  onUpdateCaptionSettings,
  onRequestDelete,
}: VideoPlayerProps) {
  const {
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
    isPipSupported,
    isPipActive,
    pipWidth,
    pipHeight,
    setPipWidth,
    togglePlay,
    registerTogglePlayInterceptor,
    seekTo,
    seekBy,
    changePlaybackRate,
    toggleFullscreen,
    togglePip,
    setAutoPip,
    exitPip,
  } = player;

  const [resumeChoice, setResumeChoice] = useState<'pending' | 'resolved'>('resolved');
  const objectUrlRef = useRef<string | null>(null);
  const [videoObjectUrl, setVideoObjectUrl] = useState<string | null>(null);
  const resumeDecisionVideoIdRef = useRef<string | null>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const playerAnchorRef = useRef<HTMLDivElement>(null);
  const videoBoxRef = useRef<HTMLDivElement>(null);
  const isPipActiveRef = useRef(isPipActive);
  isPipActiveRef.current = isPipActive;
  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;
  const dismissedWhileCoveredRef = useRef(false);
  const [viewportSize, setViewportSize] = useState<{ width: number; height: number }>(() =>
    typeof window !== 'undefined'
      ? { width: window.innerWidth, height: window.innerHeight }
      : { width: 1280, height: 720 },
  );

  useEffect(() => {
    const updateViewport = () => {
      setViewportSize({ width: window.innerWidth, height: window.innerHeight });
    };
    window.addEventListener('resize', updateViewport);
    window.addEventListener('orientationchange', updateViewport);
    window.visualViewport?.addEventListener('resize', updateViewport);
    return () => {
      window.removeEventListener('resize', updateViewport);
      window.removeEventListener('orientationchange', updateViewport);
      window.visualViewport?.removeEventListener('resize', updateViewport);
    };
  }, []);

  const isMobileOrTouch = useMemo(() => {
    if (typeof window === 'undefined') return false;
    return (
      /iPhone|iPod|iPad|Android/i.test(navigator.userAgent) ||
      window.matchMedia('(pointer: coarse)').matches
    );
  }, []);

  const webFsRotation: 0 | 90 | -90 = useMemo(() => {
    if (!isWebFullscreen || !isMobileOrTouch) return 0;
    const isVideoLandscape = videoAspectRatio > 1.02;
    const isVideoPortrait = videoAspectRatio < 0.98;
    const isViewportLandscape = viewportSize.width > viewportSize.height;
    const isViewportPortrait = viewportSize.height > viewportSize.width;
    if (isVideoLandscape && isViewportPortrait) return 90;
    if (isVideoPortrait && isViewportLandscape) return -90;
    return 0;
  }, [isWebFullscreen, isMobileOrTouch, videoAspectRatio, viewportSize]);

  const webFsRotationRef = useRef<0 | 90 | -90>(0);
  webFsRotationRef.current = webFsRotation;

  const fsHideTimerRef = useRef<number | null>(null);
  const controlsHoveredRef = useRef(false);
  const suppressNextVideoClickRef = useRef(false);
  const lastTouchTimeRef = useRef(0);
  const touchStartRef = useRef<{ x: number; y: number; time: number } | null>(null);
  const lastTapRef = useRef<{ side: 'left' | 'right' | 'center'; time: number } | null>(null);
  const singleTapTimerRef = useRef<number | null>(null);
  const seekFeedbackTimerRef = useRef<number | null>(null);
  const [seekFeedback, setSeekFeedback] = useState<{
    side: 'left' | 'right';
    seconds: number;
    seq: number;
  } | null>(null);
  const seekFeedbackRef = useRef<{ side: 'left' | 'right'; seconds: number; time: number; seq: number } | null>(null);

  useEffect(() => {
    return () => {
      if (singleTapTimerRef.current !== null) window.clearTimeout(singleTapTimerRef.current);
      if (seekFeedbackTimerRef.current !== null) window.clearTimeout(seekFeedbackTimerRef.current);
    };
  }, []);

  useEffect(() => {
    setSeekFeedback(null);
    seekFeedbackRef.current = null;
    lastTapRef.current = null;
    if (singleTapTimerRef.current !== null) {
      window.clearTimeout(singleTapTimerRef.current);
      singleTapTimerRef.current = null;
    }
    if (seekFeedbackTimerRef.current !== null) {
      window.clearTimeout(seekFeedbackTimerRef.current);
      seekFeedbackTimerRef.current = null;
    }
  }, [video?.id]);

  const triggerSideSeek = useCallback(
    (side: 'left' | 'right') => {
      const step = Math.round(seekSeconds * 10) / 10;
      seekBy(side === 'left' ? -step : step);

      const now = Date.now();
      const prev = seekFeedbackRef.current;
      const isStreak = prev && prev.side === side && now - prev.time < SEEK_STREAK_WINDOW_MS;
      const next = {
        side,
        seconds: isStreak ? Math.round((prev.seconds + step) * 10) / 10 : step,
        time: now,
        seq: (prev?.seq ?? 0) + 1,
      };
      seekFeedbackRef.current = next;
      setSeekFeedback({ side: next.side, seconds: next.seconds, seq: next.seq });

      if (seekFeedbackTimerRef.current !== null) {
        window.clearTimeout(seekFeedbackTimerRef.current);
      }
      seekFeedbackTimerRef.current = window.setTimeout(() => {
        seekFeedbackTimerRef.current = null;
        seekFeedbackRef.current = null;
        setSeekFeedback(null);
      }, SEEK_STREAK_WINDOW_MS);
    },
    [seekBy, seekSeconds],
  );
  const [isControlsPopupOpen, setIsControlsPopupOpen] = useState(false);
  const [showFsControls, setShowFsControls] = useState(true);
  const [isResizing, setIsResizing] = useState(false);
  const [metadataVideoId, setMetadataVideoId] = useState<string | null>(null);

  const captions = useLiveCaptions({
    video,
    currentTime,
    duration,
    settings: captionSettings,
  });

  const nativeTrackUrl = useMemo(() => {
    if (!video || captions.cues.length === 0) return null;
    if (video.streamUrl) {
      const trackParam = captions.activeTrackId
        ? `&trackId=${encodeURIComponent(captions.activeTrackId)}`
        : '';
      return `/__quikplay_remote/subtitles.vtt?videoId=${encodeURIComponent(video.id)}&mode=${encodeURIComponent(captionSettings.displayMode)}${trackParam}`;
    }
    const vtt = buildVttContent(captions.cues, captionSettings.displayMode);
    return URL.createObjectURL(new Blob([vtt], { type: 'text/vtt;charset=utf-8' }));
  }, [video?.id, video?.streamUrl, captions.cues, captions.activeTrackId, captionSettings.displayMode]);

  useEffect(() => {
    if (!nativeTrackUrl || !nativeTrackUrl.startsWith('blob:')) return;
    return () => {
      URL.revokeObjectURL(nativeTrackUrl);
    };
  }, [nativeTrackUrl]);

  const syncNativeTrackMode = useCallback(() => {
    const videoEl = videoRef.current;
    if (!videoEl) return;
    const desiredMode: TextTrackMode = isNativeVideoFullscreen
      ? captionSettings.enabled
        ? 'showing'
        : 'disabled'
      : 'hidden';
    for (let i = 0; i < videoEl.textTracks.length; i++) {
      videoEl.textTracks[i].mode = desiredMode;
    }
  }, [videoRef, isNativeVideoFullscreen, captionSettings.enabled]);

  useEffect(() => {
    syncNativeTrackMode();
  }, [syncNativeTrackMode, nativeTrackUrl]);

  // Load the selected file into the <video> element.
  useEffect(() => {
    let cancelled = false;

    async function loadVideo() {
      if (!video) {
        setVideoObjectUrl(null);
        resetPlaybackState();
        return;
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
      setVideoObjectUrl(null);
      setMetadataVideoId(null);
      resumeDecisionVideoIdRef.current = null;
      setResumeChoice('resolved');
      resetPlaybackState();

      if (video.handle) {
        const file = await video.handle.getFile();
        if (cancelled || !videoRef.current) return;

        const url = URL.createObjectURL(file);
        objectUrlRef.current = url;
        setVideoObjectUrl(url);
        videoRef.current.src = url;
      } else if (video.streamUrl) {
        if (!videoRef.current) return;
        setVideoObjectUrl(video.streamUrl);
        videoRef.current.src = video.streamUrl;
      } else {
        return;
      }

      if (!videoRef.current) return;
      videoRef.current.currentTime = 0;
      videoRef.current.load();
    }

    loadVideo();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [video?.id]);

  useEffect(() => {
    return () => {
      if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current);
    };
  }, []);

  const handleLoadedMetadata = useCallback(() => {
    if (video && videoRef.current) {
      setMetadataVideoId(video.id);
      onDurationKnown(video.id, videoRef.current.duration);
    }
  }, [video, onDurationKnown, videoRef]);

  // Wait for both the file metadata and the matching IndexedDB lookup. The
  // latter is asynchronous, so deciding during file load can otherwise miss
  // the saved position and incorrectly start at 0:00.
  useEffect(() => {
    if (
      !video ||
      metadataVideoId !== video.id ||
      loadedProgressVideoId !== video.id ||
      resumeDecisionVideoIdRef.current === video.id
    ) {
      return;
    }

    resumeDecisionVideoIdRef.current = video.id;
    setResumeChoice(
      savedProgress && savedProgress.videoId === video.id && savedProgress.progress > 1 && !savedProgress.completed
        ? 'pending'
        : 'resolved',
    );
  }, [video, metadataVideoId, loadedProgressVideoId, savedProgress]);

  const resumePlayback = useCallback(() => {
    if (videoRef.current && savedProgress) {
      const duration = videoRef.current.duration;
      videoRef.current.currentTime = Math.min(
        Math.max(savedProgress.currentTime, 0),
        Number.isFinite(duration) ? duration : savedProgress.currentTime,
      );
    }
    setResumeChoice('resolved');
    videoRef.current?.play().catch(() => {});
  }, [savedProgress, videoRef]);

  const startOver = useCallback(() => {
    if (videoRef.current) videoRef.current.currentTime = 0;
    setResumeChoice('resolved');
    videoRef.current?.play().catch(() => {});
  }, [videoRef]);

  // Pressing Space (or Play) while the resume prompt is visible should choose
  // Resume and dismiss the prompt instead of playing behind it from 0:00.
  useEffect(() => {
    if (resumeChoice === 'pending' && savedProgress) {
      registerTogglePlayInterceptor(() => {
        resumePlayback();
        return true;
      });
    } else {
      registerTogglePlayInterceptor(null);
    }
    return () => registerTogglePlayInterceptor(null);
  }, [resumeChoice, savedProgress, resumePlayback, registerTogglePlayInterceptor]);

  // Safety guard: never leave the resume overlay visible once playback starts.
  useEffect(() => {
    if (isPlaying && resumeChoice === 'pending') {
      setResumeChoice('resolved');
    }
  }, [isPlaying, resumeChoice]);

  const handleSeek = useCallback(
    (time: number) => {
      if (resumeChoice === 'pending') {
        setResumeChoice('resolved');
      }
      seekTo(time);
    },
    [resumeChoice, seekTo],
  );

  // Drag resize handles for bottom-left pinned PiP (keeps exact video aspect ratio).
  const startPipResize = useCallback(
    (mode: 'right' | 'top' | 'corner', e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const startX = e.clientX;
      const startY = e.clientY;
      const startWidth = pipWidth;
      const startHeight = pipHeight || Math.round(pipWidth / videoAspectRatio);

      const onMove = (moveEvent: MouseEvent) => {
        const dx = moveEvent.clientX - startX;
        const dy = startY - moveEvent.clientY; // dragging upward increases height

        let nextWidth = startWidth;
        if (mode === 'right') {
          nextWidth = startWidth + dx;
        } else if (mode === 'top') {
          nextWidth = (startHeight + dy) * videoAspectRatio;
        } else {
          const widthFromX = startWidth + dx;
          const widthFromY = (startHeight + dy) * videoAspectRatio;
          nextWidth = Math.abs(dx) >= Math.abs(dy) ? widthFromX : widthFromY;
        }

        setPipWidth(Math.max(MIN_PIP_WIDTH, nextWidth));
      };

      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };

      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    },
    [pipHeight, pipWidth, setPipWidth, videoAspectRatio],
  );

  const getVideoCoverInfo = useCallback(() => {
    const el = isPipActiveRef.current ? playerAnchorRef.current : videoBoxRef.current;
    if (!el) return null;
    const header = document.querySelector('header');
    const headerHeight = header ? Math.max(0, header.getBoundingClientRect().height) : 0;
    const headerBottom = header ? Math.max(0, header.getBoundingClientRect().bottom) : 0;
    const rect = el.getBoundingClientRect();
    if (rect.height <= 0) return null;
    const coveredPx = headerBottom - rect.top;
    const thresholdPx = rect.height * 0.25;
    return { coveredPx, thresholdPx, headerHeight, headerBottom, rect };
  }, []);

  const isPlayerCovered = useCallback((): boolean => {
    if (window.scrollY <= 0) return false;
    const info = getVideoCoverInfo();
    if (!info) return false;
    return info.coveredPx >= info.thresholdPx;
  }, [getVideoCoverInfo]);

  const activeVideoId = video?.id ?? null;

  // Reset manual dismissal only when changing or clearing the active video.
  useEffect(() => {
    dismissedWhileCoveredRef.current = false;
    if (!activeVideoId) {
      exitPip();
    }
  }, [activeVideoId, exitPip]);

  // Automatically enter PiP when playing and scrolling covers >= 25% of the video
  // height, and return to normal view when covered height drops back below 25%.
  useEffect(() => {
    if (!activeVideoId) return;

    let rafId: number | null = null;

    const evaluateScroll = () => {
      rafId = null;
      if (isFullscreen) return;

      if (window.scrollY <= 0) {
        dismissedWhileCoveredRef.current = false;
        setAutoPip(false);
        return;
      }

      const info = getVideoCoverInfo();
      if (!info) return;

      if (info.coveredPx >= info.thresholdPx) {
        if (isPlayingRef.current && !dismissedWhileCoveredRef.current) {
          setAutoPip(true);
        }
      } else if (info.coveredPx < info.thresholdPx - 8) {
        dismissedWhileCoveredRef.current = false;
        setAutoPip(false);
      }
    };

    const scheduleEvaluate = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(evaluateScroll);
    };

    evaluateScroll();

    window.addEventListener('scroll', scheduleEvaluate, { passive: true });
    window.addEventListener('resize', scheduleEvaluate, { passive: true });
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      window.removeEventListener('scroll', scheduleEvaluate);
      window.removeEventListener('resize', scheduleEvaluate);
    };
  }, [activeVideoId, isFullscreen, isPlaying, getVideoCoverInfo, setAutoPip]);

  const scrollPlayerIntoView = useCallback(() => {
    const info = getVideoCoverInfo();
    if (!info) return;

    if (info.rect.top < info.headerBottom) {
      const anchorDocTop = info.rect.top + window.scrollY;
      const targetScrollY = Math.max(0, anchorDocTop - info.headerHeight - 24);
      window.scrollTo({ top: targetScrollY, behavior: 'smooth' });
    }
  }, [getVideoCoverInfo]);

  const handleTogglePip = useCallback(() => {
    if (isPipActive) {
      if (isPlayerCovered()) {
        dismissedWhileCoveredRef.current = true;
      }
      togglePip();
      scrollPlayerIntoView();
    } else {
      dismissedWhileCoveredRef.current = false;
      togglePip();
    }
  }, [isPipActive, isPlayerCovered, scrollPlayerIntoView, togglePip]);

  // Auto-hide controls in fullscreen when the mouse leaves or is idle,
  // unless hovered over the control bar or a popup menu is open.
  const scheduleFsControlsHide = useCallback(() => {
    if (fsHideTimerRef.current !== null) {
      window.clearTimeout(fsHideTimerRef.current);
      fsHideTimerRef.current = null;
    }
    if (!isFullscreen || isControlsPopupOpen || controlsHoveredRef.current) {
      return;
    }
    fsHideTimerRef.current = window.setTimeout(() => {
      fsHideTimerRef.current = null;
      setShowFsControls(false);
    }, 2000);
  }, [isFullscreen, isControlsPopupOpen]);

  const hideFsControls = useCallback(() => {
    if (!isFullscreen) return;
    if (fsHideTimerRef.current !== null) {
      window.clearTimeout(fsHideTimerRef.current);
      fsHideTimerRef.current = null;
    }
    controlsHoveredRef.current = false;
    if (!isControlsPopupOpen) {
      setShowFsControls(false);
    }
  }, [isFullscreen, isControlsPopupOpen]);

  useEffect(() => {
    if (!isFullscreen) {
      if (fsHideTimerRef.current !== null) {
        window.clearTimeout(fsHideTimerRef.current);
        fsHideTimerRef.current = null;
      }
      setShowFsControls(true);
      controlsHoveredRef.current = false;
      return;
    }

    setShowFsControls(true);
    scheduleFsControlsHide();

    return () => {
      if (fsHideTimerRef.current !== null) {
        window.clearTimeout(fsHideTimerRef.current);
        fsHideTimerRef.current = null;
      }
    };
  }, [isFullscreen, isControlsPopupOpen, scheduleFsControlsHide]);

  const revealFsControls = useCallback(() => {
    if (!isFullscreen) return;
    setShowFsControls(true);
    scheduleFsControlsHide();
  }, [isFullscreen, scheduleFsControlsHide]);

  useEffect(() => {
    if (!isFullscreen) return;
    window.addEventListener('keydown', revealFsControls);
    return () => window.removeEventListener('keydown', revealFsControls);
  }, [isFullscreen, revealFsControls]);

  const runSingleTapAction = useCallback(
    (wasControlsHidden: boolean) => {
      if (isFullscreen && wasControlsHidden) {
        revealFsControls();
        return;
      }
      if (isFullscreen) {
        revealFsControls();
      }
      togglePlay();
    },
    [isFullscreen, revealFsControls, togglePlay],
  );

  const handleVideoTouchStart = useCallback((e: React.TouchEvent<HTMLVideoElement>) => {
    if (e.touches.length !== 1) {
      touchStartRef.current = null;
      return;
    }
    const touch = e.touches[0];
    touchStartRef.current = { x: touch.clientX, y: touch.clientY, time: Date.now() };
  }, []);

  const handleVideoTouchEnd = useCallback(
    (e: React.TouchEvent<HTMLVideoElement>) => {
      const start = touchStartRef.current;
      touchStartRef.current = null;
      if (!start || e.changedTouches.length !== 1) return;

      const touch = e.changedTouches[0];
      const dx = touch.clientX - start.x;
      const dy = touch.clientY - start.y;
      const elapsed = Date.now() - start.time;
      if (Math.hypot(dx, dy) > TAP_MAX_MOVE_PX || elapsed > TAP_MAX_DURATION_MS) return;

      const now = Date.now();
      const wasControlsHidden = isFullscreen && !showFsControls;
      lastTouchTimeRef.current = now;
      suppressNextVideoClickRef.current = true;

      if (isPipActive || resumeChoice === 'pending') {
        runSingleTapAction(wasControlsHidden);
        return;
      }

      const rect = e.currentTarget.getBoundingClientRect();
      const rotation = webFsRotationRef.current;
      const span = rotation !== 0 ? rect.height : rect.width;
      const ratio =
        span > 0
          ? rotation === 90
            ? (touch.clientY - rect.top) / span
            : rotation === -90
              ? (rect.bottom - touch.clientY) / span
              : (touch.clientX - rect.left) / span
          : 0.5;
      const side: 'left' | 'right' | 'center' =
        ratio < 0.35 ? 'left' : ratio > 0.65 ? 'right' : 'center';

      // Keep accumulating if user continues tapping the same side during an active seek streak.
      const activeStreak = seekFeedbackRef.current;
      if (
        side !== 'center' &&
        activeStreak &&
        activeStreak.side === side &&
        now - activeStreak.time < SEEK_STREAK_WINDOW_MS
      ) {
        if (singleTapTimerRef.current !== null) {
          window.clearTimeout(singleTapTimerRef.current);
          singleTapTimerRef.current = null;
        }
        lastTapRef.current = { side, time: now };
        triggerSideSeek(side);
        return;
      }

      const prevTap = lastTapRef.current;
      if (side !== 'center' && prevTap && prevTap.side === side && now - prevTap.time < DOUBLE_TAP_WINDOW_MS) {
        if (singleTapTimerRef.current !== null) {
          window.clearTimeout(singleTapTimerRef.current);
          singleTapTimerRef.current = null;
        }
        lastTapRef.current = null;
        triggerSideSeek(side);
        return;
      }

      lastTapRef.current = { side, time: now };
      if (singleTapTimerRef.current !== null) {
        window.clearTimeout(singleTapTimerRef.current);
        singleTapTimerRef.current = null;
      }

      if (side === 'center') {
        runSingleTapAction(wasControlsHidden);
      } else {
        singleTapTimerRef.current = window.setTimeout(() => {
          singleTapTimerRef.current = null;
          runSingleTapAction(wasControlsHidden);
        }, SINGLE_TAP_DELAY_MS);
      }
    },
    [isFullscreen, showFsControls, isPipActive, resumeChoice, runSingleTapAction, triggerSideSeek],
  );

  // Custom-size drag resize handle for main player.
  const startResize = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      setIsResizing(true);
      const startX = e.clientX;
      const startWidth = wrapperRef.current?.getBoundingClientRect().width ?? 640;

      const onMove = (moveEvent: MouseEvent) => {
        const delta = moveEvent.clientX - startX;
        const nextWidth = Math.min(
          MAX_CUSTOM_WIDTH,
          Math.max(MIN_CUSTOM_WIDTH, startWidth + delta * 2),
        );
        onSizeChange({ preset: 'custom', customWidth: Math.round(nextWidth) });
      };

      const onUp = () => {
        setIsResizing(false);
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };

      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    },
    [onSizeChange],
  );

  const widthStyle: React.CSSProperties =
    sizeSetting.preset === 'full'
      ? { width: '100%' }
      : sizeSetting.preset === 'custom'
        ? { width: sizeSetting.customWidth ?? 640 }
        : { width: SIZE_PRESET_WIDTH[sizeSetting.preset] ?? 720 };

  if (!video) {
    return (
      <div className="flex min-h-[280px] w-full items-center justify-center rounded-card border border-dashed border-base-700 bg-base-900 text-sm text-neutral-500">
        Select a video below to start watching
      </div>
    );
  }

  const pipProgressPct =
    duration > 0 ? Math.min(100, Math.max(0, (currentTime / duration) * 100)) : 0;

  return (
    <div className="flex w-full flex-col items-center">
      <div
        ref={wrapperRef}
        className="relative mx-auto max-w-full"
        style={widthStyle}
      >
        <div
          ref={playerAnchorRef}
          className={isPipActive ? 'relative aspect-video w-full' : 'relative w-full'}
        >
          {/* Placeholder in page flow while PiP is pinned at bottom-left */}
          {isPipActive && (
            <div className="flex h-full w-full flex-col items-center justify-center gap-2 rounded-card bg-base-900 px-4 text-center">
              <p className="text-sm text-neutral-300">Playing in Picture-in-Picture</p>
              <button
                type="button"
                onClick={handleTogglePip}
                className="rounded-full border border-base-600 px-3.5 py-1 text-xs font-medium text-neutral-200 transition hover:bg-base-800"
              >
                Back to window
              </button>
            </div>
          )}

          <div
            ref={containerRef}
            onMouseMove={isFullscreen ? revealFsControls : undefined}
            onMouseDown={isFullscreen ? revealFsControls : undefined}
            onMouseLeave={isFullscreen ? hideFsControls : undefined}
            style={
              isPipActive
                ? { width: `${pipWidth}px`, height: `${pipHeight}px` }
                : webFsRotation !== 0
                  ? {
                      position: 'fixed',
                      top: '50%',
                      left: '50%',
                      width: '100dvh',
                      height: '100dvw',
                      transform: `translate(-50%, -50%) rotate(${webFsRotation}deg)`,
                      transformOrigin: 'center center',
                      zIndex: 50,
                    }
                  : undefined
            }
            className={
              isPipActive
                ? 'group/pip fixed bottom-4 left-4 z-40 overflow-hidden rounded-card border border-base-600 bg-black shadow-card'
                : isWebFullscreen
                  ? `${
                      webFsRotation !== 0 ? '' : 'fixed inset-0 z-50 h-[100dvh] w-screen '
                    }flex flex-col bg-black ${showFsControls ? '' : 'cursor-none'}`
                  : isFullscreen
                    ? `relative flex h-full w-full flex-col bg-black ${
                        showFsControls ? '' : 'cursor-none'
                      }`
                    : 'relative w-full'
            }
          >
            <div
              ref={videoBoxRef}
              className={
                isPipActive
                  ? 'relative h-full w-full'
                  : isFullscreen
                    ? 'relative h-full w-full flex-1 overflow-hidden bg-black'
                    : 'relative aspect-video w-full overflow-hidden rounded-t-card bg-black'
              }
            >
              <video
                ref={attachVideoRef}
                data-captions-enabled={captionSettings.enabled ? 'true' : 'false'}
                onLoadedMetadata={handleLoadedMetadata}
                onTouchStart={handleVideoTouchStart}
                onTouchEnd={handleVideoTouchEnd}
                onClick={() => {
                  if (suppressNextVideoClickRef.current) {
                    suppressNextVideoClickRef.current = false;
                    return;
                  }
                  if (Date.now() - lastTouchTimeRef.current < 500) {
                    return;
                  }
                  togglePlay();
                }}
                onDoubleClick={
                  !isPipActive
                    ? () => {
                        if (Date.now() - lastTouchTimeRef.current < 600) return;
                        toggleFullscreen();
                      }
                    : undefined
                }
                className={`h-full w-full touch-manipulation select-none ${
                  isFullscreen && !showFsControls ? 'cursor-none' : 'cursor-pointer'
                } ${isPipActive ? 'object-cover' : 'object-contain'}`}
                playsInline
              >
                {nativeTrackUrl && (
                  <track
                    key={nativeTrackUrl}
                    kind="subtitles"
                    src={nativeTrackUrl}
                    srcLang={captionSettings.displayMode === 'en' ? 'en' : 'vi'}
                    label="QuikPlay Subtitles"
                    onLoad={syncNativeTrackMode}
                  />
                )}
              </video>

              {seekFeedback && (
                <div
                  key={seekFeedback.seq}
                  aria-live="polite"
                  className={`pointer-events-none absolute inset-y-0 z-20 flex w-[35%] items-center justify-center animate-fadeIn ${
                    seekFeedback.side === 'left'
                      ? 'left-0 bg-gradient-to-r from-white/15 to-transparent'
                      : 'right-0 bg-gradient-to-l from-white/15 to-transparent'
                  }`}
                >
                  <div className="flex flex-col items-center gap-0.5 rounded-full bg-black/55 px-3.5 py-2 text-white backdrop-blur-sm">
                    <span className="text-sm font-bold leading-none tracking-tight">
                      {seekFeedback.side === 'left' ? '«' : '»'}
                    </span>
                    <span className="text-xs font-semibold tabular-nums">
                      {seekFeedback.side === 'left' ? '-' : '+'}
                      {seekFeedback.seconds}s
                    </span>
                  </div>
                </div>
              )}

              <LiveCaptionOverlay
                enabled={captionSettings.enabled && resumeChoice !== 'pending' && !isNativeVideoFullscreen}
                displayMode={captionSettings.displayMode}
                fontSize={captionSettings.fontSize}
                activeCue={captions.activeCue}
                error={null}
                isFullscreen={isFullscreen}
                isRotated={webFsRotation !== 0}
                showFsControls={showFsControls}
                isPipActive={isPipActive}
              />

              {isFullscreen && (
                <div
                  className={`pointer-events-none absolute inset-x-0 top-0 z-10 bg-gradient-to-b from-black/75 via-black/30 to-transparent pb-8 transition-opacity duration-200 ${
                    webFsRotation === 90
                      ? 'pl-[max(1.25rem,env(safe-area-inset-top))] pr-[max(1.25rem,env(safe-area-inset-bottom))] pt-[max(1rem,env(safe-area-inset-right))]'
                      : webFsRotation === -90
                        ? 'pl-[max(1.25rem,env(safe-area-inset-bottom))] pr-[max(1.25rem,env(safe-area-inset-top))] pt-[max(1rem,env(safe-area-inset-left))]'
                        : 'pl-[max(1.25rem,env(safe-area-inset-left))] pr-[max(1.25rem,env(safe-area-inset-right))] pt-[max(1rem,env(safe-area-inset-top))]'
                  } ${showFsControls ? 'opacity-100' : 'opacity-0'}`}
                >
                  <p className="truncate text-sm font-medium text-neutral-100 drop-shadow">
                    {video.name}
                  </p>
                </div>
              )}

              {isPipActive && (
                <>
                  {/* Top bar: exit PiP button */}
                  <div className="pointer-events-none absolute inset-x-0 top-0 flex items-center justify-end bg-gradient-to-b from-black/70 to-transparent p-2 opacity-0 transition-opacity group-hover/pip:opacity-100">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleTogglePip();
                      }}
                      aria-label="Exit Picture-in-Picture"
                      title="Back to window"
                      className="pointer-events-auto flex h-7 w-7 items-center justify-center rounded-full bg-black/70 text-xs text-neutral-100 transition hover:bg-black"
                    >
                      ✕
                    </button>
                  </div>

                  {/* Bottom hover controls inside PiP */}
                  <div
                    onClick={(e) => e.stopPropagation()}
                    className="absolute inset-x-0 bottom-0 flex flex-col gap-1.5 bg-gradient-to-t from-black/85 via-black/45 to-transparent px-2.5 pb-2 pt-5 opacity-0 transition-opacity group-hover/pip:opacity-100"
                  >
                    <div
                      onClick={(e) => {
                        if (duration <= 0) return;
                        const rect = e.currentTarget.getBoundingClientRect();
                        const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
                        handleSeek(ratio * duration);
                      }}
                      className="h-1.5 w-full cursor-pointer overflow-hidden rounded-full bg-white/25"
                    >
                      <div className="h-full bg-neutral-100" style={{ width: `${pipProgressPct}%` }} />
                    </div>
                    <div className="flex items-center justify-between text-[11px] text-neutral-200">
                      <button
                        type="button"
                        onClick={togglePlay}
                        aria-label={isPlaying ? 'Pause' : 'Play'}
                        className="rounded bg-white/15 px-2 py-0.5 font-medium transition hover:bg-white/25"
                      >
                        {isPlaying ? '❚❚' : '▶'}
                      </button>
                      <span className="tabular-nums text-neutral-300">
                        {formatTime(currentTime)} / {formatTime(duration)}
                      </span>
                    </div>
                  </div>

                  {/* Aspect-ratio-locked drag resize handles (top, right, top-right corner) */}
                  <div
                    onMouseDown={(e) => startPipResize('top', e)}
                    className="absolute inset-x-0 top-0 h-2 cursor-ns-resize"
                    title="Drag to resize"
                  />
                  <div
                    onMouseDown={(e) => startPipResize('right', e)}
                    className="absolute inset-y-0 right-0 w-2 cursor-ew-resize"
                    title="Drag to resize"
                  />
                  <div
                    onMouseDown={(e) => startPipResize('corner', e)}
                    className="absolute right-0 top-0 h-4 w-4 cursor-nesw-resize"
                    title="Drag to resize"
                  />
                </>
              )}

              {resumeChoice === 'pending' && savedProgress && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/75 px-4 text-center animate-fadeIn">
                  <p className="text-sm text-neutral-200">
                    Resume from {formatTime(savedProgress.currentTime)}?
                  </p>
                  <div className="flex gap-3">
                    <button
                      onClick={resumePlayback}
                      className="rounded-full bg-neutral-100 px-4 py-1.5 text-sm font-medium text-neutral-900 hover:bg-neutral-200"
                    >
                      Resume
                    </button>
                    <button
                      onClick={startOver}
                      className="rounded-full border border-base-600 px-4 py-1.5 text-sm font-medium text-neutral-300 hover:bg-base-800"
                    >
                      Start Over
                    </button>
                  </div>
                </div>
              )}
            </div>

            {!isPipActive && (
              <div
                onMouseEnter={() => {
                  controlsHoveredRef.current = true;
                  if (fsHideTimerRef.current !== null) {
                    window.clearTimeout(fsHideTimerRef.current);
                    fsHideTimerRef.current = null;
                  }
                }}
                onMouseLeave={() => {
                  controlsHoveredRef.current = false;
                  scheduleFsControlsHide();
                }}
                onTouchStart={(e) => {
                  e.stopPropagation();
                  revealFsControls();
                }}
                className={
                  isFullscreen
                    ? `absolute inset-x-0 bottom-0 z-20 transition-opacity duration-200 ${
                        webFsRotation === 90
                          ? 'pb-[max(1rem,env(safe-area-inset-left))] pl-[max(1rem,env(safe-area-inset-top))] pr-[max(1rem,env(safe-area-inset-bottom))]'
                          : webFsRotation === -90
                            ? 'pb-[max(1rem,env(safe-area-inset-right))] pl-[max(1rem,env(safe-area-inset-bottom))] pr-[max(1rem,env(safe-area-inset-top))]'
                            : 'pb-[max(1rem,env(safe-area-inset-bottom))] pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))]'
                      } ${showFsControls ? 'opacity-100' : 'pointer-events-none opacity-0'}`
                    : ''
                }
              >
                <VideoControls
                  previewUrl={videoObjectUrl}
                  isPlaying={isPlaying}
                  currentTime={currentTime}
                  duration={duration}
                  playbackRate={playbackRate}
                  isFullscreen={isFullscreen}
                  rotationDeg={webFsRotation}
                  hidePlayerSize={isMobileOrTouch}
                  isPipSupported={isPipSupported}
                  isPipActive={isPipActive}
                  sizePreset={sizeSetting.preset}
                  isFullscreenOverlay={isFullscreen}
                  shortcutHints={shortcutHints}
                  captionSettings={captionSettings}
                  captionStatus={captions.status}
                  captionCuesCount={captions.cues.length}
                  captionProcessedSeconds={captions.processedSeconds}
                  captionTracks={captions.tracks}
                  activeCaptionTrackId={captions.activeTrackId}
                  onPopupOpenChange={setIsControlsPopupOpen}
                  onTogglePlay={togglePlay}
                  onSeek={handleSeek}
                  onPlaybackRateChange={changePlaybackRate}
                  onToggleFullscreen={toggleFullscreen}
                  onTogglePip={handleTogglePip}
                  onSizeChange={(preset) =>
                    onSizeChange({ preset, customWidth: sizeSetting.customWidth })
                  }
                  onToggleCaptions={onToggleCaptions}
                  onUpdateCaptionSettings={onUpdateCaptionSettings}
                  onSelectCaptionTrack={(trackId) => {
                    void captions.selectTrack(trackId);
                  }}
                  onExportCaptionsSrt={captions.exportSrt}
                  onDeleteVideo={
                    video.handle && onRequestDelete
                      ? () => {
                          if (isFullscreen) {
                            void player.exitFullscreen();
                          }
                          onRequestDelete(video);
                        }
                      : undefined
                  }
                />
              </div>
            )}
          </div>
        </div>

        {/* Drag handle for custom width */}
        {!isPipActive && !isMobileOrTouch && (
          <div
            onMouseDown={startResize}
            className={`absolute -right-1.5 top-0 h-full w-3 cursor-ew-resize ${
              isResizing ? 'bg-neutral-100/30' : ''
            }`}
            title="Drag to resize"
          />
        )}
      </div>

      <p className="mt-2 max-w-full truncate px-2 text-sm text-neutral-400">{video.name}</p>
    </div>
  );
}
