import { useCallback, useEffect, useRef, useState } from 'react';
import type { useVideoPlayer } from '../../hooks/useVideoPlayer';
import type { LibraryVideo, PlayerSizeSetting, VideoProgress } from '../../types/video';
import { formatTime } from '../../utils/format';
import { VideoControls } from './VideoControls';

const SIZE_PRESET_WIDTH: Record<string, number> = {
  small: 480,
  medium: 720,
  large: 960,
};

const MIN_CUSTOM_WIDTH = 320;
const MAX_CUSTOM_WIDTH = 1400;

interface VideoPlayerProps {
  video: LibraryVideo | null;
  player: ReturnType<typeof useVideoPlayer>;
  savedProgress: VideoProgress | null;
  loadedProgressVideoId: string | null;
  sizeSetting: PlayerSizeSetting;
  onSizeChange: (setting: PlayerSizeSetting) => void;
  onDurationKnown: (videoId: string, duration: number) => void;
}

export function VideoPlayer({
  video,
  player,
  savedProgress,
  loadedProgressVideoId,
  sizeSetting,
  onSizeChange,
  onDurationKnown,
}: VideoPlayerProps) {
  const {
    videoRef,
    containerRef,
    isPlaying,
    currentTime,
    duration,
    volume,
    muted,
    playbackRate,
    isFullscreen,
    isPipSupported,
    isPipActive,
    togglePlay,
    seekTo,
    setVolumeLevel,
    toggleMute,
    changePlaybackRate,
    toggleFullscreen,
    togglePip,
  } = player;

  const [resumeChoice, setResumeChoice] = useState<'pending' | 'resolved'>('resolved');
  const objectUrlRef = useRef<string | null>(null);
  const resumeDecisionVideoIdRef = useRef<string | null>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const [isResizing, setIsResizing] = useState(false);
  const [metadataVideoId, setMetadataVideoId] = useState<string | null>(null);

  // Load the selected file into the <video> element.
  useEffect(() => {
    let cancelled = false;

    async function loadVideo() {
      if (!video || !videoRef.current) return;

      const file = await video.handle.getFile();
      if (cancelled) return;

      if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current);
      const url = URL.createObjectURL(file);
      objectUrlRef.current = url;

      videoRef.current.src = url;
      videoRef.current.load();
      setMetadataVideoId(null);
      resumeDecisionVideoIdRef.current = null;
      setResumeChoice('resolved');
    }

    loadVideo();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [video?.id]);

  useEffect(() => {
    return () => {
      if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current);
    };
  }, []);

  const handleLoadedMetadata = useCallback(() => {
    if (video && videoRef.current) {
      setMetadataVideoId(video.id);
      onDurationKnown(video.id, videoRef.current.duration);
    }
  }, [video, onDurationKnown, videoRef]);

  // Wait for both the file metadata and the matching IndexedDB lookup. The
  // latter is asynchronous, so deciding during file load can otherwise miss
  // the saved position and incorrectly start at 0:00.
  useEffect(() => {
    if (
      !video ||
      metadataVideoId !== video.id ||
      loadedProgressVideoId !== video.id ||
      resumeDecisionVideoIdRef.current === video.id
    ) {
      return;
    }

    resumeDecisionVideoIdRef.current = video.id;
    setResumeChoice(
      savedProgress && savedProgress.videoId === video.id && savedProgress.progress > 1 && !savedProgress.completed
        ? 'pending'
        : 'resolved',
    );
  }, [video, metadataVideoId, loadedProgressVideoId, savedProgress]);

  const resumePlayback = useCallback(() => {
    if (videoRef.current && savedProgress) {
      const duration = videoRef.current.duration;
      videoRef.current.currentTime = Math.min(
        Math.max(savedProgress.currentTime, 0),
        Number.isFinite(duration) ? duration : savedProgress.currentTime,
      );
    }
    setResumeChoice('resolved');
    videoRef.current?.play().catch(() => {});
  }, [savedProgress, videoRef]);

  const startOver = useCallback(() => {
    if (videoRef.current) videoRef.current.currentTime = 0;
    setResumeChoice('resolved');
    videoRef.current?.play().catch(() => {});
  }, [videoRef]);

  // Custom-size drag resize handle.
  const startResize = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      setIsResizing(true);
      const startX = e.clientX;
      const startWidth = wrapperRef.current?.getBoundingClientRect().width ?? 640;

      const onMove = (moveEvent: MouseEvent) => {
        const delta = moveEvent.clientX - startX;
        const nextWidth = Math.min(
          MAX_CUSTOM_WIDTH,
          Math.max(MIN_CUSTOM_WIDTH, startWidth + delta * 2),
        );
        onSizeChange({ preset: 'custom', customWidth: Math.round(nextWidth) });
      };

      const onUp = () => {
        setIsResizing(false);
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };

      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    },
    [onSizeChange],
  );

  const widthStyle: React.CSSProperties =
    sizeSetting.preset === 'full'
      ? { width: '100%' }
      : sizeSetting.preset === 'custom'
        ? { width: sizeSetting.customWidth ?? 640 }
        : { width: SIZE_PRESET_WIDTH[sizeSetting.preset] ?? 720 };

  if (!video) {
    return (
      <div className="flex min-h-[280px] w-full items-center justify-center rounded-card border border-dashed border-base-700 bg-base-900 text-sm text-neutral-500">
        Select a video below to start watching
      </div>
    );
  }

  return (
    <div className="flex w-full flex-col items-center">
      <div
        ref={wrapperRef}
        className="relative mx-auto max-w-full"
        style={widthStyle}
      >
        <div
          ref={containerRef}
          className="relative w-full overflow-hidden rounded-t-card bg-black"
        >
          <div className="relative aspect-video w-full">
            <video
              ref={videoRef}
              onLoadedMetadata={handleLoadedMetadata}
              className="h-full w-full object-contain"
              playsInline
            />

            {resumeChoice === 'pending' && savedProgress && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/75 px-4 text-center animate-fadeIn">
                <p className="text-sm text-neutral-200">
                  Resume from {formatTime(savedProgress.currentTime)}?
                </p>
                <div className="flex gap-3">
                  <button
                    onClick={resumePlayback}
                    className="rounded-full bg-accent px-4 py-1.5 text-sm font-medium text-white hover:bg-accent-hover"
                  >
                    Resume
                  </button>
                  <button
                    onClick={startOver}
                    className="rounded-full border border-base-600 px-4 py-1.5 text-sm font-medium text-neutral-300 hover:bg-base-800"
                  >
                    Start Over
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>

        <VideoControls
          isPlaying={isPlaying}
          currentTime={currentTime}
          duration={duration}
          volume={volume}
          muted={muted}
          playbackRate={playbackRate}
          isFullscreen={isFullscreen}
          isPipSupported={isPipSupported}
          isPipActive={isPipActive}
          sizePreset={sizeSetting.preset}
          onTogglePlay={togglePlay}
          onSeek={seekTo}
          onVolumeChange={setVolumeLevel}
          onToggleMute={toggleMute}
          onPlaybackRateChange={changePlaybackRate}
          onToggleFullscreen={toggleFullscreen}
          onTogglePip={togglePip}
          onSizeChange={(preset) =>
            onSizeChange({ preset, customWidth: sizeSetting.customWidth })
          }
        />

        {/* Drag handle for custom width */}
        <div
          onMouseDown={startResize}
          className={`absolute -right-1.5 top-0 h-full w-3 cursor-ew-resize ${
            isResizing ? 'bg-accent/30' : ''
          }`}
          title="Drag to resize"
        />
      </div>

      <p className="mt-2 max-w-full truncate px-2 text-sm text-neutral-400">{video.name}</p>
    </div>
  );
}
