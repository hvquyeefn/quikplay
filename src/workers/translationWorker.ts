import {
  env,
  pipeline,
  type Message,
  type ProgressInfo,
  type TextGenerationPipeline,
  type TranslationPipeline,
} from '@huggingface/transformers';
import type { CaptionModelProgress, TranslatorEngine } from '../types/captions';

env.allowLocalModels = false;

const MODEL_IDS: Record<TranslatorEngine, string> = {
  'opus-mt': 'Xenova/opus-mt-en-vi',
  'nllb-600m': 'Xenova/nllb-200-distilled-600M',
  'qwen-0.5b': 'onnx-community/Qwen2.5-0.5B-Instruct',
  'qwen-1.5b': 'onnx-community/Qwen2.5-1.5B-Instruct',
};

interface InitMessage {
  type: 'INIT';
  engine?: TranslatorEngine;
}

interface TranslateMessage {
  type: 'TRANSLATE';
  jobId: number;
  generation: number;
  engine?: TranslatorEngine;
  texts: string[];
  contextBefore?: string[];
}

interface CancelMessage {
  type: 'CANCEL';
  generation: number;
}

type TranslationInboundMessage = InitMessage | TranslateMessage | CancelMessage;

let currentGeneration = 0;
let activeEngine: TranslatorEngine | null = null;
let activeTranslatorBackend: 'webgpu' | 'wasm' = 'wasm';
let translationPipePromise: Promise<TranslationPipeline> | null = null;
let llmPipePromise: Promise<TextGenerationPipeline> | null = null;
let opusFallbackPromise: Promise<TranslationPipeline> | null = null;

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
      stage: 'translator',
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
    return {
      available: true,
      fp16: Boolean(adapter.features?.has?.('shader-f16')),
    };
  } catch {
    return { available: false, fp16: false };
  }
}

async function disposeActivePipelines(): Promise<void> {
  if (translationPipePromise) {
    try {
      const p = await translationPipePromise;
      await p.dispose();
    } catch {
      // ignore
    }
    translationPipePromise = null;
  }
  if (llmPipePromise) {
    try {
      const p = await llmPipePromise;
      await p.dispose();
    } catch {
      // ignore
    }
    llmPipePromise = null;
  }
}

async function getOpusFallback(): Promise<TranslationPipeline> {
  if (opusFallbackPromise) return opusFallbackPromise;
  opusFallbackPromise = (async () => {
    try {
      return await pipeline('translation', MODEL_IDS['opus-mt'], {
        device: 'wasm',
        dtype: 'q8',
      });
    } catch {
      return await pipeline('translation', MODEL_IDS['opus-mt'], {
        device: 'wasm',
      });
    }
  })().catch((err) => {
    opusFallbackPromise = null;
    throw err;
  });
  return opusFallbackPromise;
}

async function getTranslationPipeline(engine: 'opus-mt' | 'nllb-600m'): Promise<TranslationPipeline> {
  if (translationPipePromise && activeEngine === engine) {
    return translationPipePromise;
  }

  await disposeActivePipelines();
  activeEngine = engine;
  const modelId = MODEL_IDS[engine];
  const progressCallback = createProgressTracker();

  translationPipePromise = (async () => {
    if (engine === 'nllb-600m') {
      const webgpu = await detectWebGpu();
      if (webgpu.available) {
        try {
          const pipe = await pipeline('translation', modelId, {
            device: 'webgpu',
            dtype: 'q4',
            progress_callback: progressCallback,
          });
          activeTranslatorBackend = 'webgpu';
          return pipe;
        } catch {
          // Fall back to WASM q8/default
        }
      }
    }

    try {
      const pipe = await pipeline('translation', modelId, {
        device: 'wasm',
        dtype: 'q8',
        progress_callback: progressCallback,
      });
      activeTranslatorBackend = 'wasm';
      return pipe;
    } catch {
      const pipe = await pipeline('translation', modelId, {
        device: 'wasm',
        progress_callback: progressCallback,
      });
      activeTranslatorBackend = 'wasm';
      return pipe;
    }
  })().catch((err) => {
    translationPipePromise = null;
    activeEngine = null;
    throw err;
  });

  return translationPipePromise;
}

