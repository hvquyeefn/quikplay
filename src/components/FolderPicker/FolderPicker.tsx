interface FolderPickerProps {
  supported: boolean;
  status: 'none' | 'needs-permission';
  onChoose: () => void;
  onReAuthorize: () => void;
}

export function FolderPicker({ supported, status, onChoose, onReAuthorize }: FolderPickerProps) {
  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center gap-4 rounded-card border border-base-700 bg-base-900 px-8 py-16 text-center animate-fadeIn">
      <div className="flex h-16 w-16 items-center justify-center rounded-full bg-base-800 text-3xl">
        📁
      </div>

      <h2 className="text-xl font-semibold text-neutral-100">Local Video Player</h2>

      {!supported && (
        <p className="max-w-sm text-sm text-red-400">
          Your browser doesn't support the File System Access API. Please use a recent version of
          Chrome or Edge on desktop.
        </p>
      )}

      {supported && status === 'none' && (
        <>
          <p className="max-w-sm text-sm text-neutral-400">No video folder selected.</p>
          <button
            onClick={onChoose}
            className="mt-2 rounded-full bg-accent px-6 py-2.5 text-sm font-medium text-white transition hover:bg-accent-hover"
          >
            Choose Video Folder
          </button>
        </>
      )}

      {supported && status === 'needs-permission' && (
        <>
          <p className="max-w-sm text-sm text-neutral-400">
            Reopen your saved folder? Your browser needs permission to be granted again.
          </p>
          <div className="mt-2 flex gap-3">
            <button
              onClick={onReAuthorize}
              className="rounded-full bg-accent px-6 py-2.5 text-sm font-medium text-white transition hover:bg-accent-hover"
            >
              Allow Access
            </button>
            <button
              onClick={onChoose}
              className="rounded-full border border-base-600 px-6 py-2.5 text-sm font-medium text-neutral-300 transition hover:bg-base-800"
            >
              Choose Folder Again
            </button>
          </div>
        </>
      )}
    </div>
  );
}

export function ScanningState({ count }: { count: number }) {
  return (
    <div className="flex min-h-[40vh] flex-col items-center justify-center gap-3 text-center">
      <div className="h-1 w-56 overflow-hidden rounded-full bg-base-800">
        <div className="h-full w-1/3 animate-pulse rounded-full bg-accent" />
      </div>
      <p className="text-sm text-neutral-400">Scanning videos…</p>
      <p className="text-xs text-neutral-500">{count} videos found</p>
    </div>
  );
}

export function EmptyLibraryState() {
  return (
    <div className="flex min-h-[30vh] flex-col items-center justify-center gap-2 text-center">
      <p className="text-sm text-neutral-400">No videos found in this folder.</p>
    </div>
  );
}
