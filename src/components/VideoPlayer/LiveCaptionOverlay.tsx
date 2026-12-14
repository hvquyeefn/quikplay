import type {
  CaptionCue,
  CaptionDisplayMode,
  CaptionEngineStatus,
  CaptionFontSize,
  CaptionModelProgress,
  WhisperModelPreset,
} from '../../types/captions';

interface LiveCaptionOverlayProps {
  enabled: boolean;
  displayMode: CaptionDisplayMode;
  fontSize: CaptionFontSize;
  modelPreset: WhisperModelPreset;
  activeCue: CaptionCue | null;
  status: CaptionEngineStatus;
  modelProgress: CaptionModelProgress | null;
  isCurrentTimePending: boolean;
  error: string | null;
  isFullscreen: boolean;
  showFsControls: boolean;
  isPipActive: boolean;
  onRetry: () => void;
}

const VI_FONT_CLASSES: Record<CaptionFontSize, string> = {
  sm: 'text-sm sm:text-base leading-snug',
  md: 'text-base sm:text-lg leading-snug',
  lg: 'text-lg sm:text-xl leading-snug',
};

const EN_FONT_CLASSES: Record<CaptionFontSize, string> = {
  sm: 'text-xs leading-tight',
  md: 'text-xs sm:text-sm leading-tight',
  lg: 'text-sm sm:text-base leading-tight',
};

const SUBTITLE_OUTLINE_STYLE: React.CSSProperties = {
  paintOrder: 'stroke fill',
  WebkitTextStroke: '3px rgba(0, 0, 0, 0.95)',
  textShadow: '0 1px 3px rgba(0, 0, 0, 0.95), 0 0 6px rgba(0, 0, 0, 0.8)',
};

const SUBTITLE_OUTLINE_SMALL_STYLE: React.CSSProperties = {
  paintOrder: 'stroke fill',
  WebkitTextStroke: '2.5px rgba(0, 0, 0, 0.95)',
  textShadow: '0 1px 2px rgba(0, 0, 0, 0.95), 0 0 4px rgba(0, 0, 0, 0.8)',
};

export function LiveCaptionOverlay({
  enabled,
  displayMode,
  fontSize,
  modelPreset,
  activeCue,
  status,
  modelProgress,
  isCurrentTimePending,
  error,
  isFullscreen,
  showFsControls,
  isPipActive,
  onRetry,
}: LiveCaptionOverlayProps) {
  if (!enabled) return null;

  const positionClass = isPipActive
    ? 'bottom-2 left-2 right-2'
    : isFullscreen
      ? showFsControls
        ? 'bottom-20 left-6 right-6'
        : 'bottom-6 left-6 right-6'
      : 'bottom-3 left-3 right-3';

  const viClass = isPipActive ? 'text-[11px] leading-tight' : VI_FONT_CLASSES[fontSize];
  const enClass = isPipActive ? 'text-[10px] leading-tight' : EN_FONT_CLASSES[fontSize];

  return (
    <div
      aria-live="polite"
      className={`pointer-events-none absolute z-20 flex justify-center transition-all duration-200 ${positionClass}`}
    >
      {error ? (
        <div className="pointer-events-auto flex max-w-[90%] items-center gap-2.5 rounded-xl border border-red-500/30 bg-black/85 px-3.5 py-2 text-xs text-red-200 shadow-lg backdrop-blur-md">
          <span className="truncate">{error}</span>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onRetry();
            }}
            className="shrink-0 rounded-md bg-white/15 px-2 py-0.5 text-[11px] font-medium text-white transition hover:bg-white/25"
          >
            Retry
          </button>
        </div>
      ) : status === 'loading-models' ? (
        <div className="flex max-w-[90%] items-center gap-2 rounded-xl border border-white/10 bg-black/80 px-3.5 py-1.5 text-xs text-neutral-200 shadow-lg backdrop-blur-md">
          <span className="h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-neutral-500 border-t-white" />
          <span className="truncate">
            {modelProgress?.stage === 'asr'
              ? `Loading Whisper (${modelPreset})${modelProgress.progress > 0 ? ` ${modelProgress.progress}%` : '...'}`
              : modelProgress?.stage === 'translator'
                ? `Loading EN→VI translator${modelProgress.progress > 0 ? ` ${modelProgress.progress}%` : '...'}`
                : 'Preparing offline AI models...'}
          </span>
        </div>
      ) : activeCue ? (
        <div className="max-w-[92%] px-2 text-center select-none">
          {displayMode === 'bilingual' && (
            <p
              style={SUBTITLE_OUTLINE_SMALL_STYLE}
              className={`mb-0.5 font-medium text-neutral-100 ${enClass}`}
            >
              {activeCue.en}
            </p>
          )}
          <p
            style={isPipActive ? SUBTITLE_OUTLINE_SMALL_STYLE : SUBTITLE_OUTLINE_STYLE}
            className={`font-semibold text-white ${viClass}`}
          >
            {displayMode === 'en' ? activeCue.en : activeCue.vi}
          </p>
        </div>
      ) : isCurrentTimePending ? (
        <div className="flex items-center gap-2 rounded-full border border-white/10 bg-black/75 px-3 py-1 text-[11px] text-neutral-300 shadow-md backdrop-blur-md">
          <span className="h-2 w-2 animate-pulse rounded-full bg-emerald-400" />
          <span>{isPipActive ? 'Translating...' : 'Listening & translating...'}</span>
        </div>
      ) : null}
    </div>
  );
}
