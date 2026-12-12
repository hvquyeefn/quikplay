import { forwardRef, useEffect, useRef, useState } from 'react';
import { Logo } from '../Logo/Logo';
import { SearchBar } from '../SearchBar/SearchBar';
import { SeekPopup, SpeedPopup } from '../SpeedPopup/SpeedPopup';
import type { LibraryVideo } from '../../types/video';
import { formatTime } from '../../utils/format';

export type AppPage = 'library' | 'shortcuts';

interface HeaderProps {
  folderName: string | null;
  onChooseFolder: () => void;
  search: string;
  onSearchChange: (value: string) => void;
  seekSeconds: number;
  onSeekSecondsChange: (seconds: number) => void;
  playbackRate: number;
  onPlaybackRateChange: (rate: number) => void;
  continueWatching: LibraryVideo | undefined;
  onContinueWatching: (video: LibraryVideo) => void;
  currentPage: AppPage;
  onNavigatePage: (page: AppPage) => void;
}

export const Header = forwardRef<HTMLInputElement, HeaderProps>(function Header(
  {
    folderName,
    onChooseFolder,
    search,
    onSearchChange,
    seekSeconds,
    onSeekSecondsChange,
    playbackRate,
    onPlaybackRateChange,
    continueWatching,
    onContinueWatching,
    currentPage,
    onNavigatePage,
  },
  searchRef,
) {
  const [seekMenuOpen, setSeekMenuOpen] = useState(false);
  const [speedMenuOpen, setSpeedMenuOpen] = useState(false);
  const seekContainerRef = useRef<HTMLDivElement>(null);
  const speedContainerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!seekMenuOpen && !speedMenuOpen) return;

    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (seekMenuOpen && seekContainerRef.current && !seekContainerRef.current.contains(target)) {
        setSeekMenuOpen(false);
      }
      if (speedMenuOpen && speedContainerRef.current && !speedContainerRef.current.contains(target)) {
        setSpeedMenuOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSeekMenuOpen(false);
        setSpeedMenuOpen(false);
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [seekMenuOpen, speedMenuOpen]);
  return (
    <header className="sticky top-0 z-20 border-b border-base-800 bg-base-950/95 backdrop-blur">
      <div className="mx-auto flex max-w-7xl flex-col gap-2 px-4 py-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              onClick={() => onNavigatePage('library')}
              className="flex shrink-0 items-center gap-2 rounded-md px-1 py-0.5 transition hover:opacity-85"
              title="Go to video library"
            >
              <Logo className="h-6 w-6 shrink-0 text-neutral-100" />
              <h1 className="shrink-0 text-sm font-semibold tracking-tight text-neutral-100">
                QuikPlay
              </h1>
            </button>
            <button
              type="button"
              onClick={onChooseFolder}
              title={folderName ? `Change folder (${folderName})` : 'Choose Folder'}
              className="flex max-w-[180px] items-center gap-1.5 rounded-full border border-base-700 bg-base-800 px-2.5 py-1 text-xs text-neutral-300 transition hover:border-neutral-100/60 hover:bg-base-700 hover:text-white sm:max-w-[220px]"
            >
              <span aria-hidden="true" className="shrink-0">
                📁
              </span>
              <span className="truncate">{folderName ?? 'Choose Folder'}</span>
            </button>
          </div>

          <div className="flex flex-1 flex-wrap items-center justify-end gap-2 sm:flex-initial">
            <SearchBar ref={searchRef} value={search} onChange={onSearchChange} />

            <div ref={seekContainerRef} className="relative">
              <button
                type="button"
                onClick={() => {
                  setSpeedMenuOpen(false);
                  setSeekMenuOpen((prev) => !prev);
                }}
                aria-haspopup="dialog"
                aria-expanded={seekMenuOpen}
                aria-label={`Seek step ${seekSeconds} seconds`}
                title="Seek step in seconds (applies to all videos and folders)"
                className={`flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs transition ${
                  seekMenuOpen
                    ? 'border-neutral-100 bg-white/15 text-white'
                    : 'border-base-700 bg-base-800 text-neutral-300 hover:border-base-600 hover:text-white'
                }`}
              >
                <span className="text-neutral-400">Seek</span>
                <span className="font-medium tabular-nums text-neutral-100">{seekSeconds}s</span>
              </button>

              {seekMenuOpen && (
                <SeekPopup
                  seekSeconds={seekSeconds}
                  onChange={onSeekSecondsChange}
                  placement="bottom"
                />
              )}
            </div>

            <div ref={speedContainerRef} className="relative">
              <button
                type="button"
                onClick={() => {
                  setSeekMenuOpen(false);
                  setSpeedMenuOpen((prev) => !prev);
                }}
                aria-haspopup="dialog"
                aria-expanded={speedMenuOpen}
                aria-label={`Playback speed ${playbackRate.toFixed(2)}x`}
                title="Playback speed (applies to all videos)"
                className={`flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs transition ${
                  speedMenuOpen
                    ? 'border-neutral-100 bg-white/15 text-white'
                    : 'border-base-700 bg-base-800 text-neutral-300 hover:border-base-600 hover:text-white'
                }`}
              >
                <span className="text-neutral-400">Speed</span>
                <span className="font-medium tabular-nums text-neutral-100">
                  {playbackRate.toFixed(2)}x
                </span>
              </button>

              {speedMenuOpen && (
                <SpeedPopup
                  playbackRate={playbackRate}
                  onChange={onPlaybackRateChange}
                  placement="bottom"
                />
              )}
            </div>

            <button
              type="button"
              onClick={() => {
                setSeekMenuOpen(false);
                setSpeedMenuOpen(false);
                onNavigatePage(currentPage === 'shortcuts' ? 'library' : 'shortcuts');
              }}
              aria-current={currentPage === 'shortcuts' ? 'page' : undefined}
              title="Manage keyboard shortcuts"
              className={`flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs transition ${
                currentPage === 'shortcuts'
                  ? 'border-neutral-100 bg-white/15 text-white'
                  : 'border-base-700 bg-base-800 text-neutral-300 hover:border-base-600 hover:text-white'
              }`}
            >
              <svg
                className="h-3.5 w-3.5 text-neutral-400"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.35"
                aria-hidden="true"
              >
                <rect x="1.5" y="3.5" width="13" height="9" rx="1.5" />
                <path
                  d="M4 6.5h1M7.5 6.5h1M11 6.5h1M5.5 9.5h5"
                  strokeLinecap="round"
                />
              </svg>
              <span>Shortcuts</span>
            </button>
          </div>
        </div>

        {continueWatching && (
          <button
            onClick={() => onContinueWatching(continueWatching)}
            className="flex items-center justify-between gap-3 rounded-card border border-base-700 bg-base-900 px-3 py-1.5 text-left transition hover:border-neutral-100/60"
          >
            <div className="flex min-w-0 items-center gap-2 text-xs">
              <span className="shrink-0 text-[10px] font-medium uppercase tracking-wide text-neutral-500">
                Continue:
              </span>
              <span className="truncate font-medium text-neutral-200">{continueWatching.name}</span>
              <span className="hidden shrink-0 text-[11px] text-neutral-500 sm:inline">
                · {Math.round(continueWatching.progress?.progress ?? 0)}% (
                {formatTime(continueWatching.progress?.currentTime ?? 0)} /{' '}
                {formatTime(continueWatching.progress?.duration ?? 0)})
              </span>
            </div>
            <span className="shrink-0 rounded-full bg-neutral-100 px-2.5 py-1 text-[11px] font-medium text-neutral-900">
              Continue
            </span>
          </button>
        )}
      </div>
    </header>
  );
});
