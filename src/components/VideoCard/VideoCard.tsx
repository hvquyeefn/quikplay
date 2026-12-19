import { useEffect, useRef, useState, type MouseEvent, type TouchEvent } from 'react';
import { useVideoPreview } from '../../hooks/useVideoPreview';
import {
  CAPTION_QUALITY_PROFILES,
  MAX_BEAM_SIZE,
  MAX_TRANSLATOR_ENGINE,
  MAX_WHISPER_MODEL,
  type CaptionGenerationConfig,
  type CaptionQueueItemStatus,
  type VideoCaptionSummary,
} from '../../types/captions';
import type { LibraryVideo } from '../../types/video';
import { getCaptionTrackId, getCaptionTrackShortLabel } from '../../utils/captionTracks';
import { formatTime } from '../../utils/format';

export interface VideoQueueEntry {
  position: number;
  status: CaptionQueueItemStatus;
  progressPct: number;
}

interface VideoCardProps {
  video: LibraryVideo;
  isActive: boolean;
  captionSummary?: VideoCaptionSummary;
  queueEntry?: VideoQueueEntry;
  defaultQuality?: CaptionGenerationConfig;
  onSelect: (video: LibraryVideo) => void;
  onResetProgress: (videoId: string) => void;
  onToggleWatchedFull: (video: LibraryVideo) => void;
  onRequestDelete: (video: LibraryVideo) => void;
  onEnqueueCaptions: (
    video: LibraryVideo,
    options?: { moveToFront?: boolean; quality?: CaptionGenerationConfig },
  ) => void;
  onRemoveFromQueue: (videoId: string) => void;
  onSelectCaptionTrack: (videoId: string, trackId: string) => void;
  onResetCaptions: (
    video: LibraryVideo,
    options?: {
      quality?: CaptionGenerationConfig;
      trackId?: string;
      trackLabel?: string;
      cuesCount?: number;
    },
  ) => void;
  onDeleteCaptions: (
    videoId: string,
    trackId?: string,
    trackLabel?: string,
    cuesCount?: number,
  ) => void;
}

