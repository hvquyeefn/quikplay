import type { LibraryVideo } from '../../types/video';
import { VideoCard } from '../VideoCard/VideoCard';

interface VideoGridProps {
  videos: LibraryVideo[];
  activeVideoId: string | null;
  onSelect: (video: LibraryVideo) => void;
  onResetProgress: (videoId: string) => void;
  onToggleWatchedFull: (video: LibraryVideo) => void;
  onRequestDelete: (video: LibraryVideo) => void;
}

export function VideoGrid({
  videos,
  activeVideoId,
  onSelect,
  onResetProgress,
  onToggleWatchedFull,
  onRequestDelete,
}: VideoGridProps) {
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
      {videos.map((video) => (
        <VideoCard
          key={video.relativePath}
          video={video}
          isActive={video.id === activeVideoId}
          onSelect={onSelect}
          onResetProgress={onResetProgress}
          onToggleWatchedFull={onToggleWatchedFull}
          onRequestDelete={onRequestDelete}
        />
      ))}
    </div>
  );
}
