import {
  env,
  pipeline,
  type AutomaticSpeechRecognitionPipeline,
  type ProgressInfo,
  type TranslationPipeline,
} from '@huggingface/transformers';
import type { CaptionCue, CaptionModelProgress, WhisperModelPreset } from '../types/captions';

env.allowLocalModels = false;

const WHISPER_MODEL_IDS: Record<WhisperModelPreset, string> = {
  'tiny.en': 'onnx-community/whisper-tiny.en',
  'base.en': 'onnx-community/whisper-base.en',
};

const TRANSLATOR_MODEL_ID = 'Xenova/opus-mt-en-vi';

interface InitMessage {
  type: 'INIT';
  modelPreset: WhisperModelPreset;
}

interface ProcessChunkMessage {
  type: 'PROCESS_CHUNK';
  jobId: number;
  generation: number;
  modelPreset: WhisperModelPreset;
  chunkStartSec: number;
  chunkEndSec: number;
  audio: Float32Array;
}

interface CancelMessage {
  type: 'CANCEL';
  generation: number;
}

type WorkerInboundMessage = InitMessage | ProcessChunkMessage | CancelMessage;

let currentGeneration = 0;
let activeAsrPreset: WhisperModelPreset | null = null;
let asrPipelinePromise: Promise<AutomaticSpeechRecognitionPipeline> | null = null;
let translatorPipelinePromise: Promise<TranslationPipeline> | null = null;
let activeAsrBackend: 'webgpu' | 'wasm' = 'wasm';

function createProgressTracker(stage: 'asr' | 'translator') {
  const files = new Map<string, { loaded: number; total: number }>();

  return (info: ProgressInfo) => {
    if (!('file' in info) || !info.file) return;

    if (info.status === 'progress') {
      const loaded = info.loaded ?? 0;
      const total = info.total ?? 0;
      files.set(info.file, { loaded, total });
    } else if (info.status === 'done') {
      const prev = files.get(info.file);
      if (prev && prev.total > 0) {
        files.set(info.file, { loaded: prev.total, total: prev.total });
      }
    }

    let sumLoaded = 0;
    let sumTotal = 0;
    for (const entry of files.values()) {
      sumLoaded += entry.loaded;
      sumTotal += entry.total;
    }

    const overallPct =
      sumTotal > 0
        ? Math.min(100, Math.round((sumLoaded / sumTotal) * 100))
        : info.status === 'progress'
          ? Math.round(info.progress)
          : 0;

    const payload: CaptionModelProgress = {
      stage,
      file: info.file,
      progress: overallPct,
      status: info.status,
    };
    self.postMessage({ type: 'MODEL_PROGRESS', data: payload });
  };
}

async function detectWebGpu(): Promise<boolean> {
  try {
    const nav = self.navigator as Navigator & {
      gpu?: { requestAdapter: () => Promise<unknown | null> };
    };
    if (!nav?.gpu) return false;
    const adapter = await nav.gpu.requestAdapter();
    return Boolean(adapter);
  } catch {
    return false;
  }
}

async function getAsrPipeline(
  preset: WhisperModelPreset,
): Promise<AutomaticSpeechRecognitionPipeline> {
  if (asrPipelinePromise && activeAsrPreset === preset) {
    return asrPipelinePromise;
  }

  if (asrPipelinePromise && activeAsrPreset !== preset) {
    try {
      const prev = await asrPipelinePromise;
      await prev.dispose();
    } catch {
      // ignore disposal error of previous model
    }
    asrPipelinePromise = null;
  }

  activeAsrPreset = preset;
  const modelId = WHISPER_MODEL_IDS[preset];
  const progressCallback = createProgressTracker('asr');

  asrPipelinePromise = (async () => {
    const webgpuAvailable = await detectWebGpu();
    if (webgpuAvailable) {
      try {
        const pipe = await pipeline('automatic-speech-recognition', modelId, {
          device: 'webgpu',
          dtype: {
            encoder_model: 'fp32',
            decoder_model_merged: 'q4',
          },
          progress_callback: progressCallback,
        });
        activeAsrBackend = 'webgpu';
        return pipe;
      } catch {
        // Fallback cleanly to WASM if WebGPU initialization fails on this device.
      }
    }

    const wasmPipe = await pipeline('automatic-speech-recognition', modelId, {
      device: 'wasm',
      dtype: 'q8',
      progress_callback: progressCallback,
    });
    activeAsrBackend = 'wasm';
    return wasmPipe;
  })().catch((err) => {
    asrPipelinePromise = null;
    activeAsrPreset = null;
    throw err;
  });

  return asrPipelinePromise;
}

async function getTranslatorPipeline(): Promise<TranslationPipeline> {
  if (translatorPipelinePromise) {
    return translatorPipelinePromise;
  }

  const progressCallback = createProgressTracker('translator');

  translatorPipelinePromise = (async () => {
    try {
      return await pipeline('translation', TRANSLATOR_MODEL_ID, {
        device: 'wasm',
        dtype: 'q8',
        progress_callback: progressCallback,
      });
    } catch {
      return await pipeline('translation', TRANSLATOR_MODEL_ID, {
        device: 'wasm',
        progress_callback: progressCallback,
      });
    }
  })().catch((err) => {
    translatorPipelinePromise = null;
    throw err;
  });

  return translatorPipelinePromise;
}

const HALLUCINATION_PATTERNS = [
  /^\[.*\]$/,
  /^\(.*\)$/,
  /^thank you( very much)?(\s+for watching)?[.!]*$/i,
  /^thanks for watching[.!]*$/i,
  /^subtitles by/i,
  /^you$/i,
  /^bye[.!]*$/i,
  /^[.\s,!?-]+$/,
];