async function getLlmPipeline(engine: 'qwen-0.5b' | 'qwen-1.5b'): Promise<TextGenerationPipeline> {
  if (llmPipePromise && activeEngine === engine) {
    return llmPipePromise;
  }

  await disposeActivePipelines();
  activeEngine = engine;
  const modelId = MODEL_IDS[engine];
  const progressCallback = createProgressTracker();

  llmPipePromise = (async () => {
    const webgpu = await detectWebGpu();
    if (webgpu.available) {
      const candidates = webgpu.fp16 ? (['q4f16', 'q4'] as const) : (['q4'] as const);
      for (const dtype of candidates) {
        try {
          const pipe = await pipeline('text-generation', modelId, {
            device: 'webgpu',
            dtype,
            progress_callback: progressCallback,
          });
          activeTranslatorBackend = 'webgpu';
          return pipe;
        } catch {
          // Try next dtype
        }
      }
    }

    const pipe = await pipeline('text-generation', modelId, {
      device: 'wasm',
      dtype: 'q4',
      progress_callback: progressCallback,
    });
    activeTranslatorBackend = 'wasm';
    return pipe;
  })().catch((err) => {
    llmPipePromise = null;
    activeEngine = null;
    throw err;
  });

  return llmPipePromise;
}

function hasExcessiveRepetition(text: string): boolean {
  if (/\b(\w+)(?:\s+\1\b){3,}/i.test(text)) return true;
  if (/([^\s]{2,12})(?:\s*\1){3,}/i.test(text)) return true;
  return false;
}

function cleanVietnameseSentence(raw: string, fallbackEn: string): string {
  const cleaned = raw
    .replace(/[♪♫🎵]+/g, ' ')
    .replace(/^\s*[-–—]+\s*/, '')
    .replace(/\s+([.,!?;:])/g, '$1')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+/, '')
    .trim();

  if (!cleaned) return fallbackEn;
  if (hasExcessiveRepetition(cleaned)) return fallbackEn;

  const deduped = cleaned.replace(/(\b[\p{L}\p{N}]+\b[.,!?]*)(?:\s+\1){2,}/giu, '$1').trim();
  if (!deduped) return fallbackEn;

  // Capitalize first letter if lowercase after trimming artifacts.
  return deduped.charAt(0).toUpperCase() + deduped.slice(1);
}

/**
 * Joins split sentence fragments across adjacent cues when translating with
 * sentence-level models (OPUS-MT / NLLB) so clauses get translated together,
 * then splits the Vietnamese result proportionally back onto the cues.
 */
