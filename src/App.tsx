import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Header, type AppPage } from './components/Header/Header';
import { normalizePlaybackRate, normalizeSeekSeconds } from './components/SpeedPopup/SpeedPopup';
import { EmptyLibraryState, FolderPicker, ScanningState } from './components/FolderPicker/FolderPicker';
import { FolderBreadcrumbs, FolderGrid } from './components/FolderBrowser/FolderBrowser';
import { DeleteVideoModal } from './components/DeleteVideoModal/DeleteVideoModal';
import { ShortcutsPage } from './components/ShortcutsPage/ShortcutsPage';
import { VideoGrid } from './components/VideoGrid/VideoGrid';
import { VideoPlayer } from './components/VideoPlayer/VideoPlayer';
import { useFolder } from './hooks/useFolder';
import { useVideoLibrary } from './hooks/useVideoLibrary';
import { useVideoPlayer } from './hooks/useVideoPlayer';
import { useVideoProgress } from './hooks/useVideoProgress';
import type { ShortcutActionId, ShortcutMap } from './types/shortcuts';
import type { LibraryVideo, PlayerSizeSetting } from './types/video';
import {
  createDefaultShortcuts,
  eventToShortcutCombo,
  findMatchingShortcutAction,
  getPrimaryShortcutLabel,
  getShortcutDefinition,
  loadShortcuts,
  saveShortcuts,
} from './utils/shortcuts';

const PLAYER_SIZE_KEY = 'lvp:player-size';
const SEEK_SECONDS_KEY = 'lvp:seek-seconds';
const PLAYBACK_RATE_KEY = 'lvp:playback-rate';
const DEFAULT_SEEK_SECONDS = 10;
const DEFAULT_PLAYBACK_RATE = 1;
const SPEED_SHORTCUT_STEP = 0.25;

function getInitialPage(): AppPage {
  if (typeof window !== 'undefined' && window.location.hash === '#/shortcuts') {
    return 'shortcuts';
  }
  return 'library';
}

function loadPlayerSize(): PlayerSizeSetting {
  try {
    const raw = localStorage.getItem(PLAYER_SIZE_KEY);
    if (raw) return JSON.parse(raw) as PlayerSizeSetting;
  } catch {
    // ignore
  }
  return { preset: 'medium' };
}

function loadSeekSeconds(): number {
  try {
    const raw = localStorage.getItem(SEEK_SECONDS_KEY);
    if (raw) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) {
        return normalizeSeekSeconds(parsed);
      }
    }
  } catch {
    // ignore
  }
  return DEFAULT_SEEK_SECONDS;
}

function loadPlaybackRate(): number {
  try {
    const raw = localStorage.getItem(PLAYBACK_RATE_KEY);
    if (raw) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) {
        return normalizePlaybackRate(parsed);
      }
    }
  } catch {
    // ignore
  }
  return DEFAULT_PLAYBACK_RATE;
}

