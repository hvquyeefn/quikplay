import { useCallback, useEffect, useRef, useState } from 'react';
import {
  MIN_PIP_WIDTH,
  SMALL_PLAYER_WIDTH,
  type useVideoPlayer,
} from '../../hooks/useVideoPlayer';
import { useLiveCaptions } from '../../hooks/useLiveCaptions';
import type { CaptionGenerationConfig, CaptionSettings, CaptionTrack } from '../../types/captions';
import type { LibraryVideo, PlayerSizeSetting, VideoProgress } from '../../types/video';
import { getCaptionTrackLabel } from '../../utils/captionTracks';
import { formatTime } from '../../utils/format';
import { ConfirmSubtitleActionModal } from '../ConfirmSubtitleActionModal/ConfirmSubtitleActionModal';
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
  savedProgress: VideoProgress | null;
  loadedProgressVideoId: string | null;
  sizeSetting: PlayerSizeSetting;
  captionSettings: CaptionSettings;
  isVideoInQueue?: boolean;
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
  onQueueVideoSubtitles?: (video: LibraryVideo, quality?: CaptionGenerationConfig) => void;
  onResetAndQueueVideoSubtitles?: (
    video: LibraryVideo,
    options?: { quality?: CaptionGenerationConfig; trackId?: string },
  ) => void;
  onRemoveFromSubQueue?: (videoId: string) => void;
}

