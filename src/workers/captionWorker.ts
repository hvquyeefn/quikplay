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

const WHISPER_MODEL_IDS: Record<Exclude<WhisperModelPreset, 'mlx-large-v3'>, string> = {
  'tiny.en': 'onnx-community/whisper-tiny.en',
  'base.en': 'onnx-community/whisper-base.en',
  'small.en': 'onnx-community/whisper-small.en',
  'distil-small.en': 'onnx-community/distil-small.en',
  'large-v3-turbo': 'onnx-community/whisper-large-v3-turbo',
};

const VAD_MODEL_ID = 'onnx-community/silero-vad';
const WHISPER_SAMPLE_RATE = 16000;
const VAD_FRAME_SAMPLES = 512;
// Dual-threshold hysteresis: higher onset rejects ambient noise, lower release keeps whispered tails.
const VAD_ONSET_THRESHOLD = 0.48;
const VAD_CONTINUE_THRESHOLD = 0.23;
const VAD_HANGOVER_FRAMES = 6; // ~192ms soft tail preservation
const VAD_MIN_SPEECH_SEC = 0.35;
const VAD_PAD_SEC = 0.22;
const VAD_MERGE_GAP_SEC = 0.35;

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

  if (preset === 'mlx-large-v3') {
    throw new Error('mlx-large-v3 runs via Local MLX ASR server, not browser worker.');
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

interface RawSpeechSpan extends SpeechSpan {
  peakProb: number;
  meanProb: number;
  onsetStreak: number;
}

function estimateNoiseFloorRms(audio: Float32Array): number {
  const frameLen = VAD_FRAME_SAMPLES;
  if (audio.length < frameLen) return 0;
  const rmsList: number[] = [];
  for (let offset = 0; offset + frameLen <= audio.length; offset += frameLen * 2) {
    let sumSq = 0;
    for (let i = offset; i < offset + frameLen; i++) {
      const v = audio[i];
      sumSq += v * v;
    }
    const r = Math.sqrt(sumSq / frameLen);
    if (r > 1e-6) rmsList.push(r);
  }
  if (rmsList.length === 0) return 0;
  rmsList.sort((a, b) => a - b);
  return rmsList[Math.floor(rmsList.length * 0.2)] ?? 0;
}

/**
 * Computes fraction of energy concentrated in the 280 Hz - 3400 Hz human voice
 * formant band using two lightweight 1-pole IIR filters at 16 kHz.
 */
function computeVoiceBandRatio(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  // 1-pole coefficients at 16kHz: HP ~280Hz (alpha_hp ≈ 0.896), LP ~3400Hz (alpha_lp ≈ 0.57)
  const hpAlpha = 0.896;
  const lpAlpha = 0.57;
  let prevIn = 0;
  let prevHp = 0;
  let prevLp = 0;
  let totalEnergy = 0;
  let bandEnergy = 0;

  for (let i = 0; i < samples.length; i++) {
    const x = samples[i];
    totalEnergy += x * x;
    const hp = hpAlpha * (prevHp + x - prevIn);
    prevIn = x;
    prevHp = hp;
    const bp = prevLp + lpAlpha * (hp - prevLp);
    prevLp = bp;
    bandEnergy += bp * bp;
  }

  return totalEnergy > 1e-9 ? bandEnergy / totalEnergy : 0;
}

function spanMaxFrameRms(samples: Float32Array): number {
  const step = VAD_FRAME_SAMPLES;
  if (samples.length <= step) {
    let sumSq = 0;
    for (let i = 0; i < samples.length; i++) sumSq += samples[i] * samples[i];
    return Math.sqrt(sumSq / Math.max(1, samples.length));
  }
  let maxRms = 0;
  for (let offset = 0; offset + step <= samples.length; offset += step) {
    let sumSq = 0;
    for (let i = offset; i < offset + step; i++) {
      const v = samples[i];
      sumSq += v * v;
    }
    const r = Math.sqrt(sumSq / step);
    if (r > maxRms) maxRms = r;
  }
  return maxRms;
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

    const rawActive: RawSpeechSpan[] = [];
    let currentStart: number | null = null;
    let hangoverRemaining = 0;
    let peakProb = 0;
    let sumProb = 0;
    let frameCount = 0;
    let streak = 0;
    let maxStreak = 0;

    const closeSpan = (endSec: number) => {
      if (currentStart === null) return;
      rawActive.push({
        startSec: currentStart,
        endSec,
        peakProb,
        meanProb: frameCount > 0 ? sumProb / frameCount : peakProb,
        onsetStreak: maxStreak,
      });
      currentStart = null;
      hangoverRemaining = 0;
      peakProb = 0;
      sumProb = 0;
      frameCount = 0;
      streak = 0;
      maxStreak = 0;
    };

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

      if (prob >= VAD_ONSET_THRESHOLD) {
        streak += 1;
        if (streak > maxStreak) maxStreak = streak;
      } else {
        streak = 0;
      }

      if (currentStart === null) {
        if (prob >= VAD_ONSET_THRESHOLD) {
          currentStart = tStart;
          hangoverRemaining = VAD_HANGOVER_FRAMES;
          peakProb = prob;
          sumProb = prob;
          frameCount = 1;
        }
      } else {
        if (prob >= VAD_CONTINUE_THRESHOLD) {
          hangoverRemaining = VAD_HANGOVER_FRAMES;
          if (prob > peakProb) peakProb = prob;
          sumProb += prob;
          frameCount += 1;
        } else if (hangoverRemaining > 0) {
          hangoverRemaining -= 1;
          sumProb += prob;
          frameCount += 1;
        } else {
          closeSpan(tStart);
        }
      }

      if (offset + VAD_FRAME_SAMPLES >= audio.length && currentStart !== null) {
        closeSpan(tEnd);
      }
    }

    if (rawActive.length === 0) return [];

    // Filter out isolated environmental clicks/noise that weakly triggered VAD without sustained voice formants.
    const noiseFloor = estimateNoiseFloorRms(audio);
    const verifiedSpans = rawActive.filter((span) => {
      if (span.onsetStreak < 2 && span.peakProb < 0.6) {
        return false;
      }
      if (span.peakProb >= 0.62 && span.meanProb >= 0.34) {
        return true;
      }
      const s0 = Math.max(0, Math.floor(span.startSec * WHISPER_SAMPLE_RATE));
      const s1 = Math.min(audio.length, Math.ceil(span.endSec * WHISPER_SAMPLE_RATE));
      const slice = audio.subarray(s0, s1);
      const maxRms = spanMaxFrameRms(slice);
      const voiceRatio = computeVoiceBandRatio(slice);
      if (noiseFloor > 0 && maxRms < noiseFloor * 1.45 && span.peakProb < 0.58) {
        return false;
      }
      if (voiceRatio < 0.22 && span.peakProb < 0.6) {
        return false;
      }
      return true;
    });

    if (verifiedSpans.length === 0) return [];

    const merged: SpeechSpan[] = [];
    for (const span of verifiedSpans) {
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

function normalizeWhisperSpanSlice(
  src: Float32Array,
  dest: Float32Array,
  destOffset: number,
): void {
  if (src.length === 0) return;
  let sumSq = 0;
  for (let i = 0; i < src.length; i++) {
    const v = src[i];
    sumSq += v * v;
  }
  const rms = Math.sqrt(sumSq / src.length);
  const targetSpanRms = 0.085;
  const maxSpanGain = 4.2;
  const gain =
    rms > 0.0008 && rms < targetSpanRms ? Math.min(maxSpanGain, targetSpanRms / rms) : 1;

  if (gain <= 1.05) {
    dest.set(src, destOffset);
    return;
  }

  for (let i = 0; i < src.length; i++) {
    const scaled = src[i] * gain;
    const abs = Math.abs(scaled);
    if (abs <= 0.9) {
      dest[destOffset + i] = scaled;
    } else {
      const sign = scaled < 0 ? -1 : 1;
      dest[destOffset + i] = sign * (0.9 + 0.08 * Math.tanh((abs - 0.9) / 0.08));
    }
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
  /^(?:ah+|oh+|uh+|um+|hm+|mm+|mhm+|huh|shh+|ugh)[.!?]*$/i,
  /^(?:music|applause|laughter|sighs?|sighing|coughing|breathing|footsteps|inaudible|silence)[.!?]*$/i,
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

          // Copy & independently normalize each speech span while keeping inter-span gaps strictly 0.0.
          const spanAudio = new Float32Array(endSample - startSample);
          for (const sub of group) {
            const s0 = Math.max(startSample, Math.floor(sub.startSec * WHISPER_SAMPLE_RATE));
            const s1 = Math.min(endSample, Math.ceil(sub.endSec * WHISPER_SAMPLE_RATE));
            if (s1 > s0) {
              normalizeWhisperSpanSlice(msg.audio.subarray(s0, s1), spanAudio, s0 - startSample);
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
