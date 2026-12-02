import { useCallback, useEffect, useRef, useState } from 'react';
import { Header } from './components/Header/Header';
import { EmptyLibraryState, FolderPicker, ScanningState } from './components/FolderPicker/FolderPicker';
import { VideoGrid } from './components/VideoGrid/VideoGrid';
import { VideoPlayer } from './components/VideoPlayer/VideoPlayer';
import { useFolder } from './hooks/useFolder';
import { useVideoLibrary } from './hooks/useVideoLibrary';
import { useVideoPlayer } from './hooks/useVideoPlayer';
import { useVideoProgress } from './hooks/useVideoProgress';
import type { LibraryVideo, PlayerSizeSetting } from './types/video';

const INCLUDE_SUBFOLDERS_KEY = 'lvp:include-subfolders';
const PLAYER_SIZE_KEY = 'lvp:player-size';

function loadIncludeSubfolders(): boolean {
  try {
    return localStorage.getItem(INCLUDE_SUBFOLDERS_KEY) === 'true';
  } catch {
    return false;
  }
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

export default function App() {
  const folder = useFolder();
  const [includeSubfolders, setIncludeSubfolders] = useState(loadIncludeSubfolders);
  const [sizeSetting, setSizeSetting] = useState<PlayerSizeSetting>(loadPlayerSize);
  const [activeVideo, setActiveVideo] = useState<LibraryVideo | null>(null);

  const searchInputRef = useRef<HTMLInputElement>(null);

  const library = useVideoLibrary({
    directoryHandle: folder.directoryHandle,
    includeSubfolders,
  });

  const player = useVideoPlayer();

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
      localStorage.setItem(INCLUDE_SUBFOLDERS_KEY, String(includeSubfolders));
    } catch {
      // ignore
    }
  }, [includeSubfolders]);

  useEffect(() => {
    try {
      localStorage.setItem(PLAYER_SIZE_KEY, JSON.stringify(sizeSetting));
    } catch {
      // ignore
    }
  }, [sizeSetting]);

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
          player.seekBy(-10);
          break;
        case 'ArrowRight':
        case 'w':
        case 'W':
        case 'z':
        case 'Z':
          e.preventDefault();
          player.seekBy(10);
          break;
        case 'ArrowUp':
          e.preventDefault();
          player.changeVolumeBy(0.1);
          break;
        case 'ArrowDown':
          e.preventDefault();
          player.changeVolumeBy(-0.1);
          break;
        case 'm':
        case 'M':
          player.toggleMute();
          break;
        case 'f':
        case 'F':
          player.toggleFullscreen();
          break;
      }
    }

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeVideo, player]);

  const showFolderPicker =
    folder.status === 'none' || folder.status === 'needs-permission' || !folder.supported;

  return (
    <div className="min-h-screen bg-base-950">
      <Header
        ref={searchInputRef}
        folderName={folder.folderName}
        onChooseFolder={folder.chooseFolder}
        includeSubfolders={includeSubfolders}
        onIncludeSubfoldersChange={setIncludeSubfolders}
        search={library.search}
        onSearchChange={library.setSearch}
        sort={library.sort}
        onSortChange={library.setSort}
        continueWatching={activeVideo ? undefined : library.continueWatching}
        onContinueWatching={handleSelectVideo}
      />

      <main className="mx-auto max-w-7xl px-4 py-6">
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
              <h2 className="mb-3 text-sm font-medium text-neutral-400">
                Video list {library.videos.length > 0 && `(${library.videos.length})`}
              </h2>

              {library.isScanning ? (
                <ScanningState count={library.scanCount} />
              ) : library.videos.length === 0 ? (
                <EmptyLibraryState />
              ) : (
                <VideoGrid
                  videos={library.videos}
                  activeVideoId={activeVideo?.id ?? null}
                  onSelect={handleSelectVideo}
                />
              )}
            </section>
          </>
        )}
      </main>
    </div>
  );
}
