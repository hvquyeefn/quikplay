import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CaptionGenerationConfig, VideoCaptionSummary } from '../../types/captions';
import type { LibraryVideo } from '../../types/video';
import { VideoCard, type VideoQueueEntry } from '../VideoCard/VideoCard';

interface VideoGridProps {
  videos: LibraryVideo[];
  activeVideoId: string | null;
  captionSummaries: Record<string, VideoCaptionSummary>;
  queuePositionMap: Record<string, VideoQueueEntry>;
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

const AUTO_PREVIEW_SETTLE_MS = 400;

export function VideoGrid({
  videos,
  activeVideoId,
  captionSummaries,
  queuePositionMap,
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
}: VideoGridProps) {
  const gridRef = useRef<HTMLDivElement>(null);
  const [autoPreviewPath, setAutoPreviewPath] = useState<string | null>(null);
  const manualOverrideRef = useRef(false);

  const isTouchMobile = useMemo(() => {
    if (typeof window === 'undefined') return false;
    return (
      /iPhone|iPod|Android/i.test(navigator.userAgent) ||
      window.matchMedia('(pointer: coarse)').matches
    );
  }, []);

  const pickCenteredCard = useCallback(() => {
    const grid = gridRef.current;
    if (!grid || !isTouchMobile || document.visibilityState !== 'visible') {
      setAutoPreviewPath(null);
      return;
    }

    const header = document.querySelector('header');
    const topBound = header ? Math.max(0, header.getBoundingClientRect().bottom) : 0;
    const bottomBound = window.innerHeight;
    const targetY = topBound + (bottomBound - topBound) * 0.45;

    const cards = grid.querySelectorAll<HTMLElement>('[data-video-path]');
    let bestPath: string | null = null;
    let bestDistance = Infinity;

    for (const card of cards) {
      const path = card.dataset.videoPath;
      const vidId = card.dataset.videoId;
      if (!path || vidId === activeVideoId) continue;

      const rect = card.getBoundingClientRect();
      if (rect.height <= 0) continue;

      const visibleTop = Math.max(rect.top, topBound);
      const visibleBottom = Math.min(rect.bottom, bottomBound);
      const visibleHeight = Math.max(0, visibleBottom - visibleTop);
      if (visibleHeight / rect.height < 0.6) continue;

      const cardCenterY = (rect.top + rect.bottom) / 2;
      const distance = Math.abs(cardCenterY - targetY);
      if (distance < bestDistance - 8) {
        bestDistance = distance;
        bestPath = path;
      }
    }

    setAutoPreviewPath(bestPath);
  }, [isTouchMobile, activeVideoId]);

  useEffect(() => {
    if (!isTouchMobile) return;

    manualOverrideRef.current = false;
    let timer: number | null = window.setTimeout(() => {
      timer = null;
      pickCenteredCard();
    }, AUTO_PREVIEW_SETTLE_MS);

    const schedulePick = () => {
      manualOverrideRef.current = false;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        if (!manualOverrideRef.current) {
          pickCenteredCard();
        }
      }, AUTO_PREVIEW_SETTLE_MS);
    };

    const handleVisibility = () => {
      if (document.visibilityState !== 'visible') {
        setAutoPreviewPath(null);
      } else {
        schedulePick();
      }
    };

    window.addEventListener('scroll', schedulePick, { passive: true });
    window.addEventListener('resize', schedulePick, { passive: true });
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      if (timer !== null) window.clearTimeout(timer);
      window.removeEventListener('scroll', schedulePick);
      window.removeEventListener('resize', schedulePick);
      document.removeEventListener('visibilitychange', handleVisibility);
      setAutoPreviewPath(null);
    };
  }, [isTouchMobile, videos, pickCenteredCard]);

  const handleManualPreviewStart = useCallback(() => {
    manualOverrideRef.current = true;
    setAutoPreviewPath(null);
  }, []);

  return (
    <div
      ref={gridRef}
      className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6"
    >
      {videos.map((video) => (
        <div
          key={video.relativePath}
          data-video-path={video.relativePath}
          data-video-id={video.id}
        >
          <VideoCard
            video={video}
            isActive={video.id === activeVideoId}
            isAutoPreviewing={isTouchMobile && autoPreviewPath === video.relativePath}
            onManualPreviewStart={handleManualPreviewStart}
            captionSummary={captionSummaries[video.id]}
            queueEntry={queuePositionMap[video.id]}
            defaultQuality={defaultQuality}
            onSelect={onSelect}
            onResetProgress={onResetProgress}
            onToggleWatchedFull={onToggleWatchedFull}
            onRequestDelete={onRequestDelete}
            onEnqueueCaptions={onEnqueueCaptions}
            onRemoveFromQueue={onRemoveFromQueue}
            onSelectCaptionTrack={onSelectCaptionTrack}
            onResetCaptions={onResetCaptions}
            onDeleteCaptions={onDeleteCaptions}
          />
        </div>
      ))}
    </div>
  );
}