async function translateWithSentenceModel(
  engine: 'opus-mt' | 'nllb-600m',
  texts: string[],
  generation: number,
): Promise<string[] | null> {
  const translator = await getTranslationPipeline(engine);
  if (generation < currentGeneration) {
    return null;
  }
  const callOptions =
    engine === 'nllb-600m'
      ? ({
          src_lang: 'eng_Latn',
          tgt_lang: 'vie_Latn',
          no_repeat_ngram_size: 3,
          repetition_penalty: 1.2,
          max_new_tokens: 128,
        } as Record<string, unknown>)
      : {
          no_repeat_ngram_size: 3,
          repetition_penalty: 1.25,
          max_new_tokens: 96,
        };

  // Group incomplete adjacent cues (max 2 cues per group) to preserve cross-cue grammar.
  interface Group {
    indices: number[];
    combinedEn: string;
  }
  const groups: Group[] = [];
  for (let i = 0; i < texts.length; i++) {
    const cur = texts[i];
    const prevGroup = groups[groups.length - 1];
    const prevIncomplete =
      prevGroup &&
      prevGroup.indices.length === 1 &&
      !/[.!?…]$/.test(prevGroup.combinedEn.trim()) &&
      prevGroup.combinedEn.length + cur.length < 140;

    if (prevIncomplete) {
      prevGroup.indices.push(i);
      prevGroup.combinedEn = `${prevGroup.combinedEn} ${cur}`;
    } else {
      groups.push({ indices: [i], combinedEn: cur });
    }
  }

  const groupInputs = groups.map((g) => g.combinedEn);
  const outputs = await translator(groupInputs, callOptions);
  if (generation < currentGeneration) {
    return null;
  }

  const results = new Array<string>(texts.length);
  for (let gIdx = 0; gIdx < groups.length; gIdx++) {
    const group = groups[gIdx];
    const rawVi = outputs[gIdx]?.translation_text ?? '';
    const cleaned = cleanVietnameseSentence(rawVi, group.combinedEn);

    if (group.indices.length === 1) {
      results[group.indices[0]] = cleaned;
      continue;
    }

    // Split joined Vietnamese translation proportionally at nearest word boundary.
    const idxA = group.indices[0];
    const idxB = group.indices[1];
    const ratio = texts[idxA].length / Math.max(1, texts[idxA].length + texts[idxB].length);
    const words = cleaned.split(/\s+/);
    if (words.length < 4) {
      results[idxA] = cleaned;
      results[idxB] = cleaned;
    } else {
      const splitWordIdx = Math.max(
        1,
        Math.min(words.length - 1, Math.round(words.length * ratio)),
      );
      results[idxA] = words.slice(0, splitWordIdx).join(' ');
      results[idxB] = words.slice(splitWordIdx).join(' ');
    }
  }

  return results;
}

function parseNumberedTranslations(rawResponse: string, expectedCount: number): Array<string | null> {
  const results = new Array<string | null>(expectedCount).fill(null);
  const lines = rawResponse
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  for (const line of lines) {
    const match = /^\[?(\d{1,3})\]?\s*[:.\-)]\s*(.+)$/.exec(line);
    if (match) {
      const num = Number(match[1]);
      if (num >= 1 && num <= expectedCount) {
        results[num - 1] = match[2].trim();
      }
    }
  }
  return results;
}

async function translateWithContextLlm(
  engine: 'qwen-0.5b' | 'qwen-1.5b',
  texts: string[],
  contextBefore: string[],
  generation: number,
): Promise<string[] | null> {
  const generator = await getLlmPipeline(engine);
  if (generation < currentGeneration) {
    return null;
  }

  // Process up to 6 cues per prompt so Qwen stays fast and never loses numbering.
  const BATCH_SIZE = 6;
  const output: string[] = [];
  let rollingContext = [...contextBefore].slice(-3);

  for (let offset = 0; offset < texts.length; offset += BATCH_SIZE) {
    if (generation < currentGeneration) {
      return null;
    }
    const batch = texts.slice(offset, offset + BATCH_SIZE);
    const contextBlock =
      rollingContext.length > 0
        ? `Previous context (do NOT translate):\n${rollingContext.map((c) => `- ${c}`).join('\n')}\n\n`
        : '';

    const numberedInput = batch.map((t, idx) => `[${idx + 1}] ${t}`).join('\n');
    const messages: Message[] = [
      {
        role: 'system',
        content:
          'You translate English movie subtitles into natural, conversational Vietnamese. Keep pronouns consistent across lines. Output ONLY numbered lines in the exact format "[1] ..." without any notes.',
      },
      {
        role: 'user',
        content: `${contextBlock}Translate these ${batch.length} lines to natural Vietnamese:\n${numberedInput}`,
      },
    ];

    const res = await generator(messages, {
      max_new_tokens: Math.min(360, batch.length * 64 + 32),
      do_sample: false,
      repetition_penalty: 1.15,
    });
    if (generation < currentGeneration) {
      return null;
    }

    const first = Array.isArray(res) ? res[0] : res;
    const generatedChat = (first as { generated_text?: Message[] | string })?.generated_text;
    const rawContent = Array.isArray(generatedChat)
      ? generatedChat[generatedChat.length - 1]?.content
      : generatedChat;
    const assistantText = typeof rawContent === 'string' ? rawContent : '';

    const parsed = parseNumberedTranslations(assistantText, batch.length);

    // Fill any missed lines seamlessly via OPUS-MT fallback so no line is ever dropped.
    const missingIndices = parsed
      .map((val, idx) => (val ? -1 : idx))
      .filter((idx) => idx >= 0);

    let fallbackTranslations: string[] = [];
    if (missingIndices.length > 0) {
      const opus = await getOpusFallback();
      const missingTexts = missingIndices.map((idx) => batch[idx]);
      const opusRes = await opus(missingTexts, {
        no_repeat_ngram_size: 3,
        repetition_penalty: 1.25,
        max_new_tokens: 96,
      });
      fallbackTranslations = opusRes.map((r, i) =>
        cleanVietnameseSentence(r.translation_text ?? '', missingTexts[i]),
      );
    }

    let fbPtr = 0;
    for (let i = 0; i < batch.length; i++) {
      const candidate = parsed[i];
      if (candidate) {
        output.push(cleanVietnameseSentence(candidate, batch[i]));
      } else {
        output.push(fallbackTranslations[fbPtr++] ?? batch[i]);
      }
    }

    rollingContext = batch.slice(-3);
  }

  return output;
}

