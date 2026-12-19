import { forwardRef, useEffect, useRef, useState } from 'react';
import {
  fetchRemoteInfo,
  pickRemoteFolderNative,
  type RemoteServerInfo,
} from '../../services/remoteLibrary';
import { Logo } from '../Logo/Logo';
import { SearchBar } from '../SearchBar/SearchBar';
import { SeekPopup, SpeedPopup } from '../SpeedPopup/SpeedPopup';
import type { LibraryVideo } from '../../types/video';
import { formatTime } from '../../utils/format';

export type AppPage = 'library' | 'shortcuts';

interface HeaderProps {
  mode?: 'local' | 'remote';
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
    mode = 'local',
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
  const [wifiMenuOpen, setWifiMenuOpen] = useState(false);
  const [remoteInfo, setRemoteInfo] = useState<RemoteServerInfo | null>(null);
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  const [pickingShareFolder, setPickingShareFolder] = useState(false);
  const [wifiError, setWifiError] = useState<string | null>(null);
  const seekContainerRef = useRef<HTMLDivElement>(null);
  const speedContainerRef = useRef<HTMLDivElement>(null);
  const wifiContainerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!seekMenuOpen && !speedMenuOpen && !wifiMenuOpen) return;

    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (seekMenuOpen && seekContainerRef.current && !seekContainerRef.current.contains(target)) {
        setSeekMenuOpen(false);
      }
      if (speedMenuOpen && speedContainerRef.current && !speedContainerRef.current.contains(target)) {
        setSpeedMenuOpen(false);
      }
      if (wifiMenuOpen && wifiContainerRef.current && !wifiContainerRef.current.contains(target)) {
        setWifiMenuOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSeekMenuOpen(false);
        setSpeedMenuOpen(false);
        setWifiMenuOpen(false);
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [seekMenuOpen, speedMenuOpen, wifiMenuOpen]);

  useEffect(() => {
    if (!wifiMenuOpen) return;
    setWifiError(null);
    void fetchRemoteInfo()
      .then((info) => {
        setRemoteInfo(info);
      })
      .catch((err) => {
        setRemoteInfo(null);
        setWifiError(err instanceof Error ? err.message : 'Unable to load Wi-Fi sharing info');
      });
  }, [wifiMenuOpen]);

  const handleCopyUrl = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopiedUrl(url);
      window.setTimeout(() => setCopiedUrl((prev) => (prev === url ? null : prev)), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const handlePickSharedFolder = async () => {
    setPickingShareFolder(true);
    setWifiError(null);
    try {
      const next = await pickRemoteFolderNative();
      if (!next.cancelled) {
        setRemoteInfo(next);
      }
    } catch (err) {
      setWifiError(err instanceof Error ? err.message : 'Failed to pick shared folder');
    } finally {
      setPickingShareFolder(false);
    }
  };
  return (
    <header className="sticky top-0 z-20 border-b border-base-800 bg-base-950/95 backdrop-blur">
      <div className="mx-auto flex max-w-7xl flex-col gap-2 px-2.5 py-1.5 sm:px-4 sm:py-2">
        <div className="flex flex-nowrap items-center justify-between gap-1.5 sm:gap-2">
          <div className="flex shrink-0 items-center gap-1.5 sm:min-w-0 sm:gap-2">
            <button
              type="button"
              onClick={() => onNavigatePage('library')}
              className="flex shrink-0 items-center gap-2 rounded-md px-0.5 py-0.5 transition hover:opacity-85 sm:px-1"
              title="Go to video library"
            >
              <Logo className="h-6 w-6 shrink-0 text-neutral-100" />
              <h1 className="hidden shrink-0 text-sm font-semibold tracking-tight text-neutral-100 sm:inline">
                QuikPlay
              </h1>
            </button>
            <button
              type="button"
              onClick={onChooseFolder}
              aria-label={
                mode === 'remote'
                  ? 'Refresh shared library from MacBook'
                  : folderName
                    ? `Change folder (${folderName})`
                    : 'Choose Folder'
              }
              title={
                mode === 'remote'
                  ? 'Refresh shared library from MacBook'
                  : folderName
                    ? `Change folder (${folderName})`
                    : 'Choose Folder'
              }
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-base-700 bg-base-800 text-xs text-neutral-300 transition hover:border-neutral-100/60 hover:bg-base-700 hover:text-white sm:h-auto sm:w-auto sm:max-w-[220px] sm:justify-start sm:gap-1.5 sm:px-2.5 sm:py-1"
            >
              <span aria-hidden="true" className="shrink-0">
                {mode === 'remote' ? '↻' : '📁'}
              </span>
              <span className="hidden truncate sm:inline">
                {folderName ?? (mode === 'remote' ? 'Refresh Library' : 'Choose Folder')}
              </span>
            </button>
          </div>

          <div className="flex min-w-0 flex-1 items-center justify-end gap-1.5 sm:flex-initial sm:gap-2">
            <SearchBar ref={searchRef} value={search} onChange={onSearchChange} />

            <div ref={seekContainerRef} className="relative shrink-0">
              <button
                type="button"
                onClick={() => {
                  setSpeedMenuOpen(false);
                  setWifiMenuOpen(false);
                  setSeekMenuOpen((prev) => !prev);
                }}
                aria-haspopup="dialog"
                aria-expanded={seekMenuOpen}
                aria-label={`Seek step ${seekSeconds} seconds`}
                title="Seek step in seconds (applies to all videos and folders)"
                className={`flex items-center gap-1 rounded-full border px-2 py-1.5 text-xs transition sm:gap-1.5 sm:px-3 ${
                  seekMenuOpen
                    ? 'border-neutral-100 bg-white/15 text-white'
                    : 'border-base-700 bg-base-800 text-neutral-300 hover:border-base-600 hover:text-white'
                }`}
              >
                <span className="hidden text-neutral-400 sm:inline">Seek</span>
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

            <div ref={speedContainerRef} className="relative shrink-0">
              <button
                type="button"
                onClick={() => {
                  setSeekMenuOpen(false);
                  setWifiMenuOpen(false);
                  setSpeedMenuOpen((prev) => !prev);
                }}
                aria-haspopup="dialog"
                aria-expanded={speedMenuOpen}
                aria-label={`Playback speed ${playbackRate.toFixed(2)}x`}
                title="Playback speed (applies to all videos)"
                className={`flex items-center gap-1 rounded-full border px-2 py-1.5 text-xs transition sm:gap-1.5 sm:px-3 ${
                  speedMenuOpen
                    ? 'border-neutral-100 bg-white/15 text-white'
                    : 'border-base-700 bg-base-800 text-neutral-300 hover:border-base-600 hover:text-white'
                }`}
              >
                <span className="hidden text-neutral-400 sm:inline">Speed</span>
                <span className="font-medium tabular-nums text-neutral-100 sm:hidden">
                  {Number(playbackRate.toFixed(2))}x
                </span>
                <span className="hidden font-medium tabular-nums text-neutral-100 sm:inline">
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

            {mode === 'local' && (
              <div ref={wifiContainerRef} className="relative hidden shrink-0 sm:block">
                <button
                  type="button"
                  onClick={() => {
                    setSeekMenuOpen(false);
                    setSpeedMenuOpen(false);
                    setWifiMenuOpen((prev) => !prev);
                  }}
                  aria-haspopup="dialog"
                  aria-expanded={wifiMenuOpen}
                  title="Open QuikPlay on iPhone / other devices on the same Wi-Fi"
                  className={`flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs transition ${
                    wifiMenuOpen
                      ? 'border-neutral-100 bg-white/15 text-white'
                      : 'border-base-700 bg-base-800 text-neutral-300 hover:border-base-600 hover:text-white'
                  }`}
                >
                  <span aria-hidden="true">📶</span>
                  <span>Wi-Fi</span>
                </button>

                {wifiMenuOpen && (
                  <div
                    role="dialog"
                    aria-label="Wi-Fi Sharing"
                    className="absolute right-0 top-full z-30 mt-2 w-80 rounded-card border border-base-700 bg-base-900 p-3.5 text-xs shadow-card"
                  >
                    <p className="font-medium text-neutral-100">Watch on iPhone (Same Wi-Fi)</p>
                    <p className="mt-1 text-[11px] text-neutral-400">
                      Open one of these URLs in Safari on your iPhone. Progress &amp; subtitles sync
                      automatically with this MacBook.
                    </p>

                    <div className="mt-2.5 flex flex-col gap-1.5">
                      {remoteInfo?.urls && remoteInfo.urls.length > 0 ? (
                        remoteInfo.urls.map((url) => (
                          <div
                            key={url}
                            className="flex items-center justify-between gap-2 rounded-lg border border-base-700 bg-base-950 px-2.5 py-1.5"
                          >
                            <span className="truncate font-mono text-[11px] text-neutral-200">
                              {url}
                            </span>
                            <button
                              type="button"
                              onClick={() => {
                                void handleCopyUrl(url);
                              }}
                              className="shrink-0 rounded bg-base-800 px-2 py-0.5 text-[10px] font-medium text-neutral-200 transition hover:bg-base-700"
                            >
                              {copiedUrl === url ? 'Copied' : 'Copy'}
                            </button>
                          </div>
                        ))
                      ) : wifiError ? (
                        <p className="text-[11px] text-amber-400">Unable to detect LAN URLs.</p>
                      ) : (
                        <p className="text-[11px] text-neutral-500">Detecting LAN addresses…</p>
                      )}
                    </div>

                    <div className="mt-3 border-t border-base-800 pt-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] text-neutral-400">Shared folder</span>
                        <button
                          type="button"
                          disabled={pickingShareFolder}
                          onClick={() => {
                            void handlePickSharedFolder();
                          }}
                          className="rounded-full border border-base-600 px-2.5 py-1 text-[11px] font-medium text-neutral-200 transition hover:bg-base-800 disabled:opacity-50"
                        >
                          {pickingShareFolder ? 'Picking…' : 'Set Folder'}
                        </button>
                      </div>
                      <p className="mt-1 truncate font-mono text-[11px] text-neutral-300">
                        {remoteInfo?.mediaRoot ?? 'Auto-detects when you open a folder'}
                      </p>
                      {wifiError && <p className="mt-1 text-[11px] text-red-400">{wifiError}</p>}
                    </div>
                  </div>
                )}
              </div>
            )}

            <button
              type="button"
              onClick={() => {
                setSeekMenuOpen(false);
                setSpeedMenuOpen(false);
                setWifiMenuOpen(false);
                onNavigatePage(currentPage === 'shortcuts' ? 'library' : 'shortcuts');
              }}
              aria-current={currentPage === 'shortcuts' ? 'page' : undefined}
              title="Manage keyboard shortcuts"
              className={`hidden items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs transition sm:flex ${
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
            className="hidden items-center justify-between gap-3 rounded-card border border-base-700 bg-base-900 px-3 py-1.5 text-left transition hover:border-neutral-100/60 sm:flex"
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
