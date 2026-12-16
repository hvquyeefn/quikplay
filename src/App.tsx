import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Header, type AppPage } from './components/Header/Header';
import { normalizePlaybackRate, normalizeSeekSeconds } from './components/SpeedPopup/SpeedPopup';
import { EmptyLibraryState, FolderPicker, ScanningState } from './components/FolderPicker/FolderPicker';
import { FolderBreadcrumbs, FolderGrid } from './components/FolderBrowser/FolderBrowser';
import { DeleteVideoModal } from './components/DeleteVideoModal/DeleteVideoModal';
import { ConfirmSubtitleActionModal } from './components/ConfirmSubtitleActionModal/ConfirmSubtitleActionModal';
import { CaptionQueuePanel } from './components/CaptionQueuePanel/CaptionQueuePanel';
import { ShortcutsPage } from './components/ShortcutsPage/ShortcutsPage';
import { VideoGrid } from './components/VideoGrid/VideoGrid';
import { VideoPlayer } from './components/VideoPlayer/VideoPlayer';
import { useFolder } from './hooks/useFolder';
import { useFolderCaptionPreloader } from './hooks/useFolderCaptionPreloader';
import { useVideoLibrary } from './hooks/useVideoLibrary';
import { useVideoPlayer } from './hooks/useVideoPlayer';
import { useVideoProgress } from './hooks/useVideoProgress';
import { saveSyncedPref, subscribeRemoteDbUpdate } from './services/sharedDbSync';
import {
  MAX_BEAM_SIZE,
  MAX_TRANSLATOR_ENGINE,
  MAX_WHISPER_MODEL,
  type CaptionBeamSize,
  type CaptionGenerationConfig,
  type CaptionSettings,
  type TranslatorEngine,
  type WhisperModelPreset,
} from './types/captions';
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
const CAPTION_SETTINGS_KEY = 'lvp:caption-settings';
const DEFAULT_SEEK_SECONDS = 10;
const DEFAULT_PLAYBACK_RATE = 1;
const SPEED_SHORTCUT_STEP = 0.25;

const DEFAULT_CAPTION_SETTINGS: CaptionSettings = {
  enabled: false,
  displayMode: 'vi',
  modelPreset: MAX_WHISPER_MODEL,
  fontSize: 'md',
  numBeams: MAX_BEAM_SIZE,
  translatorEngine: MAX_TRANSLATOR_ENGINE,
};

function normalizeWhisperPreset(val: unknown): WhisperModelPreset {
  return val === 'tiny.en' ||
    val === 'base.en' ||
    val === 'small.en' ||
    val === 'distil-small.en' ||
    val === 'large-v3-turbo'
    ? val
    : MAX_WHISPER_MODEL;
}

function normalizeBeamSize(val: unknown): CaptionBeamSize {
  return val === 1 || val === 2 || val === 4 ? val : MAX_BEAM_SIZE;
}

function normalizeTranslatorEngine(val: unknown): TranslatorEngine {
  return val === 'opus-mt' || val === 'nllb-600m' || val === 'qwen-0.5b' || val === 'qwen-1.5b'
    ? val
    : MAX_TRANSLATOR_ENGINE;
}

