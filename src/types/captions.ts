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

export interface CaptionRecord {
  videoId: string;
  modelPreset: WhisperModelPreset;
  cues: CaptionCue[];
  processedWindows: CaptionWindow[];
  duration?: number;
  completed?: boolean;
  updatedAt: number;
}

export interface VideoCaptionSummary {
  videoId: string;
  cuesCount: number;
  processedSeconds: number;
  duration: number | null;
  completed: boolean;
  modelPreset?: WhisperModelPreset;
  isTargetPreset?: boolean;
}

export type CaptionQueueItemStatus = 'waiting' | 'processing' | 'done' | 'error';

export interface CaptionQueueItem {
  videoId: string;
  name: string;
  relativePath: string;
  status: CaptionQueueItemStatus;
  progressPct: number;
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
