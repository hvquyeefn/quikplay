import {
  AutoModel,
  Tensor,
  env,
  pipeline,
  type AutomaticSpeechRecognitionPipeline,
  type PreTrainedModel,
  type PretrainedConfig,
  type ProgressInfo,
  type TranslationPipeline,
} from '@huggingface/transformers';
import type { CaptionCue, CaptionModelProgress, WhisperModelPreset } from '../types/captions';

env.allowLocalModels = false;

const WHISPER_MODEL_IDS: Record<WhisperModelPreset, string> = {
  'tiny.en': 'onnx-community/whisper-tiny.en',
  'base.en': 'onnx-community/whisper-base.en',
  'small.en': 'onnx-community/whisper-small.en',
};

const TRANSLATOR_MODEL_ID = 'Xenova/opus-mt-en-vi';
const VAD_MODEL_ID = 'onnx-community/silero-vad';
const WHISPER_SAMPLE_RATE = 16000;
const VAD_FRAME_SAMPLES = 512;
const VAD_SPEECH_THRESHOLD = 0.38;
const VAD_MIN_SPEECH_SEC = 0.45;
const VAD_PAD_SEC = 0.28;
const VAD_MERGE_GAP_SEC = 0.45;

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
let vadModelPromise: Promise<PreTrainedModel | null> | null = null;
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
      const preferredDecoderDtype = preset === 'tiny.en' ? 'q4' : 'q8';
      const dtypeCandidates =
        preferredDecoderDtype === 'q8' ? (['q8', 'q4'] as const) : (['q4'] as const);

      for (const decoderDtype of dtypeCandidates) {
        try {
          const pipe = await pipeline('automatic-speech-recognition', modelId, {
            device: 'webgpu',
            dtype: {
              encoder_model: 'fp32',
              decoder_model_merged: decoderDtype,
            },
            progress_callback: progressCallback,
          });
          activeAsrBackend = 'webgpu';
          return pipe;
        } catch {
          // Try next precision or fall back to WASM.
        }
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

async function getVadModel(): Promise<PreTrainedModel | null> {
  if (vadModelPromise) {
    return vadModelPromise;
  }

  vadModelPromise = AutoModel.from_pretrained(VAD_MODEL_ID, {
    config: { model_type: 'custom' } as unknown as PretrainedConfig,
    device: 'wasm',
    dtype: 'fp32',
  }).catch(() => {
    // Non-fatal: if VAD cannot be loaded, fall back to transcribing the full chunk.
    return null;
  });

  return vadModelPromise;
}

interface SpeechSpan {
  startSec: number;
  endSec: number;
}

async function detectSpeechSpans(audio: Float32Array): Promise<SpeechSpan[]> {
  const durationSec = audio.length / WHISPER_SAMPLE_RATE;
  if (durationSec < VAD_MIN_SPEECH_SEC) return [];

  const vadModel = await getVadModel();
  if (!vadModel) {
    return [{ startSec: 0, endSec: durationSec }];
  }

  try {
    let state = new Tensor('float32', new Float32Array(2 * 1 * 128), [2, 1, 128]);
    const sr = new Tensor('int64', BigInt64Array.from([BigInt(WHISPER_SAMPLE_RATE)]), [1]);
    const frameDurationSec = VAD_FRAME_SAMPLES / WHISPER_SAMPLE_RATE;

    const rawActive: SpeechSpan[] = [];
    let currentStart: number | null = null;

    for (let offset = 0; offset < audio.length; offset += VAD_FRAME_SAMPLES) {
      const frame = new Float32Array(VAD_FRAME_SAMPLES);
      const slice = audio.subarray(offset, Math.min(audio.length, offset + VAD_FRAME_SAMPLES));
      frame.set(slice);

      const input = new Tensor('float32', frame, [1, VAD_FRAME_SAMPLES]);
      const outputs = (await (vadModel as unknown as (inputs: Record<string, Tensor>) => Promise<Record<string, Tensor>>)(
        { input, state, sr },
      )) as Record<string, Tensor>;

      const prob = Number(outputs.output?.data?.[0] ?? 0);
      state = outputs.stateN ?? outputs.state ?? state;

      const tStart = offset / WHISPER_SAMPLE_RATE;
      const tEnd = Math.min(durationSec, tStart + frameDurationSec);

      if (prob >= VAD_SPEECH_THRESHOLD) {
        if (currentStart === null) {
          currentStart = tStart;
        }
      } else if (currentStart !== null) {
        rawActive.push({ startSec: currentStart, endSec: tStart });
        currentStart = null;
      }

      if (offset + VAD_FRAME_SAMPLES >= audio.length && currentStart !== null) {
        rawActive.push({ startSec: currentStart, endSec: tEnd });
        currentStart = null;
      }
    }

    if (rawActive.length === 0) return [];

    // Pad and merge nearby speech spans so natural pauses aren't chopped.
    const merged: SpeechSpan[] = [];
    for (const span of rawActive) {
      const paddedStart = Math.max(0, span.startSec - VAD_PAD_SEC);
      const paddedEnd = Math.min(durationSec, span.endSec + VAD_PAD_SEC);
      const prev = merged[merged.length - 1];
      if (prev && paddedStart <= prev.endSec + VAD_MERGE_GAP_SEC) {
        prev.endSec = Math.max(prev.endSec, paddedEnd);
      } else {
        merged.push({ startSec: paddedStart, endSec: paddedEnd });
      }
    }

    return merged.filter((s) => s.endSec - s.startSec >= VAD_MIN_SPEECH_SEC);
  } catch {
    return [{ startSec: 0, endSec: durationSec }];
  }
}

const HALLUCINATION_PATTERNS = [
  /^\[.*\]$/,
  /^\(.*\)$/,
  /^thank you( very much)?(\s+for watching)?[.!]*$/i,
  /^thanks for watching[.!]*$/i,
  /^subtitles by/i,
  /^you$/i,
  /^bye[.!]*$/i,
  /^(ah+|oh+|uh+|um+|hm+|mm+|mhm+)[.!?]*$/i,
  /^(to|a|an|the|and|or|in|on|of|is|it)[.!?]*$/i,
  /^[.\s,!?♪♫-]+$/,
];

function hasExcessiveRepetition(text: string): boolean {
  // Detect repeated short substrings or 4+ identical consecutive words.
  if (/\b(\w+)(?:\s+\1\b){3,}/i.test(text)) return true;
  if (/([^\s]{2,12})(?:\s*\1){3,}/i.test(text)) return true;
  return false;
}

function cleanTranscriptText(raw: string): string {
  const withoutTags = raw
    .replace(/\[[^\]]*\]|\([^)]*\)|[♪♫🎵]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!withoutTags) return '';
  if (hasExcessiveRepetition(withoutTags)) return '';
  for (const pattern of HALLUCINATION_PATTERNS) {
    if (pattern.test(withoutTags)) return '';
  }
  return withoutTags;
}

