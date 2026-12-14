import type { VideoCaptionSummary } from '../../types/captions';
import type { LibraryVideo } from '../../types/video';
import { VideoCard } from '../VideoCard/VideoCard';

interface VideoGridProps {
  videos: LibraryVideo[];
  activeVideoId: string | null;
  captionSummaries: Record<string, VideoCaptionSummary>;
  preloadingVideoId: string | null;
  preloadingPct: number;
  onSelect: (video: LibraryVideo) => void;
  onResetProgress: (videoId: string) => void;
  onToggleWatchedFull: (video: LibraryVideo) => void;
  onRequestDelete: (video: LibraryVideo) => void;
  onPreloadCaptions: (video: LibraryVideo) => void;
}

export function VideoGrid({
  videos,
  activeVideoId,
  captionSummaries,
  preloadingVideoId,
  preloadingPct,
  onSelect,
  onResetProgress,
  onToggleWatchedFull,
  onRequestDelete,
  onPreloadCaptions,
}: VideoGridProps) {
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
      {videos.map((video) => (
        <VideoCard
          key={video.relativePath}
          video={video}
          isActive={video.id === activeVideoId}
          captionSummary={captionSummaries[video.id]}
          isPreloadingCaptions={preloadingVideoId === video.id}
          preloadingPct={preloadingVideoId === video.id ? preloadingPct : 0}
          onSelect={onSelect}
          onResetProgress={onResetProgress}
          onToggleWatchedFull={onToggleWatchedFull}
          onRequestDelete={onRequestDelete}
          onPreloadCaptions={onPreloadCaptions}
        />
      ))}
    </div>
  );
}
