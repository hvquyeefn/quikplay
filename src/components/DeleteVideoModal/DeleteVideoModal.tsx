import { useEffect } from 'react';
import type { LibraryVideo } from '../../types/video';
import { formatFileSize } from '../../utils/format';

interface DeleteVideoModalProps {
  video: LibraryVideo | null;
  isDeleting: boolean;
  error: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}

export function DeleteVideoModal({
  video,
  isDeleting,
  error,
  onConfirm,
  onCancel,
}: DeleteVideoModalProps) {
  useEffect(() => {
    if (!video) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isDeleting) {
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [video, isDeleting, onCancel]);

  if (!video) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 px-4 backdrop-blur-sm animate-fadeIn"
      onClick={() => {
        if (!isDeleting) onCancel();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="delete-video-title"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md rounded-card border border-base-700 bg-base-900 p-5 shadow-card"
      >
        <h3 id="delete-video-title" className="text-base font-semibold text-neutral-100">
          Delete video?
        </h3>
        <p className="mt-2 text-sm text-neutral-300">
          Are you sure you want to permanently delete{' '}
          <span className="font-medium text-white">&ldquo;{video.name}&rdquo;</span> from your
          folder on this device?
        </p>

        <div className="mt-3 rounded-md border border-base-800 bg-base-950/70 px-3 py-2 text-xs text-neutral-400">
          <p className="truncate" title={video.relativePath}>
            📁 {video.relativePath}
          </p>
          <p className="mt-0.5 text-neutral-500">Size: {formatFileSize(video.size)}</p>
        </div>

        <p className="mt-3 text-xs text-neutral-500">
          This removes the video file from disk and cannot be undone.
        </p>

        {error && (
          <p className="mt-3 rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
            {error}
          </p>
        )}

        <div className="mt-5 flex justify-end gap-2.5">
          <button
            type="button"
            disabled={isDeleting}
            onClick={onCancel}
            className="rounded-full border border-base-600 px-4 py-1.5 text-xs font-medium text-neutral-300 transition hover:bg-base-800 disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={isDeleting}
            onClick={onConfirm}
            className="rounded-full bg-red-600 px-4 py-1.5 text-xs font-medium text-white transition hover:bg-red-500 disabled:opacity-50"
          >
            {isDeleting ? 'Deleting…' : 'Delete'}
          </button>
        </div>
      </div>
    </div>
  );
}
