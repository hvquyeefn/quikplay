import {
  env,
  pipeline,
  type ProgressInfo,
  type TranslationPipeline,
} from '@huggingface/transformers';
import type { CaptionModelProgress } from '../types/captions';

env.allowLocalModels = false;

const TRANSLATOR_MODEL_ID = 'Xenova/opus-mt-en-vi';

interface InitMessage {
  type: 'INIT';
}

interface TranslateMessage {
  type: 'TRANSLATE';
  jobId: number;
  generation: number;
  texts: string[];
}

interface CancelMessage {
  type: 'CANCEL';
  generation: number;
}

type TranslationInboundMessage = InitMessage | TranslateMessage | CancelMessage;

let currentGeneration = 0;
let translatorPipelinePromise: Promise<TranslationPipeline> | null = null;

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

async function getTranslatorPipeline(): Promise<TranslationPipeline> {
  if (translatorPipelinePromise) {
    return translatorPipelinePromise;
  }

  const progressCallback = createProgressTracker();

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

function hasExcessiveRepetition(text: string): boolean {
  if (/\b(\w+)(?:\s+\1\b){3,}/i.test(text)) return true;
  if (/([^\s]{2,12})(?:\s*\1){3,}/i.test(text)) return true;
  return false;
}

function cleanTranslatedText(raw: string, fallbackEn: string): string {
  const cleaned = raw
    .replace(/[♪♫🎵]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\-–—\s]+/, '')
    .trim();
  if (!cleaned) return fallbackEn;
  if (hasExcessiveRepetition(cleaned)) return fallbackEn;
  const deduped = cleaned.replace(/(\b[\p{L}\p{N}]+\b[.,!?]*)(?:\s+\1){2,}/giu, '$1').trim();
  return deduped || fallbackEn;
}

let workChain: Promise<void> = Promise.resolve();

self.addEventListener('message', (event: MessageEvent<TranslationInboundMessage>) => {
  const msg = event.data;

  if (msg.type === 'CANCEL') {
    currentGeneration = Math.max(currentGeneration, msg.generation);
    return;
  }

  if (msg.type === 'INIT') {
    workChain = workChain.then(async () => {
      try {
        await getTranslatorPipeline();
        self.postMessage({ type: 'TRANSLATOR_READY' });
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
    workChain = workChain.then(async () => {
      if (msg.generation < currentGeneration) {
        self.postMessage({ type: 'TRANSLATE_SKIPPED', jobId: msg.jobId });
        return;
      }

      try {
        const translator = await getTranslatorPipeline();
        if (msg.generation < currentGeneration) {
          self.postMessage({ type: 'TRANSLATE_SKIPPED', jobId: msg.jobId });
          return;
        }

        self.postMessage({ type: 'TRANSLATOR_READY' });

        if (msg.texts.length === 0) {
          self.postMessage({
            type: 'TRANSLATE_RESULT',
            jobId: msg.jobId,
            translations: [],
          });
          return;
        }

        const outputs = await translator(msg.texts, {
          no_repeat_ngram_size: 3,
          repetition_penalty: 1.25,
          max_new_tokens: 96,
        });

        const translations = msg.texts.map((src, idx) =>
          cleanTranslatedText(outputs[idx]?.translation_text ?? '', src),
        );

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