function cleanTranscriptText(raw: string): string {
  const withoutTags = raw.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
  if (!withoutTags) return '';
  for (const pattern of HALLUCINATION_PATTERNS) {
    if (pattern.test(withoutTags)) return '';
  }
  return withoutTags;
}

interface RawSegment {
  start: number;
  end: number;
  en: string;
}

/**
 * Merges short/fragmented Whisper chunks into natural phrases before translation
 * so MarianMT produces coherent Vietnamese sentences.
 */
function mergeWhisperChunks(
  chunks: Array<{ timestamp: [number, number | null]; text: string }>,
  chunkStartSec: number,
  chunkEndSec: number,
): RawSegment[] {
  const segments: RawSegment[] = [];
  const maxDuration = Math.max(0.5, chunkEndSec - chunkStartSec);

  for (const ch of chunks) {
    const text = cleanTranscriptText(ch.text);
    if (!text) continue;

    const relStart = Math.max(0, ch.timestamp?.[0] ?? 0);
    const relEndRaw = ch.timestamp?.[1];
    const relEnd =
      typeof relEndRaw === 'number' && Number.isFinite(relEndRaw)
        ? Math.min(maxDuration, Math.max(relStart + 0.35, relEndRaw))
        : maxDuration;

    const absStart = chunkStartSec + relStart;
    const absEnd = Math.min(chunkEndSec, chunkStartSec + relEnd);

    const prev = segments[segments.length - 1];
    const prevEndsSentence = prev ? /[.!?…]$/.test(prev.en) : true;
    const gap = prev ? absStart - prev.end : Infinity;
    const combinedLen = prev ? prev.en.length + 1 + text.length : text.length;
    const combinedDur = prev ? absEnd - prev.start : absEnd - absStart;

    if (
      prev &&
      !prevEndsSentence &&
      gap < 0.45 &&
      combinedLen <= 95 &&
      combinedDur <= 5.5
    ) {
      prev.en = `${prev.en} ${text}`;
      prev.end = Math.max(prev.end, absEnd);
    } else {
      segments.push({ start: absStart, end: absEnd, en: text });
    }
  }

  return segments;
}

async function ensureModelsReady(preset: WhisperModelPreset) {
  await Promise.all([getAsrPipeline(preset), getTranslatorPipeline()]);
  self.postMessage({ type: 'MODELS_READY', backend: activeAsrBackend });
}

// Serialize inference inside the worker so WebGPU/WASM sessions never overlap.
let workChain: Promise<void> = Promise.resolve();

self.addEventListener('message', (event: MessageEvent<WorkerInboundMessage>) => {
  const msg = event.data;

  if (msg.type === 'CANCEL') {
    currentGeneration = Math.max(currentGeneration, msg.generation);
    return;
  }

  if (msg.type === 'INIT') {
    workChain = workChain.then(async () => {
      try {
        await ensureModelsReady(msg.modelPreset);
      } catch (err) {
        self.postMessage({
          type: 'ERROR',
          error: err instanceof Error ? err.message : 'Failed to load AI caption models.',
        });
      }
    });
    return;
  }

  if (msg.type === 'PROCESS_CHUNK') {
    workChain = workChain.then(async () => {
      if (msg.generation < currentGeneration) {
        self.postMessage({ type: 'CHUNK_SKIPPED', jobId: msg.jobId });
        return;
      }

      try {
        const [transcriber, translator] = await Promise.all([
          getAsrPipeline(msg.modelPreset),
          getTranslatorPipeline(),
        ]);

        if (msg.generation < currentGeneration) {
          self.postMessage({ type: 'CHUNK_SKIPPED', jobId: msg.jobId });
          return;
        }

        self.postMessage({ type: 'MODELS_READY', backend: activeAsrBackend });

        const asrOutput = await transcriber(msg.audio, {
          return_timestamps: true,
          chunk_length_s: 30,
          stride_length_s: 5,
        });

        if (msg.generation < currentGeneration) {
          self.postMessage({ type: 'CHUNK_SKIPPED', jobId: msg.jobId });
          return;
        }

        const rawChunks =
          asrOutput.chunks && asrOutput.chunks.length > 0
            ? asrOutput.chunks
            : asrOutput.text
              ? [{ timestamp: [0, msg.chunkEndSec - msg.chunkStartSec] as [number, number], text: asrOutput.text }]
              : [];

        const segments = mergeWhisperChunks(
          rawChunks as Array<{ timestamp: [number, number | null]; text: string }>,
          msg.chunkStartSec,
          msg.chunkEndSec,
        );

        let cues: CaptionCue[] = [];
        if (segments.length > 0) {
          const englishTexts = segments.map((s) => s.en);
          const translations = await translator(englishTexts);

          cues = segments.map((seg, idx) => ({
            id: `${msg.chunkStartSec.toFixed(2)}-${idx}-${seg.start.toFixed(2)}`,
            start: seg.start,
            end: seg.end,
            en: seg.en,
            vi: translations[idx]?.translation_text?.trim() || seg.en,
          }));
        }

        self.postMessage({
          type: 'CHUNK_RESULT',
          jobId: msg.jobId,
          generation: msg.generation,
          window: { start: msg.chunkStartSec, end: msg.chunkEndSec },
          cues,
        });
      } catch (err) {
        self.postMessage({
          type: 'CHUNK_ERROR',
          jobId: msg.jobId,
          error: err instanceof Error ? err.message : 'Caption transcription failed.',
        });
      }
    });
  }
});
