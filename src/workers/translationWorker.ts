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
  chatWithOllama,
  checkOllamaConnection,
  DEFAULT_OLLAMA_CONFIG,
  type OllamaConfig,
} from '../services/ollamaService';
import {
  containsForeignScript,
  hasExcessiveRepetition,
  isLikelyUntranslatedEnglish,
  parseNumberedTranslations,
  stripCaptionArtifacts,
} from '../utils/captionText';

env.allowLocalModels = false;

type LocalBrowserLlmEngine = 'qwen-0.5b' | 'qwen-1.5b' | 'gemma-3-1b';

const MODEL_IDS: Record<Exclude<TranslatorEngine, 'ollama'>, string> = {
  'opus-mt': 'Xenova/opus-mt-en-vi',
  'nllb-600m': 'Xenova/nllb-200-distilled-600M',
  'qwen-0.5b': 'onnx-community/Qwen2.5-0.5B-Instruct',
  'qwen-1.5b': 'onnx-community/Qwen2.5-1.5B-Instruct',
  'gemma-3-1b': 'onnx-community/gemma-3-1b-it-ONNX',
};

interface ContextPair {
  en: string;
  vi: string;
}

interface InitMessage {
  type: 'INIT';
  engine?: TranslatorEngine;
  ollamaConfig?: OllamaConfig;
}

interface TranslateMessage {
  type: 'TRANSLATE';
  jobId: number;
  generation: number;
  engine?: TranslatorEngine;
  ollamaConfig?: OllamaConfig;
  texts: string[];
  contextBefore?: string[];
  contextPairs?: ContextPair[];
}

interface CancelMessage {
  type: 'CANCEL';
  generation: number;
}

type TranslationInboundMessage = InitMessage | TranslateMessage | CancelMessage;

let currentGeneration = 0;
let activeEngine: TranslatorEngine | null = null;
let activeTranslatorBackend: 'webgpu' | 'wasm' | 'local' = 'wasm';
let activeOllamaConfig: OllamaConfig = DEFAULT_OLLAMA_CONFIG;
let resolvedOllamaModel: string | null = null;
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
  engine: LocalBrowserLlmEngine,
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

  // Only attempt WASM q4 for <=1B models (gemma-3-1b q4 is 859 MB, qwen-0.5b q4 is 786 MB); 1.5B q4 overflows WASM32 heap.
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

async function ensureOllamaReady(config?: OllamaConfig): Promise<string> {
  const nextConfig = config ?? activeOllamaConfig;
  const configChanged =
    nextConfig.url !== activeOllamaConfig.url || nextConfig.model !== activeOllamaConfig.model;

  if (resolvedOllamaModel && !configChanged && activeEngine === 'ollama') {
    return resolvedOllamaModel;
  }

  await disposeActivePipelines();
  activeOllamaConfig = nextConfig;
  const status = await checkOllamaConnection(nextConfig);
  if (!status.ok || !status.resolvedModel) {
    resolvedOllamaModel = null;
    activeEngine = null;
    throw new Error(
      !status.ok
        ? 'Ollama đang tắt. Bấm nút Start trong mục Sub Queue → Ollama để khởi chạy.'
        : status.error || 'No translation model found in Ollama.',
    );
  }

  resolvedOllamaModel = status.resolvedModel;
  activeEngine = 'ollama';
  activeTranslatorBackend = 'local';
  return resolvedOllamaModel;
}

