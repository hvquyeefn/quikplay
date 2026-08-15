import type { LibraryVideo } from '../../types/video';
import { formatTime } from '../../utils/format';

interface VideoCardProps {
  video: LibraryVideo;
  isActive: boolean;
  onSelect: (video: LibraryVideo) => void;
}

export function VideoCard({ video, isActive, onSelect }: VideoCardProps) {
  const progressPct = video.progress?.progress ?? 0;
  const status = video.progress?.completed
    ? 'Completed'
    : progressPct > 0
      ? 'Watching'
      : 'Not Started';

  return (
    <button
      onClick={() => onSelect(video)}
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

        <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/0 transition group-hover:bg-black/30">
          <span className="text-3xl text-white opacity-0 drop-shadow transition group-hover:opacity-100">
            ▶
          </span>
        </div>

        {video.duration != null && (
          <span className="absolute bottom-1.5 right-1.5 rounded bg-black/70 px-1.5 py-0.5 text-[11px] font-medium text-neutral-100">
            {formatTime(video.duration)}
          </span>
        )}

        {isActive && (
          <span className="absolute left-1.5 top-1.5 rounded bg-accent px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-white">
            Playing
          </span>
        )}

        {progressPct > 0 && (
          <div className="absolute inset-x-0 bottom-0 h-1 bg-black/40">
            <div className="h-full bg-accent" style={{ width: `${progressPct}%` }} />
          </div>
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