export default function App() {
  const folder = useFolder();
  const [sizeSetting, setSizeSetting] = useState<PlayerSizeSetting>(loadPlayerSize);
  const [seekSeconds, setSeekSeconds] = useState<number>(loadSeekSeconds);
  const [globalPlaybackRate, setGlobalPlaybackRate] = useState<number>(loadPlaybackRate);
  const [videoPlaybackRateOverride, setVideoPlaybackRateOverride] = useState<number | null>(null);
  const [activeVideo, setActiveVideo] = useState<LibraryVideo | null>(null);
  const [pendingDeleteVideo, setPendingDeleteVideo] = useState<LibraryVideo | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [currentPage, setCurrentPage] = useState<AppPage>(getInitialPage);
  const [shortcuts, setShortcuts] = useState<ShortcutMap>(loadShortcuts);

  const effectivePlaybackRate = videoPlaybackRateOverride ?? globalPlaybackRate;

  const searchInputRef = useRef<HTMLInputElement>(null);

  const library = useVideoLibrary({
    directoryHandle: folder.directoryHandle,
  });

  const handleGlobalPlaybackRateChange = useCallback((rate: number) => {
    setGlobalPlaybackRate(rate);
    setVideoPlaybackRateOverride(null);
  }, []);

  const handlePlayerPlaybackRateChange = useCallback((rate: number) => {
    setVideoPlaybackRateOverride(rate);
  }, []);

  const player = useVideoPlayer({
    playbackRate: effectivePlaybackRate,
    onPlaybackRateChange: handlePlayerPlaybackRateChange,
  });

  const progress = useVideoProgress({
    videoId: activeVideo?.id ?? null,
    videoRef: player.videoRef,
    onSaved: library.upsertProgress,
  });

  // Keep the active video's live reference in sync as the library refreshes
  // (e.g. new progress/thumbnail data) without losing the current selection.
  useEffect(() => {
    if (!activeVideo) return;
    const updated = library.allVideos.find((v) => v.id === activeVideo.id);
    if (updated && updated !== activeVideo) {
      setActiveVideo((prev) => (prev && prev.id === updated.id ? { ...updated } : prev));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [library.allVideos]);

  useEffect(() => {
    try {
      localStorage.setItem(PLAYER_SIZE_KEY, JSON.stringify(sizeSetting));
    } catch {
      // ignore
    }
  }, [sizeSetting]);

  useEffect(() => {
    try {
      localStorage.setItem(SEEK_SECONDS_KEY, String(seekSeconds));
    } catch {
      // ignore
    }
  }, [seekSeconds]);

  useEffect(() => {
    try {
      localStorage.setItem(PLAYBACK_RATE_KEY, String(globalPlaybackRate));
    } catch {
      // ignore
    }
  }, [globalPlaybackRate]);

  useEffect(() => {
    saveShortcuts(shortcuts);
  }, [shortcuts]);

  useEffect(() => {
    const onHashChange = () => {
      setCurrentPage(window.location.hash === '#/shortcuts' ? 'shortcuts' : 'library');
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  const navigateToPage = useCallback(
    (page: AppPage) => {
      if (page === 'shortcuts') {
        player.pause();
        void player.exitPip();
        if (document.fullscreenElement) {
          void document.exitFullscreen().catch(() => {});
        }
        if (window.location.hash !== '#/shortcuts') {
          window.location.hash = '#/shortcuts';
        }
      } else if (window.location.hash === '#/shortcuts') {
        window.location.hash = '';
      }
      setCurrentPage(page);
    },
    [player],
  );

  const handleChooseFolder = useCallback(() => {
    if (currentPage !== 'library') {
      navigateToPage('library');
    }
    void folder.chooseFolder();
  }, [currentPage, folder, navigateToPage]);

  const handleUpdateShortcutBinding = useCallback(
    (actionId: ShortcutActionId, keys: string[], enabled: boolean) => {
      setShortcuts((prev) => ({
        ...prev,
        [actionId]: {
          id: actionId,
          keys: Array.from(new Set(keys)),
          enabled,
        },
      }));
    },
    [],
  );

  const handleReassignShortcutKey = useCallback(
    (
      targetActionId: ShortcutActionId,
      combo: string,
      fromActionId: ShortcutActionId,
      replaceIndex?: number,
    ) => {
      setShortcuts((prev) => {
        const sourceBinding = prev[fromActionId];
        const targetBinding = prev[targetActionId];
        const nextSourceKeys = sourceBinding.keys.filter((k) => k !== combo);
        const nextTargetKeys = [...targetBinding.keys];
        if (
          replaceIndex !== undefined &&
          replaceIndex >= 0 &&
          replaceIndex < nextTargetKeys.length
        ) {
          nextTargetKeys[replaceIndex] = combo;
        } else if (!nextTargetKeys.includes(combo)) {
          nextTargetKeys.push(combo);
        }

        return {
          ...prev,
          [fromActionId]: {
            ...sourceBinding,
            keys: nextSourceKeys,
          },
          [targetActionId]: {
            id: targetActionId,
            keys: Array.from(new Set(nextTargetKeys)),
            enabled: true,
          },
        };
      });
    },
    [],
  );

  const handleResetOneShortcut = useCallback((actionId: ShortcutActionId) => {
    const def = getShortcutDefinition(actionId);
    setShortcuts((prev) => ({
      ...prev,
      [actionId]: {
        id: actionId,
        keys: [...def.defaultKeys],
        enabled: true,
      },
    }));
  }, []);

  const handleResetAllShortcuts = useCallback(() => {
    setShortcuts(createDefaultShortcuts());
  }, []);

  // Reset per-video speed override whenever switching to another video, folder, or closing playback.
  useEffect(() => {
    setVideoPlaybackRateOverride(null);
  }, [activeVideo?.relativePath, activeVideo?.id, folder.directoryHandle]);

  const handleSelectVideo = useCallback(
    (video: LibraryVideo) => {
      // Persist progress for whatever was playing before switching.
      if (activeVideo && player.videoRef.current && player.videoRef.current.duration) {
        progress.persist(player.videoRef.current.currentTime, player.videoRef.current.duration);
      }
      if (currentPage !== 'library') {
        navigateToPage('library');
      }
      setActiveVideo(video);
    },
    [activeVideo, currentPage, navigateToPage, player.videoRef, progress],
  );

  const handleDurationKnown = useCallback(
    (videoId: string, duration: number) => {
      if (Number.isFinite(duration)) {
        library.updateVideoDuration(videoId, duration);
      }
    },
    [library],
  );

  const handleResetProgress = useCallback(
    async (videoId: string) => {
      const updated = await library.resetVideoProgress(videoId);
      if (activeVideo?.id === videoId) {
        progress.syncProgress(updated);
      }
    },
    [activeVideo?.id, library, progress],
  );

  const handleToggleWatchedFull = useCallback(
    async (video: LibraryVideo) => {
      const updated = await library.toggleWatchedFull(video);
      if (activeVideo?.id === video.id) {
        progress.syncProgress(updated);
      }
    },
    [activeVideo?.id, library, progress],
  );

  const handleRequestDelete = useCallback((video: LibraryVideo) => {
    setDeleteError(null);
    setPendingDeleteVideo(video);
  }, []);

  const handleCancelDelete = useCallback(() => {
    if (isDeleting) return;
    setDeleteError(null);
    setPendingDeleteVideo(null);
  }, [isDeleting]);

  const handleConfirmDelete = useCallback(async () => {
    if (!pendingDeleteVideo) return;
    setIsDeleting(true);
    setDeleteError(null);

    try {
      // Release PiP and the <video> element first if the file being deleted is loaded in the player.
      if (activeVideo && activeVideo.id === pendingDeleteVideo.id) {
        await player.exitPip();
        const videoEl = player.videoRef.current;
        if (videoEl) {
          videoEl.pause();
          videoEl.removeAttribute('src');
          videoEl.load();
        }
        setActiveVideo(null);
      }

      await library.deleteVideo(pendingDeleteVideo);
      setPendingDeleteVideo(null);
    } catch (err) {
      setDeleteError(
        err instanceof Error ? err.message : 'Could not delete this video file from disk.',
      );
    } finally {
      setIsDeleting(false);
    }
  }, [activeVideo, library, pendingDeleteVideo, player]);

  const shortcutHints = useMemo(
    () => ({
      togglePlay: getPrimaryShortcutLabel(shortcuts.togglePlay),
      togglePip: getPrimaryShortcutLabel(shortcuts.togglePip),
      toggleFullscreen: getPrimaryShortcutLabel(shortcuts.toggleFullscreen),
    }),
    [shortcuts],
  );

  // Global keyboard shortcuts - disabled while typing, editing shortcuts, or confirming deletion.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented) return;
      if (currentPage === 'shortcuts' || pendingDeleteVideo) return;

      const target = e.target as HTMLElement | null;
      const isTyping =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);
      if (isTyping) return;

      const combo = eventToShortcutCombo(e);
      if (!combo) return;

      const actionId = findMatchingShortcutAction(shortcuts, combo, Boolean(activeVideo));
      if (!actionId) return;

      e.preventDefault();
      switch (actionId) {
        case 'togglePlay':
          player.togglePlay();
          break;
        case 'seekBackward':
          player.seekBy(-seekSeconds);
          break;
        case 'seekForward':
          player.seekBy(seekSeconds);
          break;
        case 'restartVideo':
          player.seekTo(0);
          break;
        case 'toggleFullscreen':
          player.toggleFullscreen();
          break;
        case 'togglePip':
          void player.togglePip();
          break;
        case 'speedDown':
          handleGlobalPlaybackRateChange(
            normalizePlaybackRate(effectivePlaybackRate - SPEED_SHORTCUT_STEP),
          );
          break;
        case 'speedUp':
          handleGlobalPlaybackRateChange(
            normalizePlaybackRate(effectivePlaybackRate + SPEED_SHORTCUT_STEP),
          );
          break;
        case 'resetSpeed':
          handleGlobalPlaybackRateChange(DEFAULT_PLAYBACK_RATE);
          break;
        case 'focusSearch':
          searchInputRef.current?.focus();
          searchInputRef.current?.select();
          break;
      }
    }

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeVideo,
    currentPage,
    effectivePlaybackRate,
    handleGlobalPlaybackRateChange,
    pendingDeleteVideo,
    player,
    seekSeconds,
    shortcuts,
  ]);

  const showFolderPicker =
    folder.status === 'none' || folder.status === 'needs-permission' || !folder.supported;

  return (
    <div className="min-h-screen bg-base-950">
      <Header
        ref={searchInputRef}
        folderName={folder.folderName}
        onChooseFolder={handleChooseFolder}
        search={library.search}
        onSearchChange={(value) => {
          if (currentPage !== 'library') {
            navigateToPage('library');
          }
          library.setSearch(value);
        }}
        seekSeconds={seekSeconds}
        onSeekSecondsChange={setSeekSeconds}
        playbackRate={globalPlaybackRate}
        onPlaybackRateChange={handleGlobalPlaybackRateChange}
        continueWatching={activeVideo ? undefined : library.continueWatching}
        onContinueWatching={handleSelectVideo}
        currentPage={currentPage}
        onNavigatePage={navigateToPage}
      />

      <main
        className="mx-auto max-w-7xl px-4 pt-6"
        style={{
          paddingBottom: `${
            currentPage === 'library' && player.isPipActive && player.pipHeight > 0
              ? Math.max(320, player.pipHeight + 48)
              : 320
          }px`,
        }}
      >
        {currentPage === 'shortcuts' && (
          <ShortcutsPage
            shortcuts={shortcuts}
            seekSeconds={seekSeconds}
            onUpdateBinding={handleUpdateShortcutBinding}
            onReassignKey={handleReassignShortcutKey}
            onResetOne={handleResetOneShortcut}
            onResetAll={handleResetAllShortcuts}
            onBack={() => navigateToPage('library')}
          />
        )}

        <div className={currentPage === 'shortcuts' ? 'hidden' : ''}>
          {showFolderPicker ? (
            <FolderPicker
              supported={folder.supported}
              status={folder.status === 'needs-permission' ? 'needs-permission' : 'none'}
              onChoose={folder.chooseFolder}
              onReAuthorize={folder.reAuthorize}
            />
          ) : (
            <>
              <section className="mb-8">
                <VideoPlayer
                  video={activeVideo}
                  player={player}
                  savedProgress={progress.savedProgress}
                  loadedProgressVideoId={progress.loadedProgressVideoId}
                  sizeSetting={sizeSetting}
                  shortcutHints={shortcutHints}
                  onSizeChange={setSizeSetting}
                  onDurationKnown={handleDurationKnown}
                />
              </section>

            <section>
              {library.isScanning ? (
                <ScanningState count={library.scanCount} />
              ) : (
                <>
                  {(library.hasSubfolders || library.currentFolderPath !== '') && (
                    <FolderBreadcrumbs
                      breadcrumbs={library.breadcrumbs}
                      currentFolderPath={library.currentFolderPath}
                      siblingFolders={library.siblingFolders}
                      onNavigate={library.setCurrentFolderPath}
                    />
                  )}

                  {library.subfolders.length > 0 && (
                    <div className="mb-6">
                      <h2 className="mb-3 text-sm font-medium text-neutral-400">
                        {library.currentFolderPath ? 'Subfolders' : 'Folders'} (
                        {library.subfolders.length})
                      </h2>
                      <FolderGrid
                        folders={library.subfolders}
                        onOpenFolder={library.setCurrentFolderPath}
                      />
                    </div>
                  )}

                  {library.videos.length > 0 ? (
                    <div>
                      <h2 className="mb-3 text-sm font-medium text-neutral-400">
                        Videos ({library.videos.length})
                      </h2>
                      <VideoGrid
                        videos={library.videos}
                        activeVideoId={activeVideo?.id ?? null}
                        onSelect={handleSelectVideo}
                        onResetProgress={handleResetProgress}
                        onToggleWatchedFull={handleToggleWatchedFull}
                        onRequestDelete={handleRequestDelete}
                      />
                    </div>
                  ) : library.subfolders.length === 0 ? (
                    <EmptyLibraryState
                      message={
                        library.search.trim()
                          ? 'No matching folders or videos.'
                          : library.currentFolderPath
                            ? 'No videos in this folder.'
                            : 'No videos found in this folder.'
                      }
                    />
                  ) : (
                    <p className="text-xs text-neutral-500">
                      No videos directly in this folder — open a folder above to view its videos.
                    </p>
                  )}
                </>
              )}
            </section>
          </>
        )}
        </div>
      </main>

      <DeleteVideoModal
        video={pendingDeleteVideo}
        isDeleting={isDeleting}
        error={deleteError}
        onConfirm={handleConfirmDelete}
        onCancel={handleCancelDelete}
      />
    </div>
  );
}
