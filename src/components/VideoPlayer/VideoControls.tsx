import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CaptionDisplayMode,
  CaptionEngineStatus,
  CaptionFontSize,
  CaptionSettings,
  CaptionTrack,
} from '../../types/captions';
import type { PlayerSizePreset } from '../../types/video';
import { computeTotalCoveredSeconds } from '../../utils/captions';
import { getCaptionTrackLabel, isTrackComplete } from '../../utils/captionTracks';
import { formatTime } from '../../utils/format';
import { SpeedControlPanel } from '../SpeedPopup/SpeedPopup';

interface ShortcutHints {
  togglePlay?: string | null;
  togglePip?: string | null;
  toggleFullscreen?: string | null;
  toggleCaptions?: string | null;
}

interface VideoControlsProps {
  previewUrl: string | null;
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  playbackRate: number;
  isFullscreen: boolean;
  rotationDeg?: 0 | 90 | -90;
  hidePlayerSize?: boolean;
  isPipSupported: boolean;
  isPipActive: boolean;
  sizePreset: PlayerSizePreset;
  isFullscreenOverlay?: boolean;
  shortcutHints?: ShortcutHints;
  captionSettings: CaptionSettings;
  captionStatus: CaptionEngineStatus;
  captionCuesCount: number;
  captionProcessedSeconds: number;
  captionTracks?: CaptionTrack[];
  activeCaptionTrackId?: string | null;
  onPopupOpenChange?: (open: boolean) => void;
  onTogglePlay: () => void;
  onSeek: (time: number) => void;
  onPlaybackRateChange: (rate: number) => void;
  onToggleFullscreen: () => void;
  onTogglePip: () => void;
  onSizeChange: (preset: PlayerSizePreset) => void;
  onToggleCaptions: () => void;
  onUpdateCaptionSettings: (patch: Partial<CaptionSettings>) => void;
  onSelectCaptionTrack?: (trackId: string) => void;
  onExportCaptionsSrt: () => void;
  onDeleteVideo?: () => void;
}

const SIZE_OPTIONS: { label: string; value: PlayerSizePreset }[] = [
  { label: 'Small', value: 'small' },
  { label: 'Medium', value: 'medium' },
  { label: 'Large', value: 'large' },
  { label: 'Full width', value: 'full' },
  { label: 'Custom', value: 'custom' },
];

const PREVIEW_WIDTH = 176;
const DEFAULT_PREVIEW_HEIGHT = 99;
const SEEK_THROTTLE_MS = 45;

