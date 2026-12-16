import {
  AutoModel,
  Tensor,
  env,
  pipeline,
  type AutomaticSpeechRecognitionPipeline,
  type PreTrainedModel,
  type PretrainedConfig,
  type ProgressInfo,
} from '@huggingface/transformers';
import type { CaptionBeamSize, CaptionModelProgress, WhisperModelPreset } from '../types/captions';
import { hasExcessiveRepetition, stripCaptionArtifacts } from '../utils/captionText';

env.allowLocalModels = false;

const WHISPER_MODEL_IDS: Record<WhisperModelPreset, string> = {
  'tiny.en': 'onnx-community/whisper-tiny.en',
  'base.en': 'onnx-community/whisper-base.en',
  'small.en': 'onnx-community/whisper-small.en',
  'distil-small.en': 'onnx-community/distil-small.en',
  'large-v3-turbo': 'onnx-community/whisper-large-v3-turbo',
};

const VAD_MODEL_ID = 'onnx-community/silero-vad';
const WHISPER_SAMPLE_RATE = 16000;
const VAD_FRAME_SAMPLES = 512;
const VAD_SPEECH_THRESHOLD = 0.38;
const VAD_MIN_SPEECH_SEC = 0.45;
const VAD_PAD_SEC = 0.28;
const VAD_MERGE_GAP_SEC = 0.45;

export interface AsrSegment {
  start: number;
  end: number;
  en: string;
}

interface InitMessage {
  type: 'INIT';
  modelPreset: WhisperModelPreset;
}

interface ProcessChunkMessage {
  type: 'PROCESS_CHUNK';
  jobId: number;
  generation: number;
  modelPreset: WhisperModelPreset;
  numBeams?: CaptionBeamSize;
  chunkStartSec: number;
  chunkEndSec: number;
  allowSmartSplit?: boolean;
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
let vadModelPromise: Promise<PreTrainedModel | null> | null = null;
let activeAsrBackend: 'webgpu' | 'wasm' = 'wasm';

function createProgressTracker() {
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
      stage: 'asr',
      file: info.file,
      progress: overallPct,
      status: info.status,
    };
    self.postMessage({ type: 'MODEL_PROGRESS', data: payload });
  };
}

