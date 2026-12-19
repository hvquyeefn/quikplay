import { useEffect, useState } from 'react';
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
  isRotated?: boolean;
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

const MOBILE_VI_INLINE_CLASSES: Record<CaptionFontSize, string> = {
  sm: 'text-[10px] leading-tight',
  md: 'text-[11px] leading-tight',
  lg: 'text-[12.5px] leading-tight',
};

const MOBILE_EN_INLINE_CLASSES: Record<CaptionFontSize, string> = {
  sm: 'text-[9px] leading-tight',
  md: 'text-[9.5px] leading-tight',
  lg: 'text-[10.5px] leading-tight',
};

const MOBILE_VI_FS_CLASSES: Record<CaptionFontSize, string> = {
  sm: 'text-[12px] leading-snug',
  md: 'text-[13.5px] leading-snug',
  lg: 'text-[15px] leading-snug',
};

const MOBILE_EN_FS_CLASSES: Record<CaptionFontSize, string> = {
  sm: 'text-[10px] leading-tight',
  md: 'text-[11px] leading-tight',
  lg: 'text-[12.5px] leading-tight',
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

const SUBTITLE_OUTLINE_MOBILE_STYLE: React.CSSProperties = {
  paintOrder: 'stroke fill',
  WebkitTextStroke: '2px rgba(0, 0, 0, 0.95)',
  textShadow: '0 1px 2px rgba(0, 0, 0, 0.95), 0 0 3px rgba(0, 0, 0, 0.8)',
};

const SUBTITLE_OUTLINE_MOBILE_SMALL_STYLE: React.CSSProperties = {
  paintOrder: 'stroke fill',
  WebkitTextStroke: '1.75px rgba(0, 0, 0, 0.95)',
  textShadow: '0 1px 2px rgba(0, 0, 0, 0.95), 0 0 3px rgba(0, 0, 0, 0.75)',
};

const COMPACT_MOBILE_MEDIA_QUERY =
  '(max-width: 639px), (max-height: 500px) and (pointer: coarse)';

function detectCompactMobile(): boolean {
  if (typeof window === 'undefined') return false;
  if (/iPhone|iPod/i.test(navigator.userAgent)) return true;
  return window.matchMedia(COMPACT_MOBILE_MEDIA_QUERY).matches;
}

function useIsCompactMobile(): boolean {
  const [isCompact, setIsCompact] = useState(detectCompactMobile);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia(COMPACT_MOBILE_MEDIA_QUERY);
    const update = () => setIsCompact(detectCompactMobile());
    update();
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, []);

  return isCompact;
}

export function LiveCaptionOverlay({
  enabled,
  displayMode,
  fontSize,
  activeCue,
  error,
  isFullscreen,
  isRotated = false,
  showFsControls,
  isPipActive,
}: LiveCaptionOverlayProps) {
  const isCompactMobile = useIsCompactMobile();

  if (!enabled || (!activeCue && !error)) return null;

  const fsBottomSafePad = isRotated ? '' : 'pb-[env(safe-area-inset-bottom)]';
  const positionClass = isPipActive
    ? 'bottom-2 left-2 right-2'
    : isFullscreen
      ? showFsControls
        ? `bottom-20 left-6 right-6 ${fsBottomSafePad}`
        : isCompactMobile
          ? `bottom-4 left-4 right-4 ${fsBottomSafePad}`
          : `bottom-6 left-6 right-6 ${fsBottomSafePad}`
      : isCompactMobile
        ? 'bottom-2 left-2 right-2'
        : 'bottom-3 left-3 right-3';

  const viClass = isPipActive
    ? 'text-[11px] leading-tight'
    : isCompactMobile
      ? isFullscreen
        ? MOBILE_VI_FS_CLASSES[fontSize]
        : MOBILE_VI_INLINE_CLASSES[fontSize]
      : VI_FONT_CLASSES[fontSize];
  const enClass = isPipActive
    ? 'text-[10px] leading-tight'
    : isCompactMobile
      ? isFullscreen
        ? MOBILE_EN_FS_CLASSES[fontSize]
        : MOBILE_EN_INLINE_CLASSES[fontSize]
      : EN_FONT_CLASSES[fontSize];

  const viOutlineStyle = isPipActive
    ? SUBTITLE_OUTLINE_SMALL_STYLE
    : isCompactMobile
      ? SUBTITLE_OUTLINE_MOBILE_STYLE
      : SUBTITLE_OUTLINE_STYLE;
  const enOutlineStyle = isCompactMobile
    ? SUBTITLE_OUTLINE_MOBILE_SMALL_STYLE
    : SUBTITLE_OUTLINE_SMALL_STYLE;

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
              style={enOutlineStyle}
              className={`mb-0.5 font-medium text-neutral-100 ${enClass}`}
            >
              {activeCue.en}
            </p>
          )}
          <p
            style={viOutlineStyle}
            className={`font-semibold text-white ${viClass}`}
          >
            {displayMode === 'en' ? activeCue.en : activeCue.vi || activeCue.en}
          </p>
        </div>
      ) : null}
    </div>
  );
}
