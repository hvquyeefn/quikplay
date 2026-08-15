import { useState } from 'react';
import { PLAYBACK_RATES } from '../../hooks/useVideoPlayer';
import type { PlayerSizePreset } from '../../types/video';
import { formatTime } from '../../utils/format';

interface VideoControlsProps {
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  volume: number;
  muted: boolean;
  playbackRate: number;
  isFullscreen: boolean;
  isPipSupported: boolean;
  isPipActive: boolean;
  sizePreset: PlayerSizePreset;
  onTogglePlay: () => void;
  onSeek: (time: number) => void;
  onVolumeChange: (level: number) => void;
  onToggleMute: () => void;
  onPlaybackRateChange: (rate: number) => void;
  onToggleFullscreen: () => void;
  onTogglePip: () => void;
  onSizeChange: (preset: PlayerSizePreset) => void;
}

const SIZE_OPTIONS: { label: string; value: PlayerSizePreset }[] = [
  { label: 'Small', value: 'small' },
  { label: 'Medium', value: 'medium' },
  { label: 'Large', value: 'large' },
  { label: 'Full width', value: 'full' },
  { label: 'Custom', value: 'custom' },
];

export function VideoControls({
  isPlaying,
  currentTime,
  duration,
  volume,
  muted,
  playbackRate,
  isFullscreen,
  isPipSupported,
  isPipActive,
  sizePreset,
  onTogglePlay,
  onSeek,
  onVolumeChange,
  onToggleMute,
  onPlaybackRateChange,
  onToggleFullscreen,
  onTogglePip,
  onSizeChange,
}: VideoControlsProps) {
  const [showSpeedMenu, setShowSpeedMenu] = useState(false);
  const [showSizeMenu, setShowSizeMenu] = useState(false);

  return (
    <div className="w-full space-y-2 rounded-b-card bg-base-900 px-3 py-2.5">
      {/* Progress bar */}
      <div className="flex items-center gap-2">
        <span className="w-11 shrink-0 text-right text-[11px] tabular-nums text-neutral-400">
          {formatTime(currentTime)}
        </span>
        <input
          type="range"
          min={0}
          max={Math.max(duration, 0.1)}
          step={0.1}
          value={Math.min(currentTime, duration || 0)}
          onChange={(e) => onSeek(Number(e.target.value))}
          className="h-1.5 flex-1 cursor-pointer appearance-none rounded-full bg-base-700 accent-accent"
        />
        <span className="w-11 shrink-0 text-[11px] tabular-nums text-neutral-400">
          {formatTime(duration)}
        </span>
      </div>

      {/* Buttons row */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <button
            onClick={onTogglePlay}
            aria-label={isPlaying ? 'Pause' : 'Play'}
            className="flex h-8 w-8 items-center justify-center rounded-full bg-accent text-white transition hover:bg-accent-hover"
          >
            {isPlaying ? '❚❚' : '▶'}
          </button>

          <div className="flex items-center gap-1.5">
            <button
              onClick={onToggleMute}
              aria-label={muted ? 'Unmute' : 'Mute'}
              className="text-neutral-300 transition hover:text-white"
            >
              {muted || volume === 0 ? '🔇' : volume < 0.5 ? '🔉' : '🔊'}
            </button>
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={muted ? 0 : volume}
              onChange={(e) => onVolumeChange(Number(e.target.value))}
              className="h-1.5 w-20 cursor-pointer appearance-none rounded-full bg-base-700 accent-accent"
            />
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          {/* Playback speed */}
          <div className="relative">
            <button
              onClick={() => setShowSpeedMenu((s) => !s)}
              className="rounded-md px-2 py-1 text-xs font-medium text-neutral-300 transition hover:bg-base-800"
            >
              {playbackRate}x
            </button>
            {showSpeedMenu && (
              <div className="absolute bottom-full right-0 mb-1 flex w-20 flex-col overflow-hidden rounded-md border border-base-700 bg-base-800 shadow-card">
                {PLAYBACK_RATES.map((rate) => (
                  <button
                    key={rate}
                    onClick={() => {
                      onPlaybackRateChange(rate);
                      setShowSpeedMenu(false);
                    }}
                    className={`px-3 py-1.5 text-left text-xs hover:bg-base-700 ${
                      rate === playbackRate ? 'text-accent' : 'text-neutral-300'
                    }`}
                  >
                    {rate}x
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Size selector */}
          <div className="relative">
            <button
              onClick={() => setShowSizeMenu((s) => !s)}
              aria-label="Player size"
              className="rounded-md px-2 py-1 text-xs font-medium text-neutral-300 transition hover:bg-base-800"
            >
              ⤢
            </button>
            {showSizeMenu && (
              <div className="absolute bottom-full right-0 mb-1 flex w-32 flex-col overflow-hidden rounded-md border border-base-700 bg-base-800 shadow-card">
                {SIZE_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    onClick={() => {
                      onSizeChange(opt.value);
                      setShowSizeMenu(false);
                    }}
                    className={`px-3 py-1.5 text-left text-xs hover:bg-base-700 ${
                      opt.value === sizePreset ? 'text-accent' : 'text-neutral-300'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          {isPipSupported && (
            <button
              onClick={onTogglePip}
              aria-label="Picture in picture"
              className={`rounded-md px-2 py-1 text-xs transition hover:bg-base-800 ${
                isPipActive ? 'text-accent' : 'text-neutral-300'
              }`}
            >
              ▢
            </button>
          )}

          <button
            onClick={onToggleFullscreen}
            aria-label="Fullscreen"
            className={`rounded-md px-2 py-1 text-xs transition hover:bg-base-800 ${
              isFullscreen ? 'text-accent' : 'text-neutral-300'
            }`}
          >
            {isFullscreen ? '⤡' : '⤢'}
          </button>
        </div>
      </div>
    </div>
  );
}