export function VideoControls({
  previewUrl,
  isPlaying,
  currentTime,
  duration,
  playbackRate,
  isFullscreen,
  rotationDeg = 0,
  hidePlayerSize = false,
  isPipSupported,
  isPipActive,
  sizePreset,
  isFullscreenOverlay = false,
  shortcutHints,
  captionSettings,
  captionStatus,
  captionCuesCount,
  captionProcessedSeconds,
  captionTracks = [],
  activeCaptionTrackId = null,
  onPopupOpenChange,
  onTogglePlay,
  onSeek,
  onPlaybackRateChange,
  onToggleFullscreen,
  onTogglePip,
  onSizeChange,
  onToggleCaptions,
  onUpdateCaptionSettings,
  onSelectCaptionTrack,
  onExportCaptionsSrt,
  onDeleteVideo,
}: VideoControlsProps) {
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [optionsView, setOptionsView] = useState<'main' | 'speed' | 'size' | 'captions'>('main');
  const optionsContainerRef = useRef<HTMLDivElement>(null);
  const hasSavedSubtitles = captionTracks.length > 0;

  useEffect(() => {
    onPopupOpenChange?.(optionsOpen);
  }, [optionsOpen, onPopupOpenChange]);

  useEffect(() => {
    if ((isFullscreen || hidePlayerSize) && optionsView === 'size') {
      setOptionsView('main');
    }
  }, [isFullscreen, hidePlayerSize, optionsView]);

  useEffect(() => {
    if (!hasSavedSubtitles && optionsView === 'captions') {
      setOptionsView('main');
    }
  }, [hasSavedSubtitles, optionsView]);

  useEffect(() => {
    if (!optionsOpen) return;

    const handlePointerDown = (e: PointerEvent) => {
      if (optionsContainerRef.current && !optionsContainerRef.current.contains(e.target as Node)) {
        setOptionsOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOptionsOpen(false);
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [optionsOpen]);

  const currentSizeLabel =
    SIZE_OPTIONS.find((opt) => opt.value === sizePreset)?.label ?? 'Medium';

  const trackRef = useRef<HTMLDivElement>(null);
  const previewVideoRef = useRef<HTMLVideoElement>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement>(null);
  const pendingSeekTimeRef = useRef<number | null>(null);
  const lastSeekAtRef = useRef<number>(0);
  const isDraggingRef = useRef(false);

  const [hoverState, setHoverState] = useState<{
    time: number;
    ratio: number;
    centerPx: number;
  } | null>(null);
  const [previewSize, setPreviewSize] = useState<{ width: number; height: number }>({
    width: PREVIEW_WIDTH,
    height: DEFAULT_PREVIEW_HEIGHT,
  });
  const [hasPreviewFrame, setHasPreviewFrame] = useState(false);

  // Reset preview frame and hover state whenever the loaded video URL changes.
  useEffect(() => {
    setHoverState(null);
    setHasPreviewFrame(false);
    pendingSeekTimeRef.current = null;
    isDraggingRef.current = false;
    setPreviewSize({ width: PREVIEW_WIDTH, height: DEFAULT_PREVIEW_HEIGHT });
  }, [previewUrl]);

  const drawPreviewFrame = useCallback(() => {
    const video = previewVideoRef.current;
    const canvas = previewCanvasRef.current;
    if (!video || !canvas || video.readyState < 2) return;

    const vw = video.videoWidth || 16;
    const vh = video.videoHeight || 9;
    const targetH = Math.max(60, Math.min(140, Math.round((PREVIEW_WIDTH * vh) / vw)));

    if (canvas.width !== PREVIEW_WIDTH || canvas.height !== targetH) {
      canvas.width = PREVIEW_WIDTH;
      canvas.height = targetH;
      setPreviewSize({ width: PREVIEW_WIDTH, height: targetH });
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    setHasPreviewFrame(true);
  }, []);

  const triggerPreviewSeek = useCallback((targetTime: number) => {
    const video = previewVideoRef.current;
    if (!video) return;

    if (!Number.isFinite(video.duration) || video.duration <= 0) {
      pendingSeekTimeRef.current = Math.max(0, targetTime);
      return;
    }

    const clampedTime = Math.min(Math.max(targetTime, 0), video.duration);
    const now = performance.now();

    if (video.seeking || now - lastSeekAtRef.current < SEEK_THROTTLE_MS) {
      pendingSeekTimeRef.current = clampedTime;
      return;
    }

    lastSeekAtRef.current = now;
    pendingSeekTimeRef.current = null;
    video.currentTime = clampedTime;
  }, []);

  const handlePreviewLoadedMetadata = useCallback(() => {
    const video = previewVideoRef.current;
    if (!video) return;
    const vw = video.videoWidth || 16;
    const vh = video.videoHeight || 9;
    const targetH = Math.max(60, Math.min(140, Math.round((PREVIEW_WIDTH * vh) / vw)));
    setPreviewSize({ width: PREVIEW_WIDTH, height: targetH });

    if (pendingSeekTimeRef.current !== null && Number.isFinite(video.duration) && video.duration > 0) {
      const target = Math.min(Math.max(pendingSeekTimeRef.current, 0), video.duration);
      pendingSeekTimeRef.current = null;
      lastSeekAtRef.current = performance.now();
      video.currentTime = target;
    }
  }, []);

  const handlePreviewSeeked = useCallback(() => {
    drawPreviewFrame();

    const pending = pendingSeekTimeRef.current;
    const video = previewVideoRef.current;
    if (pending !== null && video) {
      pendingSeekTimeRef.current = null;
      if (Math.abs(video.currentTime - pending) > 0.08) {
        lastSeekAtRef.current = performance.now();
        video.currentTime = pending;
      }
    }
  }, [drawPreviewFrame]);

  const computeSeekFromPointer = useCallback(
    (clientX: number, clientY: number) => {
      const track = trackRef.current;
      if (!track || duration <= 0) return null;
      const rect = track.getBoundingClientRect();
      const span = rotationDeg !== 0 ? rect.height : rect.width;
      if (span <= 0) return null;

      const rawX =
        rotationDeg === 90
          ? clientY - rect.top
          : rotationDeg === -90
            ? rect.bottom - clientY
            : clientX - rect.left;
      const ratio = Math.min(1, Math.max(0, rawX / span));
      const time = ratio * duration;

      const half = PREVIEW_WIDTH / 2;
      const centerPx = Math.min(Math.max(rawX, half), Math.max(half, span - half));

      return { time, ratio, centerPx };
    },
    [duration, rotationDeg],
  );

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || duration <= 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    isDraggingRef.current = true;
    const computed = computeSeekFromPointer(e.clientX, e.clientY);
    if (computed) {
      setHoverState(computed);
      onSeek(computed.time);
      triggerPreviewSeek(computed.time);
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const computed = computeSeekFromPointer(e.clientX, e.clientY);
    if (!computed) return;
    setHoverState(computed);
    triggerPreviewSeek(computed.time);
    if (isDraggingRef.current) {
      onSeek(computed.time);
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (isDraggingRef.current) {
      isDraggingRef.current = false;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    }
    if (e.pointerType === 'touch') {
      setHoverState(null);
      pendingSeekTimeRef.current = null;
    }
  };

  const handlePointerLeave = () => {
    if (!isDraggingRef.current) {
      setHoverState(null);
      pendingSeekTimeRef.current = null;
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (duration <= 0) return;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      onSeek(Math.max(0, currentTime - 5));
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      onSeek(Math.min(duration, currentTime + 5));
    } else if (e.key === 'Home') {
      e.preventDefault();
      onSeek(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      onSeek(duration);
    }
  };

  const playedPct =
    duration > 0 ? Math.min(100, Math.max(0, (currentTime / duration) * 100)) : 0;
  const hoverPct = hoverState ? hoverState.ratio * 100 : 0;

  return (
    <div
      className={`w-full px-3 py-2 ${
        isFullscreenOverlay
          ? 'rounded-card border border-white/15 bg-black/15 backdrop-blur-[2px] shadow-card'
          : 'rounded-b-card bg-base-900'
      }`}
    >
      {/* Hidden video decoder used exclusively for seek-bar frame previews */}
      {previewUrl && (
        <video
          ref={previewVideoRef}
          src={previewUrl}
          muted
          playsInline
          preload={previewUrl.startsWith('blob:') ? 'auto' : 'metadata'}
          onLoadedMetadata={handlePreviewLoadedMetadata}
          onSeeked={handlePreviewSeeked}
          className="pointer-events-none absolute h-px w-px opacity-0"
        />
      )}

      {/* Single compact row: Play/Pause, time, seek bar, duration, PiP, Fullscreen, More popup */}
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={onTogglePlay}
          aria-label={isPlaying ? 'Pause' : 'Play'}
          title={
            shortcutHints?.togglePlay
              ? `${isPlaying ? 'Pause' : 'Play'} (${shortcutHints.togglePlay})`
              : isPlaying
                ? 'Pause'
                : 'Play'
          }
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-neutral-100 text-xs text-neutral-900 transition hover:bg-neutral-200"
        >
          {isPlaying ? '❚❚' : '▶'}
        </button>

        <span
          className={`shrink-0 text-right text-[11px] tabular-nums ${
            isFullscreenOverlay ? 'text-white/90 drop-shadow' : 'text-neutral-400'
          }`}
        >
          {formatTime(currentTime)}
        </span>

        <div
          ref={trackRef}
          role="slider"
          tabIndex={0}
          aria-label="Seek video"
          aria-valuemin={0}
          aria-valuemax={duration || 0}
          aria-valuenow={currentTime}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onPointerLeave={handlePointerLeave}
          onKeyDown={handleKeyDown}
          className="group relative flex h-5 min-w-0 flex-1 cursor-pointer touch-none items-center select-none"
        >
          {/* Floating preview tooltip */}
          {hoverState && duration > 0 && (
            <div
              style={{
                left: `${hoverState.centerPx}px`,
                width: `${previewSize.width}px`,
                transform: 'translateX(-50%)',
              }}
              className="pointer-events-none absolute bottom-full z-30 mb-2.5 flex flex-col items-center overflow-hidden rounded-md border border-base-600 bg-base-950 shadow-card"
            >
              <div
                style={{ width: `${previewSize.width}px`, height: `${previewSize.height}px` }}
                className="relative flex items-center justify-center bg-black"
              >
                <canvas
                  ref={previewCanvasRef}
                  width={previewSize.width}
                  height={previewSize.height}
                  className={`h-full w-full object-contain transition-opacity duration-75 ${
                    hasPreviewFrame ? 'opacity-100' : 'opacity-0'
                  }`}
                />
                {!hasPreviewFrame && (
                  <span className="absolute h-4 w-4 animate-spin rounded-full border-2 border-neutral-600 border-t-neutral-100" />
                )}
              </div>
              <span className="w-full bg-base-950 px-2 py-1 text-center text-[11px] font-medium tabular-nums text-neutral-100">
                {formatTime(hoverState.time)}
              </span>
            </div>
          )}

          {/* Track */}
          <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-base-700 transition-all group-hover:h-2">
            {hoverState && (
              <div
                className="absolute inset-y-0 left-0 bg-white/25"
                style={{ width: `${hoverPct}%` }}
              />
            )}
            <div
              className="absolute inset-y-0 left-0 bg-neutral-100"
              style={{ width: `${playedPct}%` }}
            />
          </div>

          {/* Hover cursor indicator line */}
          {hoverState && (
            <span
              style={{ left: `${hoverPct}%` }}
              className="pointer-events-none absolute top-1/2 h-3 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white/80"
            />
          )}

          {/* Active playback thumb */}
          <span
            style={{ left: `${playedPct}%` }}
            className="pointer-events-none absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white opacity-0 shadow ring-2 ring-neutral-950/60 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
          />
        </div>

        <span
          className={`shrink-0 text-[11px] tabular-nums ${
            isFullscreenOverlay ? 'text-white/90 drop-shadow' : 'text-neutral-400'
          }`}
        >
          {formatTime(duration)}
        </span>

        {hasSavedSubtitles && (
          <button
            type="button"
            onClick={onToggleCaptions}
            aria-label={captionSettings.enabled ? 'Hide Subtitles' : 'Show Subtitles'}
            aria-pressed={captionSettings.enabled}
            title={
              shortcutHints?.toggleCaptions
                ? `Việt Sub (${shortcutHints.toggleCaptions})`
                : 'Việt Sub'
            }
            className={`relative flex h-7 shrink-0 items-center justify-center rounded-md px-1.5 text-[11px] font-bold tracking-tight transition ${
              captionSettings.enabled
                ? 'bg-white/20 text-white ring-1 ring-white/25'
                : 'text-neutral-300 hover:bg-base-800 hover:text-white'
            }`}
          >
            <span>CC</span>
            {captionSettings.enabled && (
              <span
                className={`ml-1 h-1.5 w-1.5 rounded-full ${
                  captionStatus === 'error' ? 'bg-red-400' : 'bg-emerald-400'
                }`}
              />
            )}
          </button>
        )}

        {isPipSupported && !isFullscreen && (
          <button
            type="button"
            onClick={onTogglePip}
            aria-label="Picture in picture"
            title={
              shortcutHints?.togglePip
                ? `Picture in picture (${shortcutHints.togglePip})`
                : 'Picture in picture'
            }
            className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition hover:bg-base-800 ${
              isPipActive ? 'text-neutral-100' : 'text-neutral-300 hover:text-white'
            }`}
          >
            <svg className="h-4 w-4" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
              <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" />
              <rect x="7.5" y="7.5" width="5" height="4" rx="0.8" fill="currentColor" stroke="none" />
            </svg>
          </button>
        )}

        <button
          type="button"
          onClick={onToggleFullscreen}
          aria-label={isFullscreen ? 'Exit fullscreen' : 'Fullscreen'}
          title={
            shortcutHints?.toggleFullscreen
              ? `${isFullscreen ? 'Exit fullscreen' : 'Fullscreen'} (${shortcutHints.toggleFullscreen})`
              : isFullscreen
                ? 'Exit fullscreen'
                : 'Fullscreen'
          }
          className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition hover:bg-base-800 ${
            isFullscreen ? 'text-neutral-100' : 'text-neutral-300 hover:text-white'
          }`}
        >
          {isFullscreen ? (
            <svg className="h-4 w-4" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
              <path d="M6 2.5V6H2.5M10 2.5V6h3.5M6 13.5V10H2.5M10 13.5V10h3.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          ) : (
            <svg className="h-4 w-4" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
              <path d="M2.5 6V2.5H6M13.5 6V2.5H10M2.5 10v3.5H6M13.5 10v3.5H10" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          )}
        </button>

        {/* Expanded options popup: Speed, Live Captions & Player size */}
        <div ref={optionsContainerRef} className="relative shrink-0">
          <button
            type="button"
            onClick={() => {
              setOptionsView('main');
              setOptionsOpen((prev) => !prev);
            }}
            aria-label="More playback options"
            aria-haspopup="dialog"
            aria-expanded={optionsOpen}
            title={isFullscreen || hidePlayerSize ? 'Playback & caption options' : 'Speed, captions & player size'}
            className={`flex h-7 w-7 items-center justify-center rounded-md transition ${
              optionsOpen
                ? 'bg-white/15 text-white'
                : 'text-neutral-300 hover:bg-base-800 hover:text-white'
            }`}
          >
            <svg className="h-4 w-4" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
              <circle cx="8" cy="3" r="1.3" />
              <circle cx="8" cy="8" r="1.3" />
              <circle cx="8" cy="13" r="1.3" />
            </svg>
          </button>

          {optionsOpen && (
            <div
              role="dialog"
              aria-label="Playback options"
              className={`absolute bottom-full right-0 z-40 mb-2 overflow-hidden rounded-2xl border border-base-700 bg-neutral-900/95 shadow-card backdrop-blur-md animate-fadeIn ${
                optionsView === 'speed'
                  ? 'w-80 max-w-[calc(100vw-2rem)] p-4'
                  : optionsView === 'captions'
                    ? 'w-72 max-w-[calc(100vw-2rem)] p-3'
                    : 'w-56 p-1.5'
              }`}
            >
              {optionsView === 'main' && (
                <div className="flex flex-col gap-0.5">
                  <button
                    type="button"
                    onClick={() => setOptionsView('speed')}
                    className="flex w-full items-center justify-between rounded-xl px-3 py-2 text-xs text-neutral-200 transition hover:bg-white/10"
                  >
                    <span>Speed</span>
                    <span className="flex items-center gap-1 tabular-nums text-neutral-400">
                      <span>{playbackRate.toFixed(2)}x</span>
                      <span aria-hidden="true">›</span>
                    </span>
                  </button>
                  {hasSavedSubtitles && (
                    <button
                      type="button"
                      onClick={() => setOptionsView('captions')}
                      className="flex w-full items-center justify-between rounded-xl px-3 py-2 text-xs text-neutral-200 transition hover:bg-white/10"
                    >
                      <span>Subtitles (VI)</span>
                      <span className="flex items-center gap-1 text-neutral-400">
                        <span>
                          {captionSettings.enabled
                            ? captionSettings.displayMode === 'bilingual'
                              ? 'EN+VI'
                              : captionSettings.displayMode === 'en'
                                ? 'EN'
                                : 'VI'
                            : 'Off'}
                        </span>
                        <span aria-hidden="true">›</span>
                      </span>
                    </button>
                  )}
                  {!isFullscreen && !hidePlayerSize && (
                    <button
                      type="button"
                      onClick={() => setOptionsView('size')}
                      className="flex w-full items-center justify-between rounded-xl px-3 py-2 text-xs text-neutral-200 transition hover:bg-white/10"
                    >
                      <span>Player size</span>
                      <span className="flex items-center gap-1 text-neutral-400">
                        <span>{currentSizeLabel}</span>
                        <span aria-hidden="true">›</span>
                      </span>
                    </button>
                  )}
                  {onDeleteVideo && (
                    <>
                      <div className="my-1 border-t border-white/10" />
                      <button
                        type="button"
                        onClick={() => {
                          setOptionsOpen(false);
                          onDeleteVideo();
                        }}
                        className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-xs text-red-400 transition hover:bg-red-500/10 hover:text-red-300"
                      >
                        <span aria-hidden="true">🗑</span>
                        <span>Delete video</span>
                      </button>
                    </>
                  )}
                </div>
              )}

              {optionsView === 'speed' && (
                <div>
                  <button
                    type="button"
                    onClick={() => setOptionsView('main')}
                    className="mb-2 flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-neutral-400 transition hover:bg-white/10 hover:text-white"
                  >
                    <span aria-hidden="true">←</span>
                    <span>Back</span>
                  </button>
                  <SpeedControlPanel
                    playbackRate={playbackRate}
                    onChange={onPlaybackRateChange}
                    subtitle="Applies to this video only"
                  />
                </div>
              )}

              {optionsView === 'captions' && hasSavedSubtitles && (
                <div className="flex max-h-[70vh] flex-col gap-3 overflow-y-auto pr-0.5">
                  <div className="flex items-center justify-between border-b border-base-800 pb-2">
                    <button
                      type="button"
                      onClick={() => setOptionsView('main')}
                      className="flex items-center gap-1 rounded-md px-1 py-0.5 text-xs text-neutral-400 transition hover:bg-white/10 hover:text-white"
                    >
                      <span aria-hidden="true">←</span>
                      <span>Subtitles (VI)</span>
                    </button>
                  </div>

                  <div className="flex items-center justify-between">
                    <div>
                      <p className="text-xs font-medium text-neutral-100">Show Subtitles</p>
                      <p className="text-[10px] text-neutral-400">
                        {captionCuesCount} lines cached
                      </p>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={captionSettings.enabled}
                      onClick={onToggleCaptions}
                      className={`relative h-5 w-9 rounded-full transition ${
                        captionSettings.enabled ? 'bg-emerald-500' : 'bg-base-700'
                      }`}
                    >
                      <span
                        className={`block h-4 w-4 rounded-full bg-white shadow transition-transform ${
                          captionSettings.enabled ? 'translate-x-4' : 'translate-x-0.5'
                        }`}
                      />
                    </button>
                  </div>

                  <div className="rounded-xl border border-base-800 bg-base-950/60 p-2">
                    <div className="mb-1.5 flex items-center justify-between text-[11px]">
                      <span className="font-medium text-neutral-200">
                        Subtitles ({captionTracks.length})
                      </span>
                      <span className="text-[10px] text-neutral-500">Select version</span>
                    </div>
                    <div className="flex max-h-32 flex-col gap-1 overflow-y-auto pr-0.5">
                      {captionTracks.map((track) => {
                        const isActiveTrack = track.trackId === activeCaptionTrackId;
                        const trackComplete = isTrackComplete(
                          track,
                          duration > 0 ? duration : null,
                        );
                        const trackSecs = computeTotalCoveredSeconds(track.processedWindows);
                        return (
                          <button
                            key={track.trackId}
                            type="button"
                            onClick={() => onSelectCaptionTrack?.(track.trackId)}
                            className={`flex w-full flex-col rounded-lg px-2 py-1 text-left transition ${
                              isActiveTrack
                                ? 'border border-emerald-500/40 bg-emerald-500/15 text-emerald-100'
                                : 'bg-base-900 text-neutral-300 hover:bg-white/10'
                            }`}
                          >
                            <span className="flex items-center gap-1.5 truncate text-[11px] font-medium">
                              <span className="shrink-0 text-[9px]">
                                {isActiveTrack ? '●' : '○'}
                              </span>
                              <span className="truncate">{getCaptionTrackLabel(track)}</span>
                            </span>
                            <span className="pl-3.5 text-[9px] text-neutral-400">
                              {track.cues.length} lines · {formatTime(trackSecs)}
                              {trackComplete ? ' ✓' : ' (partial)'}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div>
                    <p className="mb-1 text-[11px] text-neutral-400">Display</p>
                    <div className="grid grid-cols-3 gap-1 rounded-xl bg-base-950/70 p-1">
                      {(
                        [
                          { value: 'vi', label: 'Việt Sub' },
                          { value: 'bilingual', label: 'EN + VI' },
                          { value: 'en', label: 'English' },
                        ] as { value: CaptionDisplayMode; label: string }[]
                      ).map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() => onUpdateCaptionSettings({ displayMode: opt.value })}
                          className={`rounded-lg px-2 py-1 text-[11px] font-medium transition ${
                            captionSettings.displayMode === opt.value
                              ? 'bg-neutral-100 text-neutral-900'
                              : 'text-neutral-300 hover:text-white'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <p className="mb-1 text-[11px] text-neutral-400">Text Size</p>
                    <div className="grid grid-cols-3 gap-1 rounded-xl bg-base-950/70 p-1">
                      {(
                        [
                          { value: 'sm', label: 'Small' },
                          { value: 'md', label: 'Medium' },
                          { value: 'lg', label: 'Large' },
                        ] as { value: CaptionFontSize; label: string }[]
                      ).map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() => onUpdateCaptionSettings({ fontSize: opt.value })}
                          className={`rounded-lg px-2 py-1 text-[11px] font-medium transition ${
                            captionSettings.fontSize === opt.value
                              ? 'bg-neutral-100 text-neutral-900'
                              : 'text-neutral-300 hover:text-white'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-1.5 border-t border-base-800 pt-2 text-[11px]">
                    <span className="tabular-nums text-neutral-400">
                      {captionCuesCount} lines · {formatTime(captionProcessedSeconds)}
                    </span>
                    <button
                      type="button"
                      disabled={captionCuesCount === 0}
                      onClick={onExportCaptionsSrt}
                      title="Export subtitles as .SRT"
                      className="rounded-md border border-base-700 px-2 py-0.5 text-neutral-200 transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      .SRT
                    </button>
                  </div>
                </div>
              )}

              {optionsView === 'size' && !isFullscreen && !hidePlayerSize && (
                <div className="flex flex-col gap-0.5">
                  <button
                    type="button"
                    onClick={() => setOptionsView('main')}
                    className="mb-1 flex items-center gap-1 border-b border-base-800 px-3 py-1.5 text-xs text-neutral-400 transition hover:text-white"
                  >
                    <span aria-hidden="true">←</span>
                    <span>Player size</span>
                  </button>
                  {SIZE_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => {
                        onSizeChange(opt.value);
                        setOptionsOpen(false);
                      }}
                      className={`flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-xs transition hover:bg-white/10 ${
                        opt.value === sizePreset ? 'font-medium text-neutral-100' : 'text-neutral-200'
                      }`}
                    >
                      <span>{opt.label}</span>
                      {opt.value === sizePreset && <span aria-hidden="true">✓</span>}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
