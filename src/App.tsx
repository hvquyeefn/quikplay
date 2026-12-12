import { useCallback, useEffect, useRef, useState } from 'react';
import { Header } from './components/Header/Header';
import { normalizePlaybackRate, normalizeSeekSeconds } from './components/SpeedPopup/SpeedPopup';
import { EmptyLibraryState, FolderPicker, ScanningState } from './components/FolderPicker/FolderPicker';
import { FolderBreadcrumbs, FolderGrid } from './components/FolderBrowser/FolderBrowser';
import { DeleteVideoModal } from './components/DeleteVideoModal/DeleteVideoModal';
import { VideoGrid } from './components/VideoGrid/VideoGrid';
import { VideoPlayer } from './components/VideoPlayer/VideoPlayer';
import { useFolder } from './hooks/useFolder';
import { useVideoLibrary } from './hooks/useVideoLibrary';
import { useVideoPlayer } from './hooks/useVideoPlayer';
import { useVideoProgress } from './hooks/useVideoProgress';
import type { LibraryVideo, PlayerSizeSetting } from './types/video';

const PLAYER_SIZE_KEY = 'lvp:player-size';
const SEEK_SECONDS_KEY = 'lvp:seek-seconds';
const PLAYBACK_RATE_KEY = 'lvp:playback-rate';
const DEFAULT_SEEK_SECONDS = 10;
const DEFAULT_PLAYBACK_RATE = 1;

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
      setActiveVideo(video);
    },
    [activeVideo, player.videoRef, progress],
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

  // Global keyboard shortcuts - disabled while typing in the search box.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      const target = e.target as HTMLElement | null;
      const isTyping =
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
      if (isTyping) return;
      if (!activeVideo) return;

      switch (e.key) {
        case ' ':
          e.preventDefault();
          player.togglePlay();
          break;
        case 'ArrowLeft':
        case 'q':
        case 'Q':
        case 'a':
        case 'A':
          e.preventDefault();
          player.seekBy(-seekSeconds);
          break;
        case 'ArrowRight':
        case 'w':
        case 'W':
        case 'z':
        case 'Z':
          e.preventDefault();
          player.seekBy(seekSeconds);
          break;
        case 'f':
        case 'F':
          player.toggleFullscreen();
          break;
      }
    }

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeVideo, player, seekSeconds]);

  const showFolderPicker =
    folder.status === 'none' || folder.status === 'needs-permission' || !folder.supported;

  return (
    <div className="min-h-screen bg-base-950">
      <Header
        ref={searchInputRef}
        folderName={folder.folderName}
        onChooseFolder={folder.chooseFolder}
        search={library.search}
        onSearchChange={library.setSearch}
        seekSeconds={seekSeconds}
        onSeekSecondsChange={setSeekSeconds}
        playbackRate={globalPlaybackRate}
        onPlaybackRateChange={handleGlobalPlaybackRateChange}
        continueWatching={activeVideo ? undefined : library.continueWatching}
        onContinueWatching={handleSelectVideo}
      />

      <main
        className="mx-auto max-w-7xl px-4 pt-6"
        style={{
          paddingBottom: `${
            player.isPipActive && player.pipHeight > 0 ? Math.max(320, player.pipHeight + 48) : 320
          }px`,
        }}
      >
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
