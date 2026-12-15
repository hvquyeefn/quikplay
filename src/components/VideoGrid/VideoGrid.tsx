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
  onResetCaptions: (video: LibraryVideo) => void;
  onDeleteCaptions: (videoId: string) => void;
}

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
  onResetCaptions,
  onDeleteCaptions,
}: VideoGridProps) {
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
      {videos.map((video) => (
        <VideoCard
          key={video.relativePath}
          video={video}
          isActive={video.id === activeVideoId}
          captionSummary={captionSummaries[video.id]}
          queueEntry={queuePositionMap[video.id]}
          defaultQuality={defaultQuality}
          onSelect={onSelect}
          onResetProgress={onResetProgress}
          onToggleWatchedFull={onToggleWatchedFull}
          onRequestDelete={onRequestDelete}
          onEnqueueCaptions={onEnqueueCaptions}
          onRemoveFromQueue={onRemoveFromQueue}
          onResetCaptions={onResetCaptions}
          onDeleteCaptions={onDeleteCaptions}
        />
      ))}
    </div>
  );
}
