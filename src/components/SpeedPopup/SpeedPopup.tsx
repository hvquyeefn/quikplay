export const MIN_PLAYBACK_RATE = 0.25;
export const MAX_PLAYBACK_RATE = 4;
export const PLAYBACK_RATE_STEP = 0.05;
const SPEED_PRESETS = [1.0, 1.25, 1.5, 2.0, 3.0] as const;

export const MIN_SEEK_SECONDS = 5;
export const MAX_SEEK_SECONDS = 45;
export const SEEK_STEP_SECONDS = 2.5;
const SEEK_PRESETS = [5, 10, 15, 20, 30] as const;

function snapAndClamp(value: number, min: number, max: number, step: number, decimals: number): number {
  const clamped = Math.min(max, Math.max(min, value));
  const snapped = min + Math.round((clamped - min) / step) * step;
  const factor = 10 ** decimals;
  return Math.min(max, Math.max(min, Math.round(snapped * factor) / factor));
}

export function normalizePlaybackRate(rate: number): number {
  return snapAndClamp(rate, MIN_PLAYBACK_RATE, MAX_PLAYBACK_RATE, PLAYBACK_RATE_STEP, 2);
}

export function normalizeSeekSeconds(seconds: number): number {
  return snapAndClamp(seconds, MIN_SEEK_SECONDS, MAX_SEEK_SECONDS, SEEK_STEP_SECONDS, 1);
}

interface PresetOption {
  value: number;
  label: string;
  caption?: string;
}

interface SteppedSliderPanelProps {
  value: number;
  min: number;
  max: number;
  step: number;
  displayValue: string;
  sliderLabel: string;
  unitSuffix: string;
  presets: PresetOption[];
  subtitle?: string;
  onNormalize: (value: number) => number;
  onChange: (value: number) => void;
}

function SteppedSliderPanel({
  value,
  min,
  max,
  step,
  displayValue,
  sliderLabel,
  unitSuffix,
  presets,
  subtitle,
  onNormalize,
  onChange,
}: SteppedSliderPanelProps) {
  const stepBy = (delta: number) => {
    onChange(onNormalize(value + delta));
  };

  const pct = ((value - min) / (max - min)) * 100;

  return (
    <>
      <div className="text-center">
        <div className="text-xl font-semibold tabular-nums text-white">{displayValue}</div>
        {subtitle && <p className="mt-0.5 text-[11px] text-neutral-400">{subtitle}</p>}
      </div>

      <div className="mt-3 flex items-center gap-3">
        <button
          type="button"
          onClick={() => stepBy(-step)}
          disabled={value <= min}
          aria-label={`Decrease ${sliderLabel.toLowerCase()} by ${step}${unitSuffix}`}
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white/10 text-lg font-medium text-white transition hover:bg-white/20 disabled:cursor-not-allowed disabled:opacity-35 disabled:hover:bg-white/10"
        >
          −
        </button>

        <div className="relative flex h-6 flex-1 items-center">
          <div className="h-1 w-full rounded-full bg-white/25">
            <div className="h-full rounded-full bg-white" style={{ width: `${pct}%` }} />
          </div>
          <span
            style={{ left: `${pct}%` }}
            className="pointer-events-none absolute top-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow"
          />
          <input
            type="range"
            min={min}
            max={max}
            step={step}
            aria-label={sliderLabel}
            value={value}
            onChange={(e) => onChange(onNormalize(Number(e.target.value)))}
            className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
          />
        </div>

        <button
          type="button"
          onClick={() => stepBy(step)}
          disabled={value >= max}
          aria-label={`Increase ${sliderLabel.toLowerCase()} by ${step}${unitSuffix}`}
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white/10 text-lg font-medium text-white transition hover:bg-white/20 disabled:cursor-not-allowed disabled:opacity-35 disabled:hover:bg-white/10"
        >
          +
        </button>
      </div>

      <div className="mt-4 grid grid-cols-5 gap-2">
        {presets.map((preset) => {
          const isSelected = Math.abs(value - preset.value) < 0.001;
          return (
            <div key={preset.value} className="flex flex-col items-center">
              <button
                type="button"
                onClick={() => onChange(preset.value)}
                className={`flex h-9 w-full items-center justify-center rounded-full text-xs font-medium tabular-nums transition ${
                  isSelected
                    ? 'bg-white text-neutral-900'
                    : 'bg-white/10 text-neutral-100 hover:bg-white/20'
                }`}
              >
                {preset.label}
              </button>
              {preset.caption && (
                <span className="mt-1 text-[11px] text-neutral-400">{preset.caption}</span>
              )}
            </div>
          );
        })}
      </div>
    </>
  );
}

interface SpeedControlPanelProps {
  playbackRate: number;
  onChange: (rate: number) => void;
  subtitle?: string;
}

export function SpeedControlPanel({ playbackRate, onChange, subtitle }: SpeedControlPanelProps) {
  return (
    <SteppedSliderPanel
      value={playbackRate}
      min={MIN_PLAYBACK_RATE}
      max={MAX_PLAYBACK_RATE}
      step={PLAYBACK_RATE_STEP}
      displayValue={`${playbackRate.toFixed(2)}x`}
      sliderLabel="Playback speed slider"
      unitSuffix="x"
      subtitle={subtitle}
      presets={SPEED_PRESETS.map((preset) => ({
        value: preset,
        label: Number.isInteger(preset) ? preset.toFixed(1) : String(preset),
        caption: preset === 1 ? 'Normal' : undefined,
      }))}
      onNormalize={normalizePlaybackRate}
      onChange={onChange}
    />
  );
}

interface SpeedPopupProps {
  playbackRate: number;
  onChange: (rate: number) => void;
  placement?: 'top' | 'bottom';
  subtitle?: string;
}

export function SpeedPopup({
  playbackRate,
  onChange,
  placement = 'bottom',
  subtitle,
}: SpeedPopupProps) {
  const positionClass = placement === 'top' ? 'bottom-full mb-2 right-0' : 'top-full mt-2 right-0';

  return (
    <div
      role="dialog"
      aria-label="Playback speed"
      className={`absolute ${positionClass} z-40 w-80 max-w-[calc(100vw-2rem)] rounded-2xl border border-base-700 bg-neutral-900/95 p-4 shadow-card backdrop-blur-md animate-fadeIn`}
    >
      <SpeedControlPanel playbackRate={playbackRate} onChange={onChange} subtitle={subtitle} />
    </div>
  );
}

interface SeekPopupProps {
  seekSeconds: number;
  onChange: (seconds: number) => void;
  placement?: 'top' | 'bottom';
}

export function SeekPopup({ seekSeconds, onChange, placement = 'bottom' }: SeekPopupProps) {
  const positionClass = placement === 'top' ? 'bottom-full mb-2 right-0' : 'top-full mt-2 right-0';

  return (
    <div
      role="dialog"
      aria-label="Seek step"
      className={`absolute ${positionClass} z-40 w-80 max-w-[calc(100vw-2rem)] rounded-2xl border border-base-700 bg-neutral-900/95 p-4 shadow-card backdrop-blur-md animate-fadeIn`}
    >
      <SteppedSliderPanel
        value={seekSeconds}
        min={MIN_SEEK_SECONDS}
        max={MAX_SEEK_SECONDS}
        step={SEEK_STEP_SECONDS}
        displayValue={`${seekSeconds}s`}
        sliderLabel="Seek step slider"
        unitSuffix="s"
        presets={SEEK_PRESETS.map((preset) => ({
          value: preset,
          label: `${preset}s`,
        }))}
        onNormalize={normalizeSeekSeconds}
        onChange={onChange}
      />
    </div>
  );
}
