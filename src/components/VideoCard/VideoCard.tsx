import { type MouseEvent } from 'react';
import { useVideoPreview } from '../../hooks/useVideoPreview';
import type { LibraryVideo } from '../../types/video';
import { formatTime } from '../../utils/format';

interface VideoCardProps {
  video: LibraryVideo;
  isActive: boolean;
  onSelect: (video: LibraryVideo) => void;
}

export function VideoCard({ video, isActive, onSelect }: VideoCardProps) {
  const preview = useVideoPreview({
    videoId: video.id,
    handle: video.handle,
    duration: video.duration,
  });

  const progressPct = video.progress?.progress ?? 0;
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
    preview.stopPreview();
    onSelect(video);
  };

  const handleScrubMove = (e: MouseEvent<HTMLDivElement>) => {
    preview.handlers.onScrubMove(e.clientX, e.currentTarget.getBoundingClientRect());
  };

  return (
    <button
      type="button"
      onClick={handleClick}
      onMouseEnter={preview.handlers.onMouseEnter}
      onMouseLeave={preview.handlers.onMouseLeave}
      className={`group flex flex-col gap-2 rounded-card p-1.5 text-left transition ${
        isActive ? 'bg-accent-muted ring-1 ring-accent' : 'hover:bg-base-800'
      }`}
    >
      <div className="thumb-hover relative aspect-video w-full overflow-hidden rounded-card bg-base-800">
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
          <span className="pointer-events-none absolute left-1.5 top-1.5 rounded bg-accent px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-white">
            Playing
          </span>
        )}

        {preview.isLoading && !preview.isReady && (
          <span className="pointer-events-none absolute right-1.5 top-1.5 flex items-center gap-1 rounded bg-black/70 px-1.5 py-0.5 text-[10px] font-medium text-neutral-200 backdrop-blur-sm">
            <span className="h-2.5 w-2.5 animate-spin rounded-full border border-neutral-400 border-t-accent" />
          </span>
        )}

        {preview.isReady && (
          <span className="pointer-events-none absolute right-1.5 top-1.5 flex items-center gap-1.5 rounded bg-black/70 px-1.5 py-0.5 text-[10px] font-medium text-neutral-100 backdrop-blur-sm">
            <span className="flex h-2.5 items-end gap-[2px]" aria-hidden="true">
              <span className="preview-eq-bar w-[2px] rounded-full bg-accent" />
              <span className="preview-eq-bar w-[2px] rounded-full bg-accent" />
              <span className="preview-eq-bar w-[2px] rounded-full bg-accent" />
            </span>
            <span>{preview.isScrubbing ? 'Scrubbing' : 'Preview'}</span>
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
          effectiveDuration != null && (
            <span className="pointer-events-none absolute bottom-1.5 right-1.5 rounded bg-black/70 px-1.5 py-0.5 text-[11px] font-medium text-neutral-100">
              {formatTime(effectiveDuration)}
            </span>
          )
        )}

        {/* Interactive preview scrub timeline (bottom edge) when previewing, else saved watch progress */}
        {preview.isReady ? (
          <div
            onMouseMove={handleScrubMove}
            onMouseLeave={preview.handlers.onScrubLeave}
            className="absolute inset-x-0 bottom-0 flex h-7 cursor-ew-resize items-end"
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
                className={`h-full bg-accent ${preview.isScrubbing ? '' : 'transition-[width] duration-75'}`}
                style={{ width: `${previewProgressPct}%` }}
              />

              {preview.isScrubbing && preview.scrubRatio !== null && (
                <span
                  style={{ left: `${preview.scrubRatio * 100}%` }}
                  className="pointer-events-none absolute top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow ring-2 ring-accent"
                />
              )}
            </div>
          </div>
        ) : (
          progressPct > 0 && (
            <div className="pointer-events-none absolute inset-x-0 bottom-0 h-1 bg-black/40">
              <div className="h-full bg-accent" style={{ width: `${progressPct}%` }} />
            </div>
          )
        )}
      </div>

      <div className="px-0.5">
        <p className="truncate text-sm font-medium text-neutral-200">{video.name}</p>
        <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-neutral-500">
          <span>{status}</span>
          {progressPct > 0 && <span>· {Math.round(progressPct)}%</span>}
        </div>
      </div>
    </button>
  );
}
