export type CaptionDisplayMode = 'vi' | 'bilingual' | 'en';

export type WhisperModelPreset =
  | 'tiny.en'
  | 'base.en'
  | 'small.en'
  | 'distil-small.en'
  | 'large-v3-turbo';

export type CaptionFontSize = 'sm' | 'md' | 'lg';

export type CaptionBeamSize = 1 | 2 | 4;

export type TranslatorEngine = 'opus-mt' | 'nllb-600m' | 'qwen-0.5b' | 'qwen-1.5b';

export const MAX_WHISPER_MODEL: WhisperModelPreset = 'large-v3-turbo';
export const MAX_BEAM_SIZE: CaptionBeamSize = 4;
export const MAX_TRANSLATOR_ENGINE: TranslatorEngine = 'qwen-1.5b';

export type CaptionQualityProfileId = 'fast' | 'balanced' | 'high' | 'max';

export interface CaptionQualityProfile {
  id: CaptionQualityProfileId;
  label: string;
  hint: string;
  modelPreset: WhisperModelPreset;
  numBeams: CaptionBeamSize;
  translatorEngine: TranslatorEngine;
}

export const CAPTION_QUALITY_PROFILES: CaptionQualityProfile[] = [
  {
    id: 'fast',
    label: 'Fast',
    hint: 'base.en · Beam 1x · OPUS-MT (nhẹ, nhanh)',
    modelPreset: 'base.en',
    numBeams: 1,
    translatorEngine: 'opus-mt',
  },
  {
    id: 'balanced',
    label: 'Balanced',
    hint: 'distil-small.en · Beam 2x · Qwen 0.5B',
    modelPreset: 'distil-small.en',
    numBeams: 2,
    translatorEngine: 'qwen-0.5b',
  },
  {
    id: 'high',
    label: 'High',
    hint: 'distil-small.en · Beam 4x · Qwen 1.5B',
    modelPreset: 'distil-small.en',
    numBeams: 4,
    translatorEngine: 'qwen-1.5b',
  },
  {
    id: 'max',
    label: 'Max',
    hint: 'large-v3-turbo · Beam 4x · Qwen 1.5B',
    modelPreset: 'large-v3-turbo',
    numBeams: 4,
    translatorEngine: 'qwen-1.5b',
  },
];

export const WHISPER_MODEL_OPTIONS: { value: WhisperModelPreset; label: string; badge: string }[] = [
  { value: 'tiny.en', label: 'tiny.en', badge: 'Lightest' },
  { value: 'base.en', label: 'base.en', badge: 'Fast' },
  { value: 'small.en', label: 'small.en', badge: 'Clear EN' },
  { value: 'distil-small.en', label: 'distil-small.en', badge: 'Fast + Crisp' },
  { value: 'large-v3-turbo', label: 'large-v3-turbo', badge: 'Max ASR' },
];

export const BEAM_SIZE_OPTIONS: { value: CaptionBeamSize; label: string }[] = [
  { value: 1, label: '1x (Fast)' },
  { value: 2, label: '2x' },
  { value: 4, label: '4x (Best)' },
];

export const TRANSLATOR_ENGINE_OPTIONS: {
  value: TranslatorEngine;
  label: string;
  badge: string;
}[] = [
  { value: 'opus-mt', label: 'OPUS-MT', badge: 'Light' },
  { value: 'nllb-600m', label: 'NLLB-600M', badge: 'Rich vocab' },
  { value: 'qwen-0.5b', label: 'Qwen2.5 0.5B', badge: 'Context LLM' },
  { value: 'qwen-1.5b', label: 'Qwen2.5 1.5B', badge: 'Best VI' },
];

export function matchCaptionQualityProfile(
  settings: Pick<CaptionSettings, 'modelPreset' | 'numBeams' | 'translatorEngine'>,
): CaptionQualityProfileId | 'custom' {
  const beams = settings.numBeams ?? MAX_BEAM_SIZE;
  const engine = settings.translatorEngine ?? MAX_TRANSLATOR_ENGINE;
  const match = CAPTION_QUALITY_PROFILES.find(
    (p) =>
      p.modelPreset === settings.modelPreset &&
      p.numBeams === beams &&
      p.translatorEngine === engine,
  );
  return match ? match.id : 'custom';
}

export interface CaptionGenerationConfig {
  modelPreset: WhisperModelPreset;
  numBeams: CaptionBeamSize;
  translatorEngine: TranslatorEngine;
}

export interface CaptionSettings {
  enabled: boolean;
  displayMode: CaptionDisplayMode;
  modelPreset: WhisperModelPreset;
  fontSize: CaptionFontSize;
  numBeams?: CaptionBeamSize;
  translatorEngine?: TranslatorEngine;
}

export interface CaptionCue {
  id: string;
  start: number;
  end: number;
  en: string;
  vi: string;
}

export interface CaptionWindow {
  start: number;
  end: number;
}

export interface CaptionTrack {
  trackId: string;
  modelPreset: WhisperModelPreset;
  numBeams?: CaptionBeamSize;
  translatorEngine?: TranslatorEngine;
  cues: CaptionCue[];
  processedWindows: CaptionWindow[];
  duration?: number;
  completed?: boolean;
  updatedAt: number;
}

export interface CaptionRecord {
  videoId: string;
  modelPreset: WhisperModelPreset;
  numBeams?: CaptionBeamSize;
  translatorEngine?: TranslatorEngine;
  cues: CaptionCue[];
  processedWindows: CaptionWindow[];
  duration?: number;
  completed?: boolean;
  updatedAt: number;
  activeTrackId?: string;
  tracks?: Record<string, CaptionTrack>;
}

export interface VideoCaptionTrackSummary {
  trackId: string;
  label: string;
  modelPreset: WhisperModelPreset;
  numBeams: CaptionBeamSize;
  translatorEngine: TranslatorEngine;
  cuesCount: number;
  processedSeconds: number;
  completed: boolean;
  updatedAt: number;
}

export interface VideoCaptionSummary {
  videoId: string;
  cuesCount: number;
  processedSeconds: number;
  duration: number | null;
  completed: boolean;
  recordCompleted?: boolean;
  modelPreset?: WhisperModelPreset;
  isTargetPreset?: boolean;
  activeTrackId?: string;
  tracks: VideoCaptionTrackSummary[];
}

export type CaptionQueueItemStatus = 'waiting' | 'processing' | 'done' | 'error';

export interface CaptionQueueItem {
  videoId: string;
  name: string;
  relativePath: string;
  status: CaptionQueueItemStatus;
  progressPct: number;
  modelPreset?: WhisperModelPreset;
  numBeams?: CaptionBeamSize;
  translatorEngine?: TranslatorEngine;
  error?: string;
}

export interface FolderPreloadState {
  isRunning: boolean;
  totalVideos: number;
  completedVideos: number;
  currentVideoId: string | null;
  currentVideoName: string | null;
  currentVideoPct: number;
  error: string | null;
}

export type CaptionEngineStatus =
  | 'idle'
  | 'loading-models'
  | 'extracting'
  | 'transcribing'
  | 'ready'
  | 'error';

export interface CaptionModelProgress {
  stage: 'asr' | 'translator';
  file: string;
  progress: number;
  status: string;
}
