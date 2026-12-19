import type {
  CaptionCue,
  CaptionDisplayMode,
  CaptionFontSize,
} from '../../types/captions';

interface LiveCaptionOverlayProps {
  enabled: boolean;
  displayMode: CaptionDisplayMode;
  fontSize: CaptionFontSize;
  activeCue: CaptionCue | null;
  error: string | null;
  isFullscreen: boolean;
  showFsControls: boolean;
  isPipActive: boolean;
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
  activeCue,
  error,
  isFullscreen,
  showFsControls,
  isPipActive,
}: LiveCaptionOverlayProps) {
  if (!enabled || (!activeCue && !error)) return null;

  const positionClass = isPipActive
    ? 'bottom-2 left-2 right-2'
    : isFullscreen
      ? showFsControls
        ? 'bottom-20 left-6 right-6 pb-[env(safe-area-inset-bottom)]'
        : 'bottom-6 left-6 right-6 pb-[env(safe-area-inset-bottom)]'
      : 'bottom-3 left-3 right-3';

  const viClass = isPipActive ? 'text-[11px] leading-tight' : VI_FONT_CLASSES[fontSize];
  const enClass = isPipActive ? 'text-[10px] leading-tight' : EN_FONT_CLASSES[fontSize];

  return (
    <div
      aria-live="polite"
      className={`pointer-events-none absolute z-20 flex justify-center transition-all duration-200 ${positionClass}`}
    >
      {error ? (
        <div className="max-w-[90%] rounded-xl border border-red-500/30 bg-black/85 px-3.5 py-2 text-xs text-red-200 shadow-lg backdrop-blur-md">
          <span className="truncate">{error}</span>
        </div>
      ) : activeCue ? (
        <div className="max-w-[92%] px-2 text-center select-none">
          {displayMode === 'bilingual' && activeCue.vi && activeCue.vi !== activeCue.en && (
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
            {displayMode === 'en' ? activeCue.en : activeCue.vi || activeCue.en}
          </p>
        </div>
      ) : null}
    </div>
  );
}