async function loadTranslatorWithFallback(
  requestedEngine: TranslatorEngine,
  ollamaConfig?: OllamaConfig,
): Promise<{
  engine: TranslatorEngine;
}> {
  if (requestedEngine === 'ollama') {
    await ensureOllamaReady(ollamaConfig);
    return { engine: 'ollama' };
  }

  const effectiveEngine = resolveRequestedEngine(requestedEngine);
  if (effectiveEngine !== 'qwen-0.5b' && effectiveEngine !== 'qwen-1.5b' && effectiveEngine !== 'gemma-3-1b') {
    await getTranslationPipeline(effectiveEngine as 'opus-mt' | 'nllb-600m');
    return { engine: effectiveEngine };
  }

  try {
    await getLlmPipeline(effectiveEngine);
    return { engine: effectiveEngine };
  } catch {
    // Fall back gracefully on WebGPU/WASM session OOM (std::bad_alloc): 1.5B/1B -> qwen-0.5b -> opus-mt.
    if (effectiveEngine === 'qwen-1.5b' || effectiveEngine === 'gemma-3-1b') {
      try {
        await getLlmPipeline('qwen-0.5b');
        resolvedEngineOverrides.set(effectiveEngine, 'qwen-0.5b');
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

async function getLlmPipeline(engine: LocalBrowserLlmEngine): Promise<TextGenerationPipeline> {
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
  engine: LocalBrowserLlmEngine | 'ollama',
  texts: string[],
  contextBefore: string[],
  contextPairs: ContextPair[],
  ollamaConfig: OllamaConfig | undefined,
  generation: number,
): Promise<string[] | null> {
  let runChat: (
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    maxTokens: number,
  ) => Promise<string>;

  if (engine === 'ollama') {
    const modelName = await ensureOllamaReady(ollamaConfig);
    const activeCfg = ollamaConfig ?? activeOllamaConfig;
    runChat = (messages, maxTokens) =>
      chatWithOllama({
        config: activeCfg,
        model: modelName,
        messages,
        maxTokens,
      });
  } else {
    const generator = await getLlmPipeline(engine);
    runChat = async (messages, maxTokens) => {
      const res = await generator(messages as Message[], {
        max_new_tokens: maxTokens,
        do_sample: false,
        repetition_penalty: 1.15,
      });
      const first = Array.isArray(res) ? res[0] : res;
      const generatedChat = (first as { generated_text?: Message[] | string })?.generated_text;
      const rawContent = Array.isArray(generatedChat)
        ? generatedChat[generatedChat.length - 1]?.content
        : generatedChat;
      return typeof rawContent === 'string' ? rawContent : '';
    };
  }

  if (generation < currentGeneration) {
    return null;
  }

  // Batch 4 cues for browser SLMs (or 6 for larger Ollama models) to keep numbering exact & prevent skipped lines.
  const BATCH_SIZE = engine === 'ollama' ? 6 : 4;
  const output: string[] = [];
  let rollingPairs: ContextPair[] =
    contextPairs.length > 0
      ? contextPairs.slice(-3)
      : contextBefore.slice(-3).map((en) => ({ en, vi: '' }));

  const SYSTEM_PROMPT =
    'You are a professional multilingual movie subtitle translator translating spoken dialogue (English, Japanese, Korean, Chinese, European, etc.) into Vietnamese.\n' +
    'Rules:\n' +
    '1. Translate EVERY line into natural, conversational spoken Vietnamese matching dialogue pronouns (anh/em, tôi/bạn, ông/bà, etc.) from context. If a line is already Vietnamese, refine/keep it natural.\n' +
    '2. Output ONLY numbered Vietnamese lines matching input indices. NO foreign/English leftovers, NO Chinese/Japanese characters, NO notes, NO parentheses added, NO extra symbols.\n' +
    'Example:\n' +
    'Input:\n[1] Come on, we have to leave now.\n[2] Are you serious?\n' +
    'Output:\n[1] Nhanh lên, chúng ta phải đi ngay bây giờ.\n[2] Anh nói thật đấy à?';

  for (let offset = 0; offset < texts.length; offset += BATCH_SIZE) {
    if (generation < currentGeneration) {
      return null;
    }
    const batch = texts.slice(offset, offset + BATCH_SIZE);
    const contextBlock =
      rollingPairs.length > 0
        ? `Previous dialogue (for pronoun & tone continuity only, do NOT output):\n${rollingPairs
            .map((p) => (p.vi ? `- "${p.en}" => "${p.vi}"` : `- "${p.en}"`))
            .join('\n')}\n\n`
        : '';

    const numberedInput = batch.map((t, idx) => `[${idx + 1}] ${t}`).join('\n');
    const assistantText = await runChat(
      [
        { role: 'system', content: SYSTEM_PROMPT },
        {
          role: 'user',
          content: `${contextBlock}Translate these ${batch.length} lines to Vietnamese:\n${numberedInput}`,
        },
      ],
      Math.min(540, batch.length * 92 + 56),
    );
    if (generation < currentGeneration) {
      return null;
    }

    const parsed = parseNumberedTranslations(assistantText, batch.length);
    const validated: Array<string | null> = new Array(batch.length).fill(null);
    const retryIndices: number[] = [];

    for (let i = 0; i < batch.length; i++) {
      const candidate = parsed[i];
      const cleaned = candidate
        ? finalizeVietnameseCandidate(candidate, { rejectForeign: true })
        : null;
      if (cleaned && !isLikelyUntranslatedEnglish(cleaned, batch[i])) {
        validated[i] = cleaned;
      } else {
        retryIndices.push(i);
      }
    }

    // Retry any rejected/skipped cue 1-by-1 with the same LLM before falling back to OPUS-MT.
    const stillMissingIndices: number[] = [];
    for (const idx of retryIndices) {
      if (generation < currentGeneration) return null;
      try {
        const singleReply = await runChat(
          [
            {
              role: 'system',
              content:
                'Translate this single movie subtitle line (any source language) into natural spoken Vietnamese. Output ONLY the Vietnamese translation, nothing else.',
            },
            {
              role: 'user',
              content: batch[idx],
            },
          ],
          110,
        );
        const singleCleaned = finalizeVietnameseCandidate(singleReply, { rejectForeign: true });
        if (singleCleaned && !isLikelyUntranslatedEnglish(singleCleaned, batch[idx])) {
          validated[idx] = singleCleaned;
          continue;
        }
      } catch {
        // Fall through to OPUS-MT fallback below.
      }
      stillMissingIndices.push(idx);
    }

    // Final safety fallback via OPUS-MT only for cues that failed even 1-by-1 LLM translation.
    let fallbackTranslations: string[] = [];
    if (stillMissingIndices.length > 0) {
      if (generation < currentGeneration) {
        return null;
      }
      const opus = await getOpusFallback();
      fallbackTranslations = await translateLinesWithOpusRetry(
        opus,
        stillMissingIndices.map((idx) => batch[idx]),
      );
    }

    let fbPtr = 0;
    const batchPairs: ContextPair[] = [];
    for (let i = 0; i < batch.length; i++) {
      const resolvedVi = validated[i] ?? fallbackTranslations[fbPtr++] ?? batch[i];
      output.push(resolvedVi);
      batchPairs.push({ en: batch[i], vi: resolvedVi });
    }

    rollingPairs = [...rollingPairs, ...batchPairs].slice(-3);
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
        const { engine: loadedEngine } = await loadTranslatorWithFallback(
          requestedEngine,
          msg.ollamaConfig,
        );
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

        const { engine: loadedEngine } = await loadTranslatorWithFallback(
          requestedEngine,
          msg.ollamaConfig,
        );
        const translations =
          loadedEngine === 'qwen-0.5b' ||
          loadedEngine === 'qwen-1.5b' ||
          loadedEngine === 'gemma-3-1b' ||
          loadedEngine === 'ollama'
            ? await translateWithContextLlm(
                loadedEngine,
                msg.texts,
                msg.contextBefore ?? [],
                msg.contextPairs ?? [],
                msg.ollamaConfig,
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