let workChain: Promise<void> = Promise.resolve();

self.addEventListener('message', (event: MessageEvent<TranslationInboundMessage>) => {
  const msg = event.data;

  if (msg.type === 'CANCEL') {
    currentGeneration = Math.max(currentGeneration, msg.generation);
    return;
  }

  if (msg.type === 'INIT') {
    const engine = msg.engine ?? 'opus-mt';
    workChain = workChain.then(async () => {
      try {
        if (engine === 'qwen-0.5b' || engine === 'qwen-1.5b') {
          await getLlmPipeline(engine);
        } else {
          await getTranslationPipeline(engine);
        }
        self.postMessage({ type: 'TRANSLATOR_READY', engine, backend: activeTranslatorBackend });
      } catch (err) {
        self.postMessage({
          type: 'ERROR',
          error: err instanceof Error ? err.message : 'Failed to load EN→VI translator.',
        });
      }
    });
    return;
  }

  if (msg.type === 'TRANSLATE') {
    const engine = msg.engine ?? 'opus-mt';
    workChain = workChain.then(async () => {
      if (msg.generation < currentGeneration) {
        self.postMessage({ type: 'TRANSLATE_SKIPPED', jobId: msg.jobId });
        return;
      }

      try {
        if (msg.texts.length === 0) {
          self.postMessage({
            type: 'TRANSLATE_RESULT',
            jobId: msg.jobId,
            translations: [],
          });
          return;
        }

        const translations =
          engine === 'qwen-0.5b' || engine === 'qwen-1.5b'
            ? await translateWithContextLlm(
                engine,
                msg.texts,
                msg.contextBefore ?? [],
                msg.generation,
              )
            : await translateWithSentenceModel(engine, msg.texts, msg.generation);

        if (translations === null || msg.generation < currentGeneration) {
          self.postMessage({ type: 'TRANSLATE_SKIPPED', jobId: msg.jobId });
          return;
        }

        self.postMessage({ type: 'TRANSLATOR_READY', engine, backend: activeTranslatorBackend });
        self.postMessage({
          type: 'TRANSLATE_RESULT',
          jobId: msg.jobId,
          translations,
        });
      } catch (err) {
        self.postMessage({
          type: 'TRANSLATE_ERROR',
          jobId: msg.jobId,
          error: err instanceof Error ? err.message : 'Translation failed.',
        });
      }
    });
  }
});