export function VideoCard({
  video,
  isActive,
  captionSummary,
  queueEntry,
  defaultQuality,
  onSelect,
  onResetProgress,
  onToggleWatchedFull,
  onRequestDelete,
  onEnqueueCaptions,
  onRemoveFromQueue,
  onSelectCaptionTrack,
  onResetCaptions,
  onDeleteCaptions,
}: VideoCardProps) {
  const isPreloadingCaptions = queueEntry?.status === 'processing';
  const isQueued = queueEntry?.status === 'waiting';
  const preloadingPct = queueEntry?.progressPct ?? 0;
  const [menuOpen, setMenuOpen] = useState(false);
  const menuContainerRef = useRef<HTMLDivElement>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const suppressNextClickRef = useRef(false);
  const lastTouchAtRef = useRef(0);

  useEffect(() => {
    return () => {
      if (longPressTimerRef.current !== null) {
        window.clearTimeout(longPressTimerRef.current);
      }
    };
  }, []);

  const preview = useVideoPreview({
    videoId: video.id,
    handle: video.handle,
    streamUrl: video.streamUrl,
    duration: video.duration,
  });

  const progressPct = video.progress?.progress ?? 0;
  const watchedFull = Boolean(video.progress?.watchedFull || video.progress?.completed);
  const status = video.progress?.completed
    ? 'Completed'
    : progressPct > 0
      ? 'Watching'
      : 'Not Started';

  const effectiveDuration =
    video.duration ?? (preview.previewDuration > 0 ? preview.previewDuration : null);

  const previewProgressPct =
    preview.previewDuration > 0
      ? Math.min(100, Math.max(0, (preview.previewTime / preview.previewDuration) * 100))
      : 0;

  const handleClick = () => {
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false;
      return;
    }
    setMenuOpen(false);
    preview.stopPreview();
    onSelect(video);
  };

  const clearLongPress = () => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  };

  const handleCardTouchStart = (e: TouchEvent<HTMLButtonElement>) => {
    if (e.touches.length !== 1) return;
    lastTouchAtRef.current = Date.now();
    const touch = e.touches[0];
    touchStartRef.current = { x: touch.clientX, y: touch.clientY };
    clearLongPress();
    longPressTimerRef.current = window.setTimeout(() => {
      longPressTimerRef.current = null;
      suppressNextClickRef.current = true;
      if (preview.isReady || preview.isLoading) {
        preview.stopPreview();
      } else {
        preview.startPreview(true);
      }
    }, 350);
  };

  const handleCardTouchMove = (e: TouchEvent<HTMLButtonElement>) => {
    const start = touchStartRef.current;
    if (!start || e.touches.length !== 1) return;
    const touch = e.touches[0];
    if (Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > 10) {
      clearLongPress();
    }
  };

  const handleCardTouchEnd = () => {
    lastTouchAtRef.current = Date.now();
    touchStartRef.current = null;
    clearLongPress();
  };

  const handleMouseEnter = () => {
    if (Date.now() - lastTouchAtRef.current < 800) return;
    preview.handlers.onMouseEnter();
  };

  const handleMouseLeave = () => {
    if (Date.now() - lastTouchAtRef.current < 800) return;
    preview.handlers.onMouseLeave();
  };

  const handleTouchScrub = (e: TouchEvent<HTMLDivElement>) => {
    if (e.touches.length !== 1) return;
    e.stopPropagation();
    lastTouchAtRef.current = Date.now();
    const touch = e.touches[0];
    preview.handlers.onScrubMove(touch.clientX, e.currentTarget.getBoundingClientRect());
  };

  const handleTouchScrubEnd = (e: TouchEvent<HTMLDivElement>) => {
    e.stopPropagation();
    lastTouchAtRef.current = Date.now();
    preview.handlers.onScrubLeave();
  };

  const handleToggleMobilePreview = (e: MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    lastTouchAtRef.current = Date.now();
    if (preview.isReady || preview.isLoading) {
      preview.stopPreview();
    } else {
      preview.startPreview(true);
    }
  };

  useEffect(() => {
    if (!menuOpen) {
      return;
    }

    const handlePointerDown = (e: PointerEvent) => {
      if (menuContainerRef.current && !menuContainerRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMenuOpen(false);
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [menuOpen]);

  const handleToggleMenu = () => {
    preview.stopPreview();
    setMenuOpen((prev) => !prev);
  };

  const handleScrubMove = (e: MouseEvent<HTMLDivElement>) => {
    preview.handlers.onScrubMove(e.clientX, e.currentTarget.getBoundingClientRect());
  };

  return (
    <div
      className={`group relative flex flex-col gap-2 rounded-card p-1.5 text-left transition ${
        isActive ? 'bg-white/15 ring-1 ring-neutral-100' : 'hover:bg-base-800'
      }`}
    >
      <div className="relative">
        <button
          type="button"
          onClick={handleClick}
          onMouseEnter={handleMouseEnter}
          onMouseLeave={handleMouseLeave}
          onTouchStart={handleCardTouchStart}
          onTouchMove={handleCardTouchMove}
          onTouchEnd={handleCardTouchEnd}
          onTouchCancel={handleCardTouchEnd}
          onContextMenu={(e) => {
            if (Date.now() - lastTouchAtRef.current < 1000) {
              e.preventDefault();
            }
          }}
          aria-label={`Play ${video.name}`}
          className="thumb-hover relative block aspect-video w-full select-none overflow-hidden rounded-card bg-base-800 text-left"
        >
        {video.thumbnailUrl ? (
          <img
            src={video.thumbnailUrl}
            alt=""
            className="h-full w-full object-cover"
            draggable={false}
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center text-neutral-600">
            <span className="text-2xl">🎬</span>
          </div>
        )}

        {preview.previewUrl && !preview.hasError && (
          <video
            ref={preview.videoRef}
            src={preview.previewUrl}
            muted
            playsInline
            loop={!preview.isSegmented}
            preload="auto"
            onLoadedMetadata={preview.handlers.onLoadedMetadata}
            onCanPlay={preview.handlers.onCanPlay}
            onSeeked={preview.handlers.onSeeked}
            onTimeUpdate={preview.handlers.onTimeUpdate}
            onEnded={preview.handlers.onEnded}
            onError={preview.handlers.onError}
            className={`pointer-events-none absolute inset-0 h-full w-full object-cover transition-opacity duration-200 ${
              preview.isReady ? 'opacity-100' : 'opacity-0'
            }`}
          />
        )}

        {/* Fallback play icon overlay when static thumbnail is hovered before preview starts */}
        <div
          className={`pointer-events-none absolute inset-0 flex items-center justify-center transition duration-200 ${
            preview.isReady
              ? 'opacity-0'
              : 'bg-black/0 opacity-0 group-hover:bg-black/30 group-hover:opacity-100'
          }`}
        >
          <span className="text-3xl text-white drop-shadow">▶</span>
        </div>

        {/* Subtle bottom gradient when previewing so timeline & timestamps stay legible */}
        {preview.isReady && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-black/80 via-black/30 to-transparent" />
        )}

        {isActive && (
          <span className="pointer-events-none absolute left-1.5 top-1.5 rounded bg-neutral-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-neutral-900">
            Playing
          </span>
        )}

        {preview.isLoading && !preview.isReady && (
          <span className="pointer-events-none absolute right-1.5 top-1.5 flex items-center gap-1 rounded bg-black/70 px-1.5 py-0.5 text-[10px] font-medium text-neutral-200 backdrop-blur-sm">
            <span className="h-2.5 w-2.5 animate-spin rounded-full border border-neutral-400 border-t-neutral-100" />
          </span>
        )}

        {preview.isReady && (
          <span className="pointer-events-none absolute right-1.5 top-1.5 flex items-center gap-1.5 rounded bg-black/70 px-1.5 py-0.5 text-[10px] font-medium text-neutral-100 backdrop-blur-sm">
            <span className="flex h-2.5 items-end gap-[2px]" aria-hidden="true">
              <span className="preview-eq-bar w-[2px] rounded-full bg-neutral-100" />
              <span className="preview-eq-bar w-[2px] rounded-full bg-neutral-100" />
              <span className="preview-eq-bar w-[2px] rounded-full bg-neutral-100" />
            </span>
            <span>{preview.isScrubbing ? 'Scrubbing' : 'Preview'}</span>
          </span>
        )}

        {watchedFull && (
          <span
            className={`pointer-events-none absolute left-1.5 flex h-5 items-center gap-1 rounded bg-black/75 px-1.5 text-[10px] font-medium text-emerald-400 ${
              preview.isReady ? 'bottom-2.5' : 'bottom-2'
            }`}
            title="Watched in full"
            aria-label="Watched in full"
          >
            <svg
              className="h-3 w-3"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.3"
              aria-hidden="true"
            >
              <path d="M3.5 8.5L6.5 11.5L12.5 4.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </span>
        )}

        {/* Duration badge (or live preview timestamp when previewing) */}
        {preview.isReady ? (
          <span className="pointer-events-none absolute bottom-2.5 right-1.5 rounded bg-black/75 px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-neutral-100">
            {formatTime(preview.previewTime)}
            {effectiveDuration != null && (
              <span className="text-neutral-400"> / {formatTime(effectiveDuration)}</span>
            )}
          </span>
        ) : (
          <span className="pointer-events-none absolute bottom-2 right-1.5 rounded bg-black/75 px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-neutral-100">
            {effectiveDuration != null ? formatTime(effectiveDuration) : '--:--'}
          </span>
        )}

        {/* Interactive preview scrub timeline (bottom edge) when previewing, else saved watch progress */}
        {preview.isReady ? (
          <div
            onMouseMove={handleScrubMove}
            onMouseLeave={preview.handlers.onScrubLeave}
            onTouchStart={handleTouchScrub}
            onTouchMove={handleTouchScrub}
            onTouchEnd={handleTouchScrubEnd}
            onTouchCancel={handleTouchScrubEnd}
            className="absolute inset-x-0 bottom-0 flex h-8 cursor-ew-resize touch-none items-end sm:h-7"
            title="Move cursor along timeline to scrub preview"
          >
            <div
              className={`relative w-full bg-white/25 transition-all duration-150 ${
                preview.isScrubbing ? 'h-1.5' : 'h-1'
              }`}
            >
              {/* Segment checkpoint markers for overview highlights */}
              {preview.isSegmented &&
                preview.segmentRatios.map((ratio, idx) => (
                  <span
                    key={ratio}
                    style={{ left: `${ratio * 100}%` }}
                    className={`pointer-events-none absolute top-1/2 h-1.5 w-[2px] -translate-x-1/2 -translate-y-1/2 rounded-full transition-colors ${
                      !preview.isScrubbing && idx === preview.activeSegment
                        ? 'bg-white'
                        : 'bg-white/45'
                    }`}
                  />
                ))}

              <div
                className={`h-full bg-neutral-100 ${preview.isScrubbing ? '' : 'transition-[width] duration-75'}`}
                style={{ width: `${previewProgressPct}%` }}
              />

              {preview.isScrubbing && preview.scrubRatio !== null && (
                <span
                  style={{ left: `${preview.scrubRatio * 100}%` }}
                  className="pointer-events-none absolute top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow ring-2 ring-neutral-950/60"
                />
              )}
            </div>
          </div>
        ) : (
          progressPct > 0 && (
            <div className="pointer-events-none absolute inset-x-0 bottom-0 h-1 bg-black/40">
              <div className="h-full bg-neutral-100" style={{ width: `${progressPct}%` }} />
            </div>
          )
        )}
        </button>

        {/* Mobile touch-only button to start/stop video preview without opening the player */}
        {preview.isReady || preview.isLoading ? (
          <button
            type="button"
            onClick={handleToggleMobilePreview}
            aria-label="Stop preview"
            className="absolute right-1.5 top-1.5 z-10 h-6 w-16 rounded sm:hidden"
          />
        ) : (
          <button
            type="button"
            onClick={handleToggleMobilePreview}
            aria-label="Preview video"
            className="absolute right-1.5 top-1.5 z-10 flex h-7 w-7 items-center justify-center rounded-full bg-black/65 text-white backdrop-blur-sm transition active:scale-95 sm:hidden"
          >
            <svg
              className="h-3.5 w-3.5"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              aria-hidden="true"
            >
              <path
                d="M1.75 8s2.25-4 6.25-4 6.25 4 6.25 4-2.25 4-6.25 4-6.25-4-6.25-4Z"
                strokeLinejoin="round"
              />
              <circle cx="8" cy="8" r="1.75" />
            </svg>
          </button>
        )}
      </div>

      <div className="flex items-start justify-between gap-1 px-0.5">
        <button
          type="button"
          onClick={handleClick}
          className="min-w-0 flex-1 text-left"
          title={video.name}
        >
          <p className="truncate text-sm font-medium text-neutral-200">{video.name}</p>
          <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-neutral-500">
            <span>{status}</span>
            {progressPct > 0 && <span>· {Math.round(progressPct)}%</span>}
            {isPreloadingCaptions ? (
              <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
                VI {preloadingPct}%
              </span>
            ) : isQueued ? (
              <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
                Queue #{queueEntry?.position}
              </span>
            ) : captionSummary &&
              (captionSummary.tracks.length > 0 ||
                captionSummary.cuesCount > 0 ||
                captionSummary.processedSeconds > 0) ? (
              <span
                title={
                  captionSummary.recordCompleted
                    ? 'Subtitles available'
                    : 'Partial subtitles cached'
                }
                className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                  captionSummary.recordCompleted
                    ? 'bg-emerald-500/15 text-emerald-300'
                    : 'bg-white/10 text-neutral-300'
                }`}
              >
                {captionSummary.recordCompleted ? 'VI ✓' : 'VI'}
              </span>
            ) : null}
          </div>
        </button>

        <div ref={menuContainerRef} className="relative shrink-0">
          <button
            type="button"
            onClick={handleToggleMenu}
            aria-label={`Actions for ${video.name}`}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            className={`flex h-7 w-7 items-center justify-center rounded-full text-neutral-400 transition hover:bg-base-700 hover:text-neutral-100 ${
              menuOpen ? 'bg-base-700 text-neutral-100' : ''
            }`}
          >
            <svg
              className="h-4 w-4"
              viewBox="0 0 16 16"
              fill="currentColor"
              aria-hidden="true"
            >
              <circle cx="8" cy="3" r="1.35" />
              <circle cx="8" cy="8" r="1.35" />
              <circle cx="8" cy="13" r="1.35" />
            </svg>
          </button>

          {menuOpen && (
            <div
              role="menu"
              className="absolute bottom-full right-0 z-30 mb-1.5 w-52 overflow-hidden rounded-card border border-base-700 bg-base-900 py-1 shadow-card animate-fadeIn"
            >
              <button
                type="button"
                role="menuitem"
                onClick={handleClick}
                className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-neutral-200 transition hover:bg-base-800"
              >
                <span aria-hidden="true">▶</span>
                <span>Play video</span>
              </button>

              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  onToggleWatchedFull(video);
                }}
                className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-neutral-200 transition hover:bg-base-800"
              >
                <span aria-hidden="true" className={watchedFull ? 'text-emerald-400' : ''}>
                  ✓
                </span>
                <span>{watchedFull ? 'Unmark watched' : 'Mark as watched'}</span>
              </button>

              {video.handle &&
                (isPreloadingCaptions ? (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    onRemoveFromQueue(video.id);
                  }}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-amber-300 transition hover:bg-base-800"
                >
                  <span aria-hidden="true">■</span>
                  <span>Stop sub generation</span>
                </button>
              ) : isQueued ? (
                <>
                  {(queueEntry?.position ?? 1) > 1 && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMenuOpen(false);
                        onEnqueueCaptions(video, { moveToFront: true });
                      }}
                      className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-neutral-200 transition hover:bg-base-800"
                    >
                      <span aria-hidden="true">⤒</span>
                      <span>Move to next in queue</span>
                    </button>
                  )}
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false);
                      onRemoveFromQueue(video.id);
                    }}
                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-neutral-300 transition hover:bg-base-800"
                  >
                    <span aria-hidden="true">✕</span>
                    <span>Remove from sub queue</span>
                  </button>
                </>
              ) : (
                <>
                  {(() => {
                    const localProfile = CAPTION_QUALITY_PROFILES[0];
                    const localTrackId = getCaptionTrackId(localProfile);
                    const existingLocalTrack = captionSummary?.tracks.find(
                      (t) => t.trackId === localTrackId,
                    );
                    const isSaved = Boolean(existingLocalTrack?.completed);

                    return (
                      <button
                        type="button"
                        role="menuitem"
                        disabled={isSaved}
                        title={
                          isSaved
                            ? 'Local AI subtitle already saved (use ↺ below to regenerate)'
                            : existingLocalTrack
                              ? 'Resume Local AI subtitle generation'
                              : localProfile.hint
                        }
                        onClick={() => {
                          if (isSaved) return;
                          setMenuOpen(false);
                          onEnqueueCaptions(video, {
                            quality: {
                              modelPreset: localProfile.modelPreset,
                              numBeams: localProfile.numBeams,
                              translatorEngine: localProfile.translatorEngine,
                            },
                          });
                        }}
                        className={`flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs transition ${
                          isSaved
                            ? 'cursor-not-allowed text-neutral-500 opacity-60'
                            : 'text-neutral-200 hover:bg-base-800'
                        }`}
                      >
                        <span className="flex items-center gap-2">
                          <span aria-hidden="true">{isSaved ? '✓' : '+'}</span>
                          <span>
                            {isSaved
                              ? 'Local AI sub saved'
                              : existingLocalTrack
                                ? 'Resume Local AI sub'
                                : 'Add to sub queue'}
                          </span>
                        </span>
                        <span className="text-[9px] text-emerald-300/80">Local AI</span>
                      </button>
                    );
                  })()}
                </>
              ))}

              {captionSummary && captionSummary.tracks.length > 0 && (
                <div className="my-1 border-t border-base-800 px-2 pt-1.5">
                  <p className="mb-1 px-1 text-[10px] font-medium uppercase tracking-wide text-neutral-500">
                    Saved subs ({captionSummary.tracks.length})
                  </p>
                  <div className="flex max-h-28 flex-col gap-0.5 overflow-y-auto">
                    {captionSummary.tracks.map((track) => {
                      const isTrackActive = track.trackId === captionSummary.activeTrackId;
                      return (
                        <div
                          key={track.trackId}
                          className={`flex items-center justify-between gap-1 rounded px-1.5 py-1 text-[10px] ${
                            isTrackActive ? 'bg-emerald-500/15 text-emerald-200' : 'text-neutral-300 hover:bg-base-800'
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => {
                              onSelectCaptionTrack(video.id, track.trackId);
                            }}
                            className="flex min-w-0 flex-1 items-center gap-1 text-left"
                            title={`${track.label} · ${track.cuesCount} lines`}
                          >
                            <span className="shrink-0 text-[9px]">
                              {isTrackActive ? '●' : '○'}
                            </span>
                            <span className="truncate font-medium">
                              {getCaptionTrackShortLabel(track)}
                            </span>
                            <span className="shrink-0 text-[9px] text-neutral-400">
                              {track.cuesCount}L{track.completed ? ' ✓' : ''}
                            </span>
                          </button>
                          <div className="flex shrink-0 items-center gap-0.5">
                            <button
                              type="button"
                              disabled={isPreloadingCaptions}
                              onClick={() => {
                                if (isPreloadingCaptions) return;
                                setMenuOpen(false);
                                onResetCaptions(video, {
                                  trackId: track.trackId,
                                  trackLabel: track.label,
                                  cuesCount: track.cuesCount,
                                  quality: {
                                    modelPreset: MAX_WHISPER_MODEL,
                                    numBeams: MAX_BEAM_SIZE,
                                    translatorEngine: MAX_TRANSLATOR_ENGINE,
                                  },
                                });
                              }}
                              title={
                                isPreloadingCaptions
                                  ? 'Cannot reset while this video is processing in Sub Queue'
                                  : `Reset ${track.label}`
                              }
                              aria-label={`Reset ${track.label} subtitle`}
                              className="rounded px-1 text-[10px] text-neutral-400 transition hover:bg-amber-500/20 hover:text-amber-200 disabled:cursor-not-allowed disabled:opacity-40"
                            >
                              ↺
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setMenuOpen(false);
                                onDeleteCaptions(
                                  video.id,
                                  track.trackId,
                                  track.label,
                                  track.cuesCount,
                                );
                              }}
                              title={`Delete ${track.label}`}
                              aria-label={`Delete ${track.label} subtitle`}
                              className="rounded px-1 text-[10px] text-neutral-500 transition hover:bg-red-500/20 hover:text-red-300"
                            >
                              ✕
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {(progressPct > 0 || video.progress?.completed) && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    onResetProgress(video.id);
                  }}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-neutral-200 transition hover:bg-base-800"
                >
                  <span aria-hidden="true">↺</span>
                  <span>Reset progress</span>
                </button>
              )}

              {video.handle && (
                <>
                  <div className="my-1 border-t border-base-800" />

                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false);
                      onRequestDelete(video);
                    }}
                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-red-400 transition hover:bg-red-500/10 hover:text-red-300"
                  >
                    <span aria-hidden="true">🗑</span>
                    <span>Delete video</span>
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
