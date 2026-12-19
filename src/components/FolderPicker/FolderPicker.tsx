import { useState, type FormEvent } from 'react';
import { Logo } from '../Logo/Logo';

interface FolderPickerProps {
  supported: boolean;
  status: 'none' | 'needs-permission' | 'remote-unconfigured';
  remoteError?: string | null;
  onChoose: () => void;
  onReAuthorize: () => void;
  onConfigureRemote?: (mediaRoot: string) => Promise<void>;
  onRefreshRemote?: () => Promise<void>;
}

export function FolderPicker({
  supported,
  status,
  remoteError,
  onChoose,
  onReAuthorize,
  onConfigureRemote,
  onRefreshRemote,
}: FolderPickerProps) {
  const [pathInput, setPathInput] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const handleRemoteSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!onConfigureRemote || !pathInput.trim()) return;
    setSubmitting(true);
    setFormError(null);
    try {
      await onConfigureRemote(pathInput.trim());
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to set folder path');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center gap-4 rounded-card border border-base-700 bg-base-900 px-8 py-16 text-center animate-fadeIn">
      <div className="flex h-16 w-16 items-center justify-center rounded-full bg-base-800 text-neutral-100">
        <Logo className="h-10 w-10" />
      </div>

      <h2 className="text-xl font-semibold text-neutral-100">QuikPlay</h2>

      {!supported && status === 'remote-unconfigured' && (
        <div className="flex w-full max-w-md flex-col items-center gap-3">
          <p className="text-sm text-neutral-300">
            Connected to QuikPlay on your MacBook, but no shared video folder is configured yet.
          </p>
          <p className="text-xs text-neutral-500">
            Open your video folder in QuikPlay on the MacBook (or click Wi-Fi Share there), or
            enter the MacBook folder path below.
          </p>

          {(remoteError || formError) && (
            <p className="text-xs text-red-400">{formError ?? remoteError}</p>
          )}

          {onConfigureRemote && (
            <form onSubmit={handleRemoteSubmit} className="mt-1 flex w-full gap-2">
              <input
                type="text"
                value={pathInput}
                onChange={(e) => setPathInput(e.target.value)}
                placeholder="/Users/yourname/Movies"
                className="min-w-0 flex-1 rounded-full border border-base-700 bg-base-950 px-4 py-2 text-xs text-neutral-100 placeholder-neutral-600 focus:border-neutral-400 focus:outline-none"
              />
              <button
                type="submit"
                disabled={submitting || !pathInput.trim()}
                className="shrink-0 rounded-full bg-neutral-100 px-4 py-2 text-xs font-medium text-neutral-900 transition hover:bg-neutral-200 disabled:opacity-50"
              >
                {submitting ? 'Saving…' : 'Set Folder'}
              </button>
            </form>
          )}

          {onRefreshRemote && (
            <button
              type="button"
              onClick={() => {
                void onRefreshRemote();
              }}
              className="mt-1 rounded-full border border-base-600 px-5 py-2 text-xs font-medium text-neutral-300 transition hover:bg-base-800"
            >
              Retry Connection
            </button>
          )}
        </div>
      )}

      {!supported && status !== 'remote-unconfigured' && (
        <p className="max-w-sm text-sm text-neutral-400">Connecting to QuikPlay library…</p>
      )}

      {supported && status === 'none' && (
        <>
          <p className="max-w-sm text-sm text-neutral-400">No video folder selected.</p>
          <button
            onClick={onChoose}
            className="mt-2 rounded-full bg-neutral-100 px-6 py-2.5 text-sm font-medium text-neutral-900 transition hover:bg-neutral-200"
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
              className="rounded-full bg-neutral-100 px-6 py-2.5 text-sm font-medium text-neutral-900 transition hover:bg-neutral-200"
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
        <div className="h-full w-1/3 animate-pulse rounded-full bg-neutral-100" />
      </div>
      <p className="text-sm text-neutral-400">Scanning videos…</p>
      <p className="text-xs text-neutral-500">{count} videos found</p>
    </div>
  );
}

export function EmptyLibraryState({
  message = 'No videos found in this folder.',
}: {
  message?: string;
}) {
  return (
    <div className="flex min-h-[30vh] flex-col items-center justify-center gap-2 text-center">
      <p className="text-sm text-neutral-400">{message}</p>
    </div>
  );
}