function cleanTranslatedText(raw: string, fallbackEn: string): string {
  const cleaned = raw
    .replace(/[♪♫🎵]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\-–—\s]+/, '')
    .trim();
  if (!cleaned) return fallbackEn;
  if (hasExcessiveRepetition(cleaned)) return fallbackEn;
  // Remove trailing stuttering punctuation loops like "nhé. nhé nhé".
  const deduped = cleaned.replace(/(\b[\p{L}\p{N}]+\b[.,!?]*)(?:\s+\1){2,}/giu, '$1').trim();
  return deduped || fallbackEn;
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
  spanOffsetSec: number,
  spanEndSec: number,
): RawSegment[] {
  const segments: RawSegment[] = [];
  const maxDuration = Math.max(0.5, spanEndSec - spanOffsetSec);

  for (const ch of chunks) {
    const text = cleanTranscriptText(ch.text);
    if (!text) continue;

    const relStart = Math.max(0, ch.timestamp?.[0] ?? 0);
    const relEndRaw = ch.timestamp?.[1];
    const relEnd =
      typeof relEndRaw === 'number' && Number.isFinite(relEndRaw)
        ? Math.min(maxDuration, Math.max(relStart + 0.35, relEndRaw))
        : maxDuration;

    const absStart = spanOffsetSec + relStart;
    const absEnd = Math.min(spanEndSec, spanOffsetSec + relEnd);

    const prev = segments[segments.length - 1];
    const prevEndsSentence = prev ? /[.!?…]$/.test(prev.en) : true;
    const gap = prev ? absStart - prev.end : Infinity;
    const combinedLen = prev ? prev.en.length + 1 + text.length : text.length;
    const combinedDur = prev ? absEnd - prev.start : absEnd - absStart;

    if (
      prev &&
      !prevEndsSentence &&
      gap < 0.55 &&
      combinedLen <= 110 &&
      combinedDur <= 6.0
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
  await Promise.all([getAsrPipeline(preset), getTranslatorPipeline(), getVadModel()]);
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

        const speechSpans = await detectSpeechSpans(msg.audio);
        if (msg.generation < currentGeneration) {
          self.postMessage({ type: 'CHUNK_SKIPPED', jobId: msg.jobId });
          return;
        }

        const segments: RawSegment[] = [];
        const asrGenerationOptions = {
          return_timestamps: true as const,
          chunk_length_s: 30,
          stride_length_s: 5,
          no_repeat_ngram_size: 3,
          repetition_penalty: 1.15,
          ...(msg.modelPreset !== 'tiny.en' ? { num_beams: 2 } : {}),
        };

        for (const span of speechSpans) {
          if (msg.generation < currentGeneration) {
            self.postMessage({ type: 'CHUNK_SKIPPED', jobId: msg.jobId });
            return;
          }

          const startSample = Math.max(0, Math.floor(span.startSec * WHISPER_SAMPLE_RATE));
          const endSample = Math.min(msg.audio.length, Math.ceil(span.endSec * WHISPER_SAMPLE_RATE));
          if (endSample - startSample < WHISPER_SAMPLE_RATE * VAD_MIN_SPEECH_SEC) {
            continue;
          }

          const spanAudio = msg.audio.subarray(startSample, endSample);
          const asrOutput = await transcriber(spanAudio, asrGenerationOptions);

          const spanAbsStart = msg.chunkStartSec + span.startSec;
          const spanAbsEnd = Math.min(msg.chunkEndSec, msg.chunkStartSec + span.endSec);

          const rawChunks =
            asrOutput.chunks && asrOutput.chunks.length > 0
              ? asrOutput.chunks
              : asrOutput.text
                ? [{ timestamp: [0, spanAbsEnd - spanAbsStart] as [number, number], text: asrOutput.text }]
                : [];

          const spanSegments = mergeWhisperChunks(
            rawChunks as Array<{ timestamp: [number, number | null]; text: string }>,
            spanAbsStart,
            spanAbsEnd,
          );
          segments.push(...spanSegments);
        }

        let cues: CaptionCue[] = [];
        if (segments.length > 0) {
          const englishTexts = segments.map((s) => s.en);
          const translations = await translator(englishTexts, {
            no_repeat_ngram_size: 3,
            repetition_penalty: 1.25,
            max_new_tokens: 96,
          });

          cues = segments.map((seg, idx) => ({
            id: `${msg.chunkStartSec.toFixed(2)}-${idx}-${seg.start.toFixed(2)}`,
            start: seg.start,
            end: seg.end,
            en: seg.en,
            vi: cleanTranslatedText(translations[idx]?.translation_text ?? '', seg.en),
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