async function detectWebGpu(): Promise<{ available: boolean; fp16: boolean }> {
  try {
    const nav = self.navigator as Navigator & {
      gpu?: { requestAdapter: () => Promise<{ features?: { has?: (name: string) => boolean } } | null> };
    };
    if (!nav?.gpu) return { available: false, fp16: false };
    const adapter = await nav.gpu.requestAdapter();
    if (!adapter) return { available: false, fp16: false };
    const fp16 = Boolean(adapter.features?.has?.('shader-f16'));
    return { available: true, fp16 };
  } catch {
    return { available: false, fp16: false };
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
  const progressCallback = createProgressTracker();

  asrPipelinePromise = (async () => {
    const webgpu = await detectWebGpu();
    if (webgpu.available) {
      // large-v3-turbo fp32 is 2.55 GB and fp16 is 1.27 GB, which overflows WASM32/WebGPU staging memory (std::bad_alloc).
      const dtypeConfigs: Array<{
        encoder_model: 'fp16' | 'fp32' | 'q4f16' | 'q4';
        decoder_model_merged: 'q8' | 'q4' | 'q4f16';
      }> =
        preset === 'large-v3-turbo'
          ? webgpu.fp16
            ? [
                { encoder_model: 'q4f16', decoder_model_merged: 'q4f16' },
                { encoder_model: 'q4', decoder_model_merged: 'q4' },
              ]
            : [{ encoder_model: 'q4', decoder_model_merged: 'q4' }]
          : preset === 'tiny.en'
            ? (webgpu.fp16 ? (['fp16', 'fp32'] as const) : (['fp32'] as const)).map((enc) => ({
                encoder_model: enc,
                decoder_model_merged: 'q4' as const,
              }))
            : (webgpu.fp16 ? (['fp16', 'fp32'] as const) : (['fp32'] as const)).flatMap((enc) =>
                (['q8', 'q4'] as const).map((dec) => ({
                  encoder_model: enc,
                  decoder_model_merged: dec,
                })),
              );

      for (const dtype of dtypeConfigs) {
        try {
          const pipe = await pipeline('automatic-speech-recognition', modelId, {
            device: 'webgpu',
            dtype,
            progress_callback: progressCallback,
          });
          activeAsrBackend = 'webgpu';
          return pipe;
        } catch {
          // Try next precision or fall back to WASM.
        }
      }
    }

    const wasmDtype = preset === 'large-v3-turbo' ? 'q4' : 'q8';
    const wasmPipe = await pipeline('automatic-speech-recognition', modelId, {
      device: 'wasm',
      dtype: wasmDtype,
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

async function getVadModel(): Promise<PreTrainedModel | null> {
  if (vadModelPromise) {
    return vadModelPromise;
  }

  vadModelPromise = AutoModel.from_pretrained(VAD_MODEL_ID, {
    config: { model_type: 'custom' } as unknown as PretrainedConfig,
    device: 'wasm',
    dtype: 'fp32',
  }).catch(() => null);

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
    const paddedTailFrame = new Float32Array(VAD_FRAME_SAMPLES);
    const vadRunner = vadModel as unknown as (
      inputs: Record<string, Tensor>,
    ) => Promise<Record<string, Tensor>>;

    const rawActive: SpeechSpan[] = [];
    let currentStart: number | null = null;

    for (let offset = 0; offset < audio.length; offset += VAD_FRAME_SAMPLES) {
      const remaining = audio.length - offset;
      let frameData: Float32Array;
      if (remaining >= VAD_FRAME_SAMPLES) {
        frameData = audio.subarray(offset, offset + VAD_FRAME_SAMPLES);
      } else {
        paddedTailFrame.fill(0);
        paddedTailFrame.set(audio.subarray(offset, audio.length));
        frameData = paddedTailFrame;
      }

      const input = new Tensor('float32', frameData, [1, VAD_FRAME_SAMPLES]);
      const outputs = await vadRunner({ input, state, sr });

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
  /^(?:thanks?|thank you)(?:\s+(?:so|very)\s+much)?(?:\s+for\s+watching)?[.!,]*$/i,
  /^(?:please\s+)?(?:like\s+and\s+)?subscribe(?:\s+to\s+the\s+channel)?[.!,]*$/i,
  /^(?:subtitles?|captions?)\s+by\b/i,
  /\bamara\.org\b/i,
  /^you[.!]*$/i,
  /^(?:bye(?:\s+bye)?|see you(?: next time)?)[.!]*$/i,
  /^(?:ah+|oh+|uh+|um+|hm+|mm+|mhm+)[.!?]*$/i,
  /^(?:to|a|an|the|and|or|in|on|of|is|it)[.!?]*$/i,
  /^[.\s,!?♪♫-]+$/,
];

function cleanTranscriptText(raw: string): string {
  const withoutTags = stripCaptionArtifacts(raw, {
    stripAllBrackets: true,
    stripForeign: true,
  });
  if (!withoutTags || !/[a-zA-Z]/.test(withoutTags)) return '';
  if (hasExcessiveRepetition(withoutTags)) return '';
  for (const pattern of HALLUCINATION_PATTERNS) {
    if (pattern.test(withoutTags)) return '';
  }
  return withoutTags;
}

function mergeWhisperChunks(
  chunks: Array<{ timestamp: [number, number | null]; text: string }>,
  spanOffsetSec: number,
  spanEndSec: number,
): AsrSegment[] {
  const segments: AsrSegment[] = [];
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
        await Promise.all([getAsrPipeline(msg.modelPreset), getVadModel()]);
        self.postMessage({ type: 'ASR_READY', backend: activeAsrBackend });
      } catch (err) {
        self.postMessage({
          type: 'ERROR',
          error: err instanceof Error ? err.message : 'Failed to load Whisper ASR model.',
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
        const transcriber = await getAsrPipeline(msg.modelPreset);
        if (msg.generation < currentGeneration) {
          self.postMessage({ type: 'CHUNK_SKIPPED', jobId: msg.jobId });
          return;
        }

        self.postMessage({ type: 'ASR_READY', backend: activeAsrBackend });

        const speechSpans = await detectSpeechSpans(msg.audio);
        if (msg.generation < currentGeneration) {
          self.postMessage({ type: 'CHUNK_SKIPPED', jobId: msg.jobId });
          return;
        }

        const chunkDurSec = Math.max(
          0,
          Math.min(msg.chunkEndSec - msg.chunkStartSec, msg.audio.length / WHISPER_SAMPLE_RATE),
        );

        let spansToTranscribe = speechSpans;
        let effectiveEndSec = msg.chunkEndSec;
        let usedOverlapFallback = false;

        // Smart VAD-guided split: avoid chopping a sentence that crosses the chunk boundary.
        if (msg.allowSmartSplit && speechSpans.length > 0 && chunkDurSec >= 18) {
          const lastSpan = speechSpans[speechSpans.length - 1];
          const touchesBoundary = lastSpan.endSec >= chunkDurSec - 0.25;
          if (touchesBoundary) {
            if (lastSpan.startSec >= 14.0) {
              // Natural pause exists before this trailing sentence: stop cleanly before it.
              spansToTranscribe = speechSpans.slice(0, -1);
              effectiveEndSec = msg.chunkStartSec + lastSpan.startSec;
            } else {
              // Continuous monologue across the tail: fall back to a 6s overlap boundary.
              effectiveEndSec = Math.min(msg.chunkEndSec, msg.chunkStartSec + Math.max(14, chunkDurSec - 6));
              usedOverlapFallback = true;
            }
          }
        }

        const segments: AsrSegment[] = [];
        const resolvedBeams = Math.max(
          1,
          Math.min(5, msg.numBeams ?? 4),
        );
        const asrGenerationOptions = {
          return_timestamps: true as const,
          chunk_length_s: 30,
          stride_length_s: 5,
          no_repeat_ngram_size: 3,
          repetition_penalty: 1.15,
          num_beams: resolvedBeams,
          ...(msg.modelPreset === 'large-v3-turbo'
            ? { language: 'english', task: 'transcribe' }
            : {}),
        };

        // Group adjacent spans separated by <= 3.5s silence into one masked Whisper pass
        // so Whisper runs 1 encoder pass instead of several separate 30s-padded passes.
        const WHISPER_BATCH_MAX_GAP_SEC = 3.5;
        const groupedRuns: SpeechSpan[][] = [];
        for (const span of spansToTranscribe) {
          const startSample = Math.max(0, Math.floor(span.startSec * WHISPER_SAMPLE_RATE));
          const endSample = Math.min(msg.audio.length, Math.ceil(span.endSec * WHISPER_SAMPLE_RATE));
          if (endSample - startSample < WHISPER_SAMPLE_RATE * VAD_MIN_SPEECH_SEC) {
            continue;
          }
          const lastGroup = groupedRuns[groupedRuns.length - 1];
          const prevSpan = lastGroup?.[lastGroup.length - 1];
          if (prevSpan && span.startSec - prevSpan.endSec <= WHISPER_BATCH_MAX_GAP_SEC) {
            lastGroup.push(span);
          } else {
            groupedRuns.push([span]);
          }
        }

        for (const group of groupedRuns) {
          if (msg.generation < currentGeneration) {
            self.postMessage({ type: 'CHUNK_SKIPPED', jobId: msg.jobId });
            return;
          }

          const groupStartSec = group[0].startSec;
          const groupEndSec = group[group.length - 1].endSec;
          const startSample = Math.max(0, Math.floor(groupStartSec * WHISPER_SAMPLE_RATE));
          const endSample = Math.min(msg.audio.length, Math.ceil(groupEndSec * WHISPER_SAMPLE_RATE));
          if (endSample - startSample < WHISPER_SAMPLE_RATE * VAD_MIN_SPEECH_SEC) {
            continue;
          }

          let spanAudio: Float32Array;
          if (group.length === 1) {
            spanAudio = msg.audio.subarray(startSample, endSample);
          } else {
            // Copy speech spans while keeping silent gaps strictly 0.0 to prevent BGM hallucinations.
            spanAudio = new Float32Array(endSample - startSample);
            for (const sub of group) {
              const s0 = Math.max(startSample, Math.floor(sub.startSec * WHISPER_SAMPLE_RATE));
              const s1 = Math.min(endSample, Math.ceil(sub.endSec * WHISPER_SAMPLE_RATE));
              if (s1 > s0) {
                spanAudio.set(msg.audio.subarray(s0, s1), s0 - startSample);
              }
            }
          }

          const asrOutput = await transcriber(spanAudio, asrGenerationOptions);

          const spanAbsStart = msg.chunkStartSec + groupStartSec;
          const spanAbsEnd = Math.min(effectiveEndSec, msg.chunkStartSec + groupEndSec);
          if (spanAbsEnd <= spanAbsStart + 0.1) continue;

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
          for (const seg of spanSegments) {
            // If continuous monologue forced an arbitrary 6s cutoff while a cue starts before it
            // and finishes cleanly before chunk end, snap effectiveEndSec to that cue's end.
            if (
              usedOverlapFallback &&
              seg.start < effectiveEndSec - 0.15 &&
              seg.end > effectiveEndSec &&
              seg.end <= msg.chunkEndSec - 0.35
            ) {
              effectiveEndSec = seg.end;
              segments.push(seg);
              continue;
            }
            const mid = (seg.start + seg.end) / 2;
            if (mid <= effectiveEndSec + 0.05) {
              segments.push(seg);
            }
          }
        }

        self.postMessage({
          type: 'ASR_RESULT',
          jobId: msg.jobId,
          generation: msg.generation,
          window: { start: msg.chunkStartSec, end: effectiveEndSec },
          segments,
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
