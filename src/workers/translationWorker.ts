import {
  env,
  pipeline,
  type Message,
  type ProgressInfo,
  type TextGenerationPipeline,
  type TranslationPipeline,
} from '@huggingface/transformers';
import type { CaptionModelProgress, TranslatorEngine } from '../types/captions';
import {
  containsForeignScript,
  hasExcessiveRepetition,
  isLikelyUntranslatedEnglish,
  parseNumberedTranslations,
  stripCaptionArtifacts,
} from '../utils/captionText';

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
const resolvedEngineOverrides = new Map<TranslatorEngine, TranslatorEngine>();

function resolveRequestedEngine(engine: TranslatorEngine): TranslatorEngine {
  return resolvedEngineOverrides.get(engine) ?? engine;
}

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

async function tryLoadLlmEngine(
  engine: 'qwen-0.5b' | 'qwen-1.5b',
  progressCallback: (info: ProgressInfo) => void,
): Promise<TextGenerationPipeline> {
  const modelId = MODEL_IDS[engine];
  const webgpu = await detectWebGpu();
  if (webgpu.available) {
    // Qwen2.5-1.5B q4 is 1.79 GB and triggers WASM32 std::bad_alloc; only try q4f16 (1.22 GB) for 1.5B.
    const candidates =
      engine === 'qwen-1.5b'
        ? webgpu.fp16
          ? (['q4f16'] as const)
          : ([] as const)
        : webgpu.fp16
          ? (['q4f16', 'q4'] as const)
          : (['q4'] as const);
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
        // Try next dtype or fall back below.
      }
    }
  }

  // Only attempt WASM q4 for qwen-0.5b (786 MB); qwen-1.5b q4 (1.79 GB) overflows WASM32 heap.
  if (engine === 'qwen-1.5b') {
    throw new Error('Qwen2.5-1.5B requires WebGPU FP16; falling back to lighter translator.');
  }

  const pipe = await pipeline('text-generation', modelId, {
    device: 'wasm',
    dtype: 'q4',
    progress_callback: progressCallback,
  });
  activeTranslatorBackend = 'wasm';
  return pipe;
}

async function loadTranslatorWithFallback(requestedEngine: TranslatorEngine): Promise<{
  engine: TranslatorEngine;
}> {
  const effectiveEngine = resolveRequestedEngine(requestedEngine);
  if (effectiveEngine !== 'qwen-0.5b' && effectiveEngine !== 'qwen-1.5b') {
    await getTranslationPipeline(effectiveEngine);
    return { engine: effectiveEngine };
  }

  try {
    await getLlmPipeline(effectiveEngine);
    return { engine: effectiveEngine };
  } catch {
    // Fall back from qwen-1.5b -> qwen-0.5b -> opus-mt on WebGPU/WASM session OOM (std::bad_alloc).
    if (effectiveEngine === 'qwen-1.5b') {
      try {
        await getLlmPipeline('qwen-0.5b');
        resolvedEngineOverrides.set('qwen-1.5b', 'qwen-0.5b');
        return { engine: 'qwen-0.5b' };
      } catch {
        // Fall through to opus-mt below
      }
    }
    await getTranslationPipeline('opus-mt');
    resolvedEngineOverrides.set(requestedEngine, 'opus-mt');
    return { engine: 'opus-mt' };
  }
}

async function getLlmPipeline(engine: 'qwen-0.5b' | 'qwen-1.5b'): Promise<TextGenerationPipeline> {
  if (llmPipePromise && activeEngine === engine) {
    return llmPipePromise;
  }

  await disposeActivePipelines();
  activeEngine = engine;
  const progressCallback = createProgressTracker();

  llmPipePromise = tryLoadLlmEngine(engine, progressCallback).catch((err) => {
    llmPipePromise = null;
    activeEngine = null;
    throw err;
  });

  return llmPipePromise;
}

