import { useEffect } from 'react';

export interface PendingSubtitleAction {
  type: 'delete' | 'reset';
  videoName: string;
  trackLabel: string;
  cuesCount?: number;
}

interface ConfirmSubtitleActionModalProps {
  action: PendingSubtitleAction | null;
  containedInFullscreen?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmSubtitleActionModal({
  action,
  containedInFullscreen = false,
  onConfirm,
  onCancel,
}: ConfirmSubtitleActionModalProps) {
  useEffect(() => {
    if (!action) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [action, onCancel]);

  if (!action) return null;

  const isDelete = action.type === 'delete';

  return (
    <div
      className={`${
        containedInFullscreen ? 'absolute' : 'fixed'
      } inset-0 z-50 flex items-center justify-center bg-black/75 px-4 backdrop-blur-sm animate-fadeIn`}
      onClick={onCancel}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-sub-action-title"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-sm rounded-card border border-base-700 bg-base-900 p-5 shadow-card"
      >
        <h3 id="confirm-sub-action-title" className="text-base font-semibold text-neutral-100">
          {isDelete ? 'Delete subtitle version?' : 'Reset & regenerate subtitle?'}
        </h3>

        <p className="mt-2 text-sm text-neutral-300">
          {isDelete
            ? 'Are you sure you want to delete this saved subtitle version?'
            : 'This will remove the saved subtitle version and queue it to generate again from scratch.'}
        </p>

        <div className="mt-3 rounded-md border border-base-800 bg-base-950/70 px-3 py-2 text-xs text-neutral-300">
          <p className="truncate font-medium text-neutral-100" title={action.videoName}>
            {action.videoName}
          </p>
          <p className="mt-1 flex items-center gap-2 text-[11px] text-neutral-400">
            <span className="rounded bg-white/10 px-1.5 py-0.5 font-medium text-neutral-200">
              {action.trackLabel}
            </span>
            {typeof action.cuesCount === 'number' && <span>{action.cuesCount} lines</span>}
          </p>
        </div>

        <p className="mt-3 text-xs text-neutral-500">
          {isDelete
            ? 'Other subtitle versions saved on this video will not be affected.'
            : 'Other subtitle versions saved on this video will be kept.'}
        </p>

        <div className="mt-5 flex justify-end gap-2.5">
          <button
            type="button"
            onClick={onCancel}
            className="rounded-full border border-base-600 px-4 py-1.5 text-xs font-medium text-neutral-300 transition hover:bg-base-800"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className={`rounded-full px-4 py-1.5 text-xs font-medium transition ${
              isDelete
                ? 'bg-red-600 text-white hover:bg-red-500'
                : 'bg-amber-500 text-neutral-950 hover:bg-amber-400'
            }`}
          >
            {isDelete ? 'Delete' : 'Reset'}
          </button>
        </div>
      </div>
    </div>
  );
}