function loadCaptionSettings(): CaptionSettings {
  try {
    const raw = localStorage.getItem(CAPTION_SETTINGS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<CaptionSettings>;
      return {
        enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : DEFAULT_CAPTION_SETTINGS.enabled,
        displayMode:
          parsed.displayMode === 'vi' || parsed.displayMode === 'bilingual' || parsed.displayMode === 'en'
            ? parsed.displayMode
            : DEFAULT_CAPTION_SETTINGS.displayMode,
        modelPreset: normalizeWhisperPreset(parsed.modelPreset),
        fontSize:
          parsed.fontSize === 'sm' || parsed.fontSize === 'md' || parsed.fontSize === 'lg'
            ? parsed.fontSize
            : DEFAULT_CAPTION_SETTINGS.fontSize,
        numBeams: normalizeBeamSize(parsed.numBeams),
        translatorEngine: normalizeTranslatorEngine(parsed.translatorEngine),
      };
    }
  } catch {
    // ignore
  }
  return DEFAULT_CAPTION_SETTINGS;
}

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
  const [pendingSubtitleAction, setPendingSubtitleAction] = useState<{
    type: 'delete' | 'reset';
    video: LibraryVideo;
    trackId?: string;
    trackLabel: string;
    cuesCount?: number;
    quality?: CaptionGenerationConfig;
  } | null>(null);
  const [currentPage, setCurrentPage] = useState<AppPage>(getInitialPage);
  const [shortcuts, setShortcuts] = useState<ShortcutMap>(loadShortcuts);
  const [captionSettings, setCaptionSettings] = useState<CaptionSettings>(loadCaptionSettings);
  const [queuePanelOpen, setQueuePanelOpen] = useState(false);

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

  const prefsInitializedRef = useRef(false);
  const skipNextPrefSyncRef = useRef(false);

  useEffect(() => {
    return subscribeRemoteDbUpdate(() => {
      skipNextPrefSyncRef.current = true;
      setSizeSetting(loadPlayerSize());
      setSeekSeconds(loadSeekSeconds());
      setGlobalPlaybackRate(loadPlaybackRate());
      setShortcuts(loadShortcuts());
      setCaptionSettings(loadCaptionSettings());
    });
  }, []);

  useEffect(() => {
    if (!prefsInitializedRef.current || skipNextPrefSyncRef.current) return;
    saveSyncedPref(PLAYER_SIZE_KEY, JSON.stringify(sizeSetting));
  }, [sizeSetting]);

  useEffect(() => {
    if (!prefsInitializedRef.current || skipNextPrefSyncRef.current) return;
    saveSyncedPref(SEEK_SECONDS_KEY, String(seekSeconds));
  }, [seekSeconds]);

  useEffect(() => {
    if (!prefsInitializedRef.current || skipNextPrefSyncRef.current) return;
    saveSyncedPref(PLAYBACK_RATE_KEY, String(globalPlaybackRate));
  }, [globalPlaybackRate]);

  useEffect(() => {
    if (!prefsInitializedRef.current || skipNextPrefSyncRef.current) return;
    saveShortcuts(shortcuts);
  }, [shortcuts]);

  useEffect(() => {
    if (!prefsInitializedRef.current || skipNextPrefSyncRef.current) return;
    saveSyncedPref(CAPTION_SETTINGS_KEY, JSON.stringify(captionSettings));
  }, [captionSettings]);

  useEffect(() => {
    skipNextPrefSyncRef.current = false;
  }, [sizeSetting, seekSeconds, globalPlaybackRate, shortcuts, captionSettings]);

  useEffect(() => {
    prefsInitializedRef.current = true;
  }, []);

  const handleToggleCaptions = useCallback(() => {
    setCaptionSettings((prev) => ({ ...prev, enabled: !prev.enabled }));
  }, []);

  const handleUpdateCaptionSettings = useCallback((patch: Partial<CaptionSettings>) => {
    setCaptionSettings((prev) => ({
      ...prev,
      ...patch,
    }));
  }, []);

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

  const captionPreloader = useFolderCaptionPreloader({
    videos: library.videos,
    allVideos: library.allVideos,
    isScanning: library.isScanning,
    modelPreset: captionSettings.modelPreset,
    numBeams: captionSettings.numBeams,
    translatorEngine: captionSettings.translatorEngine,
    onDurationKnown: handleDurationKnown,
  });

  const handleDeleteCaptionsForVideo = useCallback(
    async (videoId: string, trackId?: string) => {
      const remainingCount = captionPreloader.summaries[videoId]?.tracks.length ?? 0;
      if ((!trackId || remainingCount <= 1) && activeVideo?.id === videoId && captionSettings.enabled) {
        setCaptionSettings((prev) => ({ ...prev, enabled: false }));
      }
      await captionPreloader.deleteCaptionsForVideo(videoId, trackId);
    },
    [activeVideo?.id, captionPreloader, captionSettings.enabled],
  );

  const handleResetCaptionsForVideo = useCallback(
    async (
      video: LibraryVideo,
      options?: { quality?: CaptionGenerationConfig; trackId?: string },
    ) => {
      await captionPreloader.resetCaptionsForVideo(video, {
        enqueue: true,
        ...options,
      });
    },
    [captionPreloader],
  );

  const handleRequestResetCaptions = useCallback(
    (
      video: LibraryVideo,
      options?: {
        quality?: CaptionGenerationConfig;
        trackId?: string;
        trackLabel?: string;
        cuesCount?: number;
      },
    ) => {
      setPendingSubtitleAction({
        type: 'reset',
        video,
        trackId: options?.trackId,
        trackLabel: options?.trackLabel ?? options?.quality?.modelPreset ?? captionSettings.modelPreset,
        cuesCount: options?.cuesCount,
        quality: options?.quality,
      });
    },
    [captionSettings.modelPreset],
  );

  const handleRequestDeleteCaptions = useCallback(
    (videoId: string, trackId?: string, trackLabel?: string, cuesCount?: number) => {
      const video = library.allVideos.find((v) => v.id === videoId);
      if (!video) return;
      const summaryTrack = trackId
        ? captionPreloader.summaries[videoId]?.tracks.find((t) => t.trackId === trackId)
        : undefined;
      setPendingSubtitleAction({
        type: 'delete',
        video,
        trackId,
        trackLabel: trackLabel ?? summaryTrack?.label ?? 'Subtitle',
        cuesCount: cuesCount ?? summaryTrack?.cuesCount,
      });
    },
    [library.allVideos, captionPreloader.summaries],
  );

  const handleConfirmSubtitleAction = useCallback(() => {
    if (!pendingSubtitleAction) return;
    const action = pendingSubtitleAction;
    setPendingSubtitleAction(null);
    if (action.type === 'reset') {
      void handleResetCaptionsForVideo(action.video, {
        trackId: action.trackId,
        quality: action.quality,
      });
    } else {
      void handleDeleteCaptionsForVideo(action.video.id, action.trackId);
    }
  }, [pendingSubtitleAction, handleResetCaptionsForVideo, handleDeleteCaptionsForVideo]);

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
      toggleCaptions: getPrimaryShortcutLabel(shortcuts.toggleCaptions),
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
        case 'toggleCaptions':
          handleToggleCaptions();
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
    handleToggleCaptions,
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
                  captionSettings={captionSettings}
                  isVideoInQueue={Boolean(
                    activeVideo && captionPreloader.queuePositionMap[activeVideo.id],
                  )}
                  shortcutHints={shortcutHints}
                  onSizeChange={setSizeSetting}
                  onDurationKnown={handleDurationKnown}
                  onToggleCaptions={handleToggleCaptions}
                  onUpdateCaptionSettings={handleUpdateCaptionSettings}
                  onQueueVideoSubtitles={(v, quality) => {
                    captionPreloader.enqueueVideo(v, { moveToFront: true, quality });
                    if (!captionSettings.enabled) {
                      setCaptionSettings((prev) => ({ ...prev, enabled: true }));
                    }
                  }}
                  onResetAndQueueVideoSubtitles={(v, options) => {
                    void handleResetCaptionsForVideo(v, options);
                  }}
                  onRemoveFromSubQueue={captionPreloader.removeFromQueue}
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
                      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                        <h2 className="text-sm font-medium text-neutral-400">
                          Videos ({library.videos.length})
                        </h2>

                        <div className="flex flex-wrap items-center gap-2">
                          {captionPreloader.preloadState.error && (
                            <span className="max-w-xs truncate text-xs text-red-400">
                              {captionPreloader.preloadState.error}
                            </span>
                          )}

                          <button
                            type="button"
                            onClick={() => setQueuePanelOpen((prev) => !prev)}
                            title="Manage subtitle generation queue & order"
                            className={`flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition ${
                              queuePanelOpen || captionPreloader.queue.length > 0
                                ? 'border-amber-500/35 bg-amber-500/10 text-amber-200 hover:bg-amber-500/20'
                                : 'border-base-700 bg-base-800 text-neutral-300 hover:border-neutral-400 hover:bg-base-700 hover:text-white'
                            }`}
                          >
                            <span>Sub Queue</span>
                            <span className="tabular-nums text-[11px] opacity-80">
                              ({captionPreloader.queue.length})
                            </span>
                          </button>

                          {captionPreloader.preloadState.isRunning ? (
                            <div className="flex items-center gap-2 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-3 py-1 text-xs text-emerald-200">
                              <span className="h-2.5 w-2.5 animate-spin rounded-full border-2 border-emerald-400/40 border-t-emerald-300" />
                              <span className="max-w-[260px] truncate tabular-nums">
                                {captionPreloader.modelProgress
                                  ? `Loading AI (${
                                      captionPreloader.modelProgress.stage === 'asr'
                                        ? (captionPreloader.queue.find((q) => q.status === 'processing')
                                            ?.modelPreset ?? captionSettings.modelPreset)
                                        : 'EN→VI'
                                    }) ${captionPreloader.modelProgress.progress}%`
                                  : captionPreloader.preloadState.currentVideoName
                                    ? `${captionPreloader.preloadState.completedVideos + 1}/${captionPreloader.preloadState.totalVideos} · ${captionPreloader.preloadState.currentVideoName} (${captionPreloader.preloadState.currentVideoPct}%)`
                                    : 'Preparing...'}
                              </span>
                              <button
                                type="button"
                                onClick={captionPreloader.stopPreload}
                                className="rounded-full bg-white/15 px-2 py-0.5 text-[11px] font-medium text-white transition hover:bg-white/25"
                              >
                                Pause
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              disabled={
                                captionPreloader.readyVideosCount >= library.videos.length
                              }
                              onClick={() => captionPreloader.preloadFolder()}
                              title="Add all uncached videos in this folder to the subtitle queue"
                              className={`flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition ${
                                captionPreloader.readyVideosCount >= library.videos.length
                                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300 cursor-default'
                                  : 'border-base-700 bg-base-800 text-neutral-200 hover:border-neutral-400 hover:bg-base-700 hover:text-white'
                              }`}
                            >
                              <span>
                                {captionPreloader.readyVideosCount >= library.videos.length
                                  ? 'All Việt Sub Ready ✓'
                                  : 'Preload Việt Sub'}
                              </span>
                              <span className="tabular-nums text-[11px] text-neutral-400">
                                {captionPreloader.readyVideosCount}/{library.videos.length}
                              </span>
                            </button>
                          )}
                        </div>
                      </div>
                      <VideoGrid
                        videos={library.videos}
                        activeVideoId={activeVideo?.id ?? null}
                        captionSummaries={captionPreloader.summaries}
                        queuePositionMap={captionPreloader.queuePositionMap}
                        defaultQuality={{
                          modelPreset: captionSettings.modelPreset,
                          numBeams: captionSettings.numBeams ?? 4,
                          translatorEngine: captionSettings.translatorEngine ?? 'qwen-1.5b',
                        }}
                        onSelect={handleSelectVideo}
                        onResetProgress={handleResetProgress}
                        onToggleWatchedFull={handleToggleWatchedFull}
                        onRequestDelete={handleRequestDelete}
                        onEnqueueCaptions={captionPreloader.enqueueVideo}
                        onRemoveFromQueue={captionPreloader.removeFromQueue}
                        onSelectCaptionTrack={(videoId, trackId) => {
                          void captionPreloader.selectCaptionTrackForVideo(videoId, trackId);
                        }}
                        onResetCaptions={handleRequestResetCaptions}
                        onDeleteCaptions={handleRequestDeleteCaptions}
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

      <ConfirmSubtitleActionModal
        action={
          pendingSubtitleAction
            ? {
                type: pendingSubtitleAction.type,
                videoName: pendingSubtitleAction.video.name,
                trackLabel: pendingSubtitleAction.trackLabel,
                cuesCount: pendingSubtitleAction.cuesCount,
              }
            : null
        }
        onConfirm={handleConfirmSubtitleAction}
        onCancel={() => setPendingSubtitleAction(null)}
      />

      <CaptionQueuePanel
        isOpen={queuePanelOpen}
        onOpenChange={setQueuePanelOpen}
        queue={captionPreloader.queue}
        summaries={captionPreloader.summaries}
        isRunning={captionPreloader.isQueueRunning}
        modelPreset={captionSettings.modelPreset}
        numBeams={captionSettings.numBeams}
        translatorEngine={captionSettings.translatorEngine}
        modelProgress={captionPreloader.modelProgress}
        error={captionPreloader.preloadState.error}
        isWasmFallback={captionPreloader.isWasmFallback}
        canAddFolder={captionPreloader.readyVideosCount < library.videos.length}
        onUpdateItemQuality={captionPreloader.updateQueueItemQuality}
        onStart={captionPreloader.startQueue}
        onPause={captionPreloader.pauseQueue}
        onAddFolder={captionPreloader.enqueueFolder}
        onMoveItem={captionPreloader.moveQueueItem}
        onReorder={captionPreloader.reorderQueue}
        onRemoveItem={captionPreloader.removeFromQueue}
        onRetryItem={captionPreloader.retryQueueItem}
        onClearFinished={captionPreloader.clearFinishedFromQueue}
        onClearAll={captionPreloader.clearQueue}
      />
    </div>
  );
}