function finalizeVietnameseCandidate(
  raw: string,
  options: { rejectForeign?: boolean } = {},
): string | null {
  if (!raw || (options.rejectForeign && containsForeignScript(raw))) {
    return null;
  }

  const cleaned = stripCaptionArtifacts(raw, { stripForeign: true });
  if (!cleaned || hasExcessiveRepetition(cleaned)) {
    return null;
  }

  const deduped = cleaned.replace(/(\b[\p{L}\p{N}]+\b[.,!?]*)(?:\s+\1){2,}/giu, '$1').trim();
  if (!deduped) return null;

  return deduped.charAt(0).toUpperCase() + deduped.slice(1);
}

async function runSentenceTranslator(
  translator: TranslationPipeline,
  inputs: string[],
  options: Record<string, unknown>,
  numBeams = 1,
): Promise<Array<{ translation_text?: string }>> {
  if (numBeams <= 1) {
    return (await translator(inputs, options)) as Array<{ translation_text?: string }>;
  }
  try {
    return (await translator(inputs, {
      ...options,
      num_beams: numBeams,
    })) as Array<{ translation_text?: string }>;
  } catch {
    return (await translator(inputs, options)) as Array<{ translation_text?: string }>;
  }
}

async function translateLinesWithOpusRetry(
  opus: TranslationPipeline,
  englishLines: string[],
): Promise<string[]> {
  if (englishLines.length === 0) return [];
  const callOptions = {
    no_repeat_ngram_size: 3,
    repetition_penalty: 1.25,
    max_new_tokens: 112,
  };
  const firstPass = await runSentenceTranslator(opus, englishLines, callOptions, 1);
  const results = new Array<string>(englishLines.length);
  const retryIndices: number[] = [];

  for (let i = 0; i < englishLines.length; i++) {
    const cleaned = finalizeVietnameseCandidate(firstPass[i]?.translation_text ?? '');
    if (cleaned && !isLikelyUntranslatedEnglish(cleaned, englishLines[i])) {
      results[i] = cleaned;
    } else {
      retryIndices.push(i);
    }
  }

  if (retryIndices.length > 0) {
    // Lowercasing noisy/all-caps short English cues + beam 2 often prevents MarianMT from echoing English.
    const retryInputs = retryIndices.map((idx) => {
      const src = stripCaptionArtifacts(englishLines[idx], { stripForeign: true });
      return src.length > 1 ? src.charAt(0).toUpperCase() + src.slice(1).toLowerCase() : src;
    });
    const secondPass = await runSentenceTranslator(opus, retryInputs, callOptions, 2);
    for (let k = 0; k < retryIndices.length; k++) {
      const targetIdx = retryIndices[k];
      const cleanedRetry = finalizeVietnameseCandidate(secondPass[k]?.translation_text ?? '');
      if (cleanedRetry && !isLikelyUntranslatedEnglish(cleanedRetry, englishLines[targetIdx])) {
        results[targetIdx] = cleanedRetry;
      } else {
        const cleanedFirst = finalizeVietnameseCandidate(firstPass[targetIdx]?.translation_text ?? '');
        results[targetIdx] = cleanedFirst ?? englishLines[targetIdx];
      }
    }
  }

  return results;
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
          max_new_tokens: 112,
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
  const outputs = await runSentenceTranslator(translator, groupInputs, callOptions);
  if (generation < currentGeneration) {
    return null;
  }

  const results = new Array<string>(texts.length);
  const failedCueIndices: number[] = [];

  for (let gIdx = 0; gIdx < groups.length; gIdx++) {
    const group = groups[gIdx];
    const cleaned = finalizeVietnameseCandidate(outputs[gIdx]?.translation_text ?? '', {
      rejectForeign: true,
    });

    if (!cleaned || isLikelyUntranslatedEnglish(cleaned, group.combinedEn)) {
      for (const idx of group.indices) {
        failedCueIndices.push(idx);
      }
      continue;
    }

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
      failedCueIndices.push(idxA, idxB);
    } else {
      const splitWordIdx = Math.max(
        1,
        Math.min(words.length - 1, Math.round(words.length * ratio)),
      );
      results[idxA] = words.slice(0, splitWordIdx).join(' ');
      results[idxB] = words.slice(splitWordIdx).join(' ');
    }
  }

  // Re-translate any failed or echoed cues individually via OPUS-MT retry.
  if (failedCueIndices.length > 0) {
    if (generation < currentGeneration) return null;
    const opus = engine === 'opus-mt' ? translator : await getOpusFallback();
    const retried = await translateLinesWithOpusRetry(
      opus,
      failedCueIndices.map((idx) => texts[idx]),
    );
    for (let k = 0; k < failedCueIndices.length; k++) {
      results[failedCueIndices[k]] = retried[k];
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

  // Batch 6 cues per prompt to minimize LLM prefill overhead while preserving numbering & token headroom.
  const BATCH_SIZE = 6;
  const output: string[] = [];
  let rollingContext = [...contextBefore].slice(-2);

  for (let offset = 0; offset < texts.length; offset += BATCH_SIZE) {
    if (generation < currentGeneration) {
      return null;
    }
    const batch = texts.slice(offset, offset + BATCH_SIZE);
    const contextBlock =
      rollingContext.length > 0
        ? `Context (do NOT output):\n${rollingContext.map((c) => `- ${c}`).join('\n')}\n\n`
        : '';

    const numberedInput = batch.map((t, idx) => `[${idx + 1}] ${t}`).join('\n');
    const messages: Message[] = [
      {
        role: 'system',
        content:
          'English-to-Vietnamese movie subtitle translator. Translate EVERY line into natural spoken Vietnamese (no English sentences, no Chinese characters, no symbols or notes). Format strictly:\n[1] <Vietnamese>',
      },
      {
        role: 'user',
        content: `${contextBlock}Translate these ${batch.length} lines to Vietnamese:\n${numberedInput}`,
      },
    ];

    const res = await generator(messages, {
      max_new_tokens: Math.min(560, batch.length * 88 + 48),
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
    const validated: Array<string | null> = new Array(batch.length).fill(null);
    const missingIndices: number[] = [];

    for (let i = 0; i < batch.length; i++) {
      const candidate = parsed[i];
      const cleaned = candidate
        ? finalizeVietnameseCandidate(candidate, { rejectForeign: true })
        : null;
      if (cleaned && !isLikelyUntranslatedEnglish(cleaned, batch[i])) {
        validated[i] = cleaned;
      } else {
        missingIndices.push(i);
      }
    }

    // Fallback cleanly via OPUS-MT (+ single-cue retry) for any missed, echoed, or CJK-tainted line.
    let fallbackTranslations: string[] = [];
    if (missingIndices.length > 0) {
      if (generation < currentGeneration) {
        return null;
      }
      const opus = await getOpusFallback();
      fallbackTranslations = await translateLinesWithOpusRetry(
        opus,
        missingIndices.map((idx) => batch[idx]),
      );
    }

    let fbPtr = 0;
    for (let i = 0; i < batch.length; i++) {
      output.push(validated[i] ?? fallbackTranslations[fbPtr++] ?? batch[i]);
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
    const requestedEngine = msg.engine ?? 'opus-mt';
    workChain = workChain.then(async () => {
      try {
        const { engine: loadedEngine } = await loadTranslatorWithFallback(requestedEngine);
        self.postMessage({
          type: 'TRANSLATOR_READY',
          engine: loadedEngine,
          requestedEngine,
          backend: activeTranslatorBackend,
        });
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
    const requestedEngine = msg.engine ?? 'opus-mt';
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

        const { engine: loadedEngine } = await loadTranslatorWithFallback(requestedEngine);
        const translations =
          loadedEngine === 'qwen-0.5b' || loadedEngine === 'qwen-1.5b'
            ? await translateWithContextLlm(
                loadedEngine,
                msg.texts,
                msg.contextBefore ?? [],
                msg.generation,
              )
            : await translateWithSentenceModel(loadedEngine, msg.texts, msg.generation);

        if (translations === null || msg.generation < currentGeneration) {
          self.postMessage({ type: 'TRANSLATE_SKIPPED', jobId: msg.jobId });
          return;
        }

        self.postMessage({
          type: 'TRANSLATOR_READY',
          engine: loadedEngine,
          requestedEngine,
          backend: activeTranslatorBackend,
        });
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