export function VideoPlayer({
  video,
  player,
  savedProgress,
  loadedProgressVideoId,
  sizeSetting,
  captionSettings,
  isVideoInQueue = false,
  shortcutHints,
  onSizeChange,
  onDurationKnown,
  onToggleCaptions,
  onUpdateCaptionSettings,
  onQueueVideoSubtitles,
  onResetAndQueueVideoSubtitles,
  onRemoveFromSubQueue,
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
    isPipSupported,
    isPipActive,
    pipWidth,
    pipHeight,
    setPipWidth,
    togglePlay,
    registerTogglePlayInterceptor,
    seekTo,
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
  const fsHideTimerRef = useRef<number | null>(null);
  const controlsHoveredRef = useRef(false);
  const [isControlsPopupOpen, setIsControlsPopupOpen] = useState(false);
  const [showFsControls, setShowFsControls] = useState(true);
  const [isResizing, setIsResizing] = useState(false);
  const [metadataVideoId, setMetadataVideoId] = useState<string | null>(null);
  const [pendingSubAction, setPendingSubAction] = useState<{
    type: 'delete' | 'reset';
    track: CaptionTrack;
  } | null>(null);

  useEffect(() => {
    setPendingSubAction(null);
  }, [video?.id]);

  const captions = useLiveCaptions({
    video,
    currentTime,
    duration,
    settings: captionSettings,
  });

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

      const file = await video.handle.getFile();
      if (cancelled || !videoRef.current) return;

      const url = URL.createObjectURL(file);
      objectUrlRef.current = url;
      setVideoObjectUrl(url);

      videoRef.current.src = url;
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
                : undefined
            }
            className={
              isPipActive
                ? 'group/pip fixed bottom-4 left-4 z-40 overflow-hidden rounded-card border border-base-600 bg-black shadow-card'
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
                onLoadedMetadata={handleLoadedMetadata}
                onClick={togglePlay}
                onDoubleClick={!isPipActive ? toggleFullscreen : undefined}
                className={`h-full w-full ${
                  isFullscreen && !showFsControls ? 'cursor-none' : 'cursor-pointer'
                } ${isPipActive ? 'object-cover' : 'object-contain'}`}
                playsInline
              />

              <LiveCaptionOverlay
                enabled={captionSettings.enabled && resumeChoice !== 'pending'}
                displayMode={captionSettings.displayMode}
                fontSize={captionSettings.fontSize}
                activeCue={captions.activeCue}
                error={captions.error}
                isFullscreen={isFullscreen}
                showFsControls={showFsControls}
                isPipActive={isPipActive}
              />

              {isFullscreen && (
                <div
                  className={`pointer-events-none absolute inset-x-0 top-0 z-10 bg-gradient-to-b from-black/75 via-black/30 to-transparent px-5 pb-8 pt-4 transition-opacity duration-200 ${
                    showFsControls ? 'opacity-100' : 'opacity-0'
                  }`}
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
                className={
                  isFullscreen
                    ? `absolute inset-x-0 bottom-0 z-20 px-4 pb-4 transition-opacity duration-200 ${
                        showFsControls ? 'opacity-100' : 'pointer-events-none opacity-0'
                      }`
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
                  isPipSupported={isPipSupported}
                  isPipActive={isPipActive}
                  sizePreset={sizeSetting.preset}
                  isFullscreenOverlay={isFullscreen}
                  shortcutHints={shortcutHints}
                  captionSettings={captionSettings}
                  captionStatus={captions.status}
                  captionBackend={captions.backend}
                  captionTranslatorBackend={captions.translatorBackend}
                  captionCuesCount={captions.cues.length}
                  captionProcessedSeconds={captions.processedSeconds}
                  captionIsComplete={captions.isCompleted}
                  cachedModelPreset={captions.cachedModelPreset}
                  captionTracks={captions.tracks}
                  activeCaptionTrackId={captions.activeTrackId}
                  isRetranslating={captions.isRetranslating}
                  retranslateProgress={captions.retranslateProgress}
                  isVideoInQueue={isVideoInQueue}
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
                  onQueueVideoSubtitles={(quality) => {
                    onQueueVideoSubtitles?.(video, quality);
                  }}
                  onSelectCaptionTrack={(trackId) => {
                    void captions.selectTrack(trackId);
                  }}
                  onResetCaptionTrack={(track) => {
                    setPendingSubAction({ type: 'reset', track });
                  }}
                  onDeleteCaptionTrack={(trackId) => {
                    const targetTrack = captions.tracks.find((t) => t.trackId === trackId);
                    if (!targetTrack) return;
                    setPendingSubAction({ type: 'delete', track: targetTrack });
                  }}
                  onRetranslateCaptions={() => {
                    void captions.retranslateVideoCaptions();
                  }}
                  onExportCaptionsSrt={captions.exportSrt}
                />
              </div>
            )}

            <ConfirmSubtitleActionModal
              action={
                pendingSubAction
                  ? {
                      type: pendingSubAction.type,
                      videoName: video.name,
                      trackLabel: getCaptionTrackLabel(pendingSubAction.track),
                      cuesCount: pendingSubAction.track.cues.length,
                    }
                  : null
              }
              containedInFullscreen={isFullscreen}
              onCancel={() => setPendingSubAction(null)}
              onConfirm={() => {
                if (!pendingSubAction) return;
                const { type, track } = pendingSubAction;
                setPendingSubAction(null);
                if (type === 'reset') {
                  if (onResetAndQueueVideoSubtitles) {
                    onResetAndQueueVideoSubtitles(video, {
                      trackId: track.trackId,
                      quality: {
                        modelPreset: track.modelPreset,
                        numBeams: track.numBeams ?? 4,
                        translatorEngine: track.translatorEngine ?? 'qwen-1.5b',
                      },
                    });
                  } else {
                    void captions.deleteTrack(track.trackId);
                  }
                } else {
                  const remainingAfterDelete = captions.tracks.length <= 1;
                  if (remainingAfterDelete) {
                    onRemoveFromSubQueue?.(video.id);
                    if (captionSettings.enabled) {
                      onUpdateCaptionSettings({ enabled: false });
                    }
                  }
                  void captions.deleteTrack(track.trackId);
                }
              }}
            />
          </div>
        </div>

        {/* Drag handle for custom width */}
        {!isPipActive && (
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
