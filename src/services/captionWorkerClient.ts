import type {
  CaptionBeamSize,
  CaptionCue,
  CaptionModelProgress,
  CaptionWindow,
  TranslatorEngine,
  WhisperModelPreset,
} from '../types/captions';
import { stripCaptionArtifacts } from '../utils/captionText';
import type { AsrSegment } from '../workers/captionWorker';
import {
  ensureMlxAsrModelsReady,
  loadMlxAsrConfig,
  transcribeWithMlxAsr,
  type MlxAsrConfig,
} from './mlxAsrService';
import { loadOllamaConfig, type OllamaConfig } from './ollamaService';

export type CaptionBackend = 'webgpu' | 'wasm' | 'local';

export type WorkerPriority = 'high' | 'low';

interface AsrOutboundMessage {
  type: 'MODEL_PROGRESS' | 'ASR_READY' | 'ASR_RESULT' | 'CHUNK_SKIPPED' | 'CHUNK_ERROR' | 'ERROR';
  data?: CaptionModelProgress;
  backend?: 'webgpu' | 'wasm';
  jobId?: number;
  generation?: number;
  window?: CaptionWindow;
  segments?: AsrSegment[];
  error?: string;
}

interface TranslatorOutboundMessage {
  type: 'MODEL_PROGRESS' | 'TRANSLATOR_READY' | 'TRANSLATE_RESULT' | 'TRANSLATE_SKIPPED' | 'TRANSLATE_ERROR' | 'ERROR';
  data?: CaptionModelProgress;
  engine?: TranslatorEngine;
  requestedEngine?: TranslatorEngine;
  backend?: 'webgpu' | 'wasm' | 'local';
  jobId?: number;
  translations?: string[];
  error?: string;
}

interface QueuedAsrInitTask {
  kind: 'init';
  priority: WorkerPriority;
  modelPreset: WhisperModelPreset;
  resolve: (backend: CaptionBackend | null) => void;
  reject: (err: Error) => void;
}

interface QueuedAsrChunkTask {
  kind: 'chunk';
  priority: WorkerPriority;
  modelPreset: WhisperModelPreset;
  numBeams?: CaptionBeamSize;
  chunkStartSec: number;
  chunkEndSec: number;
  allowSmartSplit?: boolean;
  audio: Float32Array;
  signal?: AbortSignal;
  aborted?: boolean;
  cleanupAbort?: () => void;
  resolve: (result: {
    segments: AsrSegment[];
    effectiveEndSec: number;
    backend: CaptionBackend | null;
  }) => void;
  reject: (err: Error) => void;
}

type QueuedAsrTask = QueuedAsrInitTask | QueuedAsrChunkTask;

interface QueuedTranslatorInitTask {
  kind: 'init';
  priority: WorkerPriority;
  engine: TranslatorEngine;
  resolve: () => void;
  reject: (err: Error) => void;
}

interface QueuedTranslateTask {
  kind: 'translate';
  priority: WorkerPriority;
  engine: TranslatorEngine;
  texts: string[];
  contextBefore?: string[];
  contextPairs?: Array<{ en: string; vi: string }>;
  signal?: AbortSignal;
  aborted?: boolean;
  cleanupAbort?: () => void;
  resolve: (translations: string[]) => void;
  reject: (err: Error) => void;
}

type QueuedTranslatorTask = QueuedTranslatorInitTask | QueuedTranslateTask;

function insertByPriority<T extends { priority: WorkerPriority }>(queue: T[], task: T): void {
  if (task.priority === 'high') {
    const firstLow = queue.findIndex((t) => t.priority === 'low');
    if (firstLow === -1) {
      queue.push(task);
    } else {
      queue.splice(firstLow, 0, task);
    }
  } else {
    queue.push(task);
  }
}

class CaptionWorkerClient {
  private asrWorker: Worker | null = null;
  private translatorWorker: Worker | null = null;

  private asrQueue: QueuedAsrTask[] = [];
  private activeAsrTask: QueuedAsrTask | null = null;
  private activeAsrJobId: number | null = null;
  private nextAsrJobId = 1;
  private asrGeneration = 1;

  private translatorQueue: QueuedTranslatorTask[] = [];
  private activeTranslatorTask: QueuedTranslatorTask | null = null;
  private activeTranslatorJobId: number | null = null;
  private nextTranslatorJobId = 1;
  private translatorGeneration = 1;

  private loadedPreset: WhisperModelPreset | null = null;
  private loadedTranslatorEngine: TranslatorEngine | null = null;
  private fallbackTranslatorEngines = new Map<TranslatorEngine, TranslatorEngine>();
  private asrReady = false;
  private translatorReady = false;
  private backend: CaptionBackend | null = null;
  private translatorBackend: CaptionBackend | null = null;
  private ollamaConfig: OllamaConfig = loadOllamaConfig();
  private mlxConfig: MlxAsrConfig = loadMlxAsrConfig();

  private progressListeners = new Set<(progress: CaptionModelProgress | null) => void>();
  private stateListeners = new Set<
    (state: {
      modelsReady: boolean;
      backend: CaptionBackend | null;
      translatorBackend: CaptionBackend | null;
      translatorEngine: TranslatorEngine | null;
    }) => void
  >();

  setOllamaConfig(config: OllamaConfig): void {
    const changed =
      config.url !== this.ollamaConfig.url || config.model !== this.ollamaConfig.model;
    this.ollamaConfig = { ...config };
    if (changed && this.loadedTranslatorEngine === 'ollama') {
      this.translatorReady = false;
    }
  }

  setMlxAsrConfig(config: MlxAsrConfig): void {
    this.mlxConfig = { ...config };
  }
  private cacheListeners = new Set<(videoId: string) => void>();

  private getAsrWorker(): Worker {
    if (!this.asrWorker) {
      this.asrWorker = new Worker(new URL('../workers/captionWorker.ts', import.meta.url), {
        type: 'module',
      });
      this.asrWorker.addEventListener('message', this.handleAsrMessage);
    }
    return this.asrWorker;
  }

  private getTranslatorWorker(): Worker {
    if (!this.translatorWorker) {
      this.translatorWorker = new Worker(
        new URL('../workers/translationWorker.ts', import.meta.url),
        { type: 'module' },
      );
      this.translatorWorker.addEventListener('message', this.handleTranslatorMessage);
    }
    return this.translatorWorker;
  }

  private notifyState(): void {
    const modelsReady = this.asrReady && this.translatorReady;
    if (modelsReady) {
      for (const listener of this.progressListeners) {
        listener(null);
      }
    }
    for (const listener of this.stateListeners) {
      listener({
        modelsReady,
        backend: this.backend,
        translatorBackend: this.translatorBackend,
        translatorEngine: this.loadedTranslatorEngine,
      });
    }
  }

  private handleAsrMessage = (event: MessageEvent<AsrOutboundMessage>) => {
    const msg = event.data;

    if (msg.type === 'MODEL_PROGRESS' && msg.data) {
      for (const listener of this.progressListeners) {
        listener(msg.data);
      }
      return;
    }

    if (msg.type === 'ASR_READY') {
      this.asrReady = true;
      if (msg.backend) this.backend = msg.backend;
      this.notifyState();
      if (this.activeAsrTask?.kind === 'init') {
        const done = this.activeAsrTask;
        this.activeAsrTask = null;
        done.resolve(this.backend);
        this.pumpAsrQueue();
      }
      return;
    }

    if (msg.type === 'ERROR') {
      this.asrReady = false;
      this.loadedPreset = null;
      const err = new Error(msg.error || 'Failed to load Whisper ASR model.');
      if (this.activeAsrTask) {
        const failed = this.activeAsrTask;
        this.activeAsrTask = null;
        this.activeAsrJobId = null;
        failed.reject(err);
      }
      this.pumpAsrQueue();
      return;
    }

    if (
      (msg.type === 'ASR_RESULT' || msg.type === 'CHUNK_SKIPPED' || msg.type === 'CHUNK_ERROR') &&
      typeof msg.jobId === 'number' &&
      msg.jobId === this.activeAsrJobId
    ) {
      const task = this.activeAsrTask;
      this.activeAsrTask = null;
      this.activeAsrJobId = null;

      if (task?.kind === 'chunk') {
        task.cleanupAbort?.();
        if (!task.aborted) {
          if (msg.type === 'ASR_RESULT') {
            task.resolve({
              segments: msg.segments ?? [],
              effectiveEndSec: msg.window?.end ?? task.chunkEndSec,
              backend: this.backend,
            });
          } else if (msg.type === 'CHUNK_SKIPPED') {
            task.aborted = true;
            task.reject(new DOMException('Aborted', 'AbortError'));
          } else {
            task.reject(new Error(msg.error || 'Caption transcription failed.'));
          }
        }
      }
      this.pumpAsrQueue();
    }
  };

  private handleTranslatorMessage = (event: MessageEvent<TranslatorOutboundMessage>) => {
    const msg = event.data;

    if (msg.type === 'MODEL_PROGRESS' && msg.data) {
      for (const listener of this.progressListeners) {
        listener(msg.data);
      }
      return;
    }

    if (msg.type === 'TRANSLATOR_READY') {
      this.translatorReady = true;
      if (msg.engine) {
        this.loadedTranslatorEngine = msg.engine;
        if (msg.requestedEngine && msg.requestedEngine !== msg.engine) {
          this.fallbackTranslatorEngines.set(msg.requestedEngine, msg.engine);
        }
      }
      if (msg.backend) this.translatorBackend = msg.backend;
      this.notifyState();
      if (this.activeTranslatorTask?.kind === 'init') {
        const done = this.activeTranslatorTask;
        this.activeTranslatorTask = null;
        done.resolve();
        this.pumpTranslatorQueue();
      }
      return;
    }

    if (msg.type === 'ERROR') {
      this.translatorReady = false;
      this.loadedTranslatorEngine = null;
      const err = new Error(msg.error || 'Failed to load EN→VI translator.');
      if (this.activeTranslatorTask) {
        const failed = this.activeTranslatorTask;
        this.activeTranslatorTask = null;
        this.activeTranslatorJobId = null;
        failed.reject(err);
      }
      this.pumpTranslatorQueue();
      return;
    }

    if (
      (msg.type === 'TRANSLATE_RESULT' ||
        msg.type === 'TRANSLATE_SKIPPED' ||
        msg.type === 'TRANSLATE_ERROR') &&
      typeof msg.jobId === 'number' &&
      msg.jobId === this.activeTranslatorJobId
    ) {
      const task = this.activeTranslatorTask;
      this.activeTranslatorTask = null;
      this.activeTranslatorJobId = null;

      if (task?.kind === 'translate') {
        task.cleanupAbort?.();
        if (!task.aborted) {
          if (msg.type === 'TRANSLATE_RESULT') {
            task.resolve(msg.translations ?? []);
          } else if (msg.type === 'TRANSLATE_SKIPPED') {
            task.aborted = true;
            task.reject(new DOMException('Aborted', 'AbortError'));
          } else {
            task.reject(new Error(msg.error || 'Translation failed.'));
          }
        }
      }
      this.pumpTranslatorQueue();
    }
  };

  private pumpAsrQueue(): void {
    if (this.activeAsrTask) return;

    while (this.asrQueue.length > 0) {
      const next = this.asrQueue.shift()!;
      if (next.kind === 'chunk' && next.signal?.aborted) {
        next.reject(new DOMException('Aborted', 'AbortError'));
        continue;
      }

      if (next.kind === 'init') {
        if (this.asrReady && this.loadedPreset === next.modelPreset) {
          next.resolve(this.backend);
          continue;
        }
        this.activeAsrTask = next;
        this.asrReady = false;
        this.loadedPreset = next.modelPreset;
        this.getAsrWorker().postMessage({
          type: 'INIT',
          modelPreset: next.modelPreset,
        });
        return;
      }

      this.activeAsrTask = next;
      const jobId = this.nextAsrJobId++;
      this.activeAsrJobId = jobId;
      if (this.loadedPreset !== next.modelPreset) {
        this.asrReady = false;
        this.loadedPreset = next.modelPreset;
      }

      this.getAsrWorker().postMessage(
        {
          type: 'PROCESS_CHUNK',
          jobId,
          generation: this.asrGeneration,
          modelPreset: next.modelPreset,
          numBeams: next.numBeams,
          chunkStartSec: next.chunkStartSec,
          chunkEndSec: next.chunkEndSec,
          allowSmartSplit: next.allowSmartSplit,
          audio: next.audio,
        },
        [next.audio.buffer],
      );
      return;
    }
  }

  private pumpTranslatorQueue(): void {
    if (this.activeTranslatorTask) return;

    while (this.translatorQueue.length > 0) {
      const next = this.translatorQueue.shift()!;
      if (next.kind === 'translate' && next.signal?.aborted) {
        next.reject(new DOMException('Aborted', 'AbortError'));
        continue;
      }

      const effectiveEngine = this.resolveTranslatorEngine(next.engine);
      if (next.kind === 'init') {
        if (this.translatorReady && this.loadedTranslatorEngine === effectiveEngine) {
          next.resolve();
          continue;
        }
        this.activeTranslatorTask = next;
        this.translatorReady = false;
        this.loadedTranslatorEngine = effectiveEngine;
        this.getTranslatorWorker().postMessage({
          type: 'INIT',
          engine: effectiveEngine,
          ollamaConfig: this.ollamaConfig,
        });
        return;
      }

      this.activeTranslatorTask = next;
      const jobId = this.nextTranslatorJobId++;
      this.activeTranslatorJobId = jobId;
      if (this.loadedTranslatorEngine !== effectiveEngine) {
        this.translatorReady = false;
        this.loadedTranslatorEngine = effectiveEngine;
      }
      this.getTranslatorWorker().postMessage({
        type: 'TRANSLATE',
        jobId,
        generation: this.translatorGeneration,
        engine: effectiveEngine,
        ollamaConfig: this.ollamaConfig,
        texts: next.texts,
        contextBefore: next.contextBefore,
        contextPairs: next.contextPairs,
      });
      return;
    }
  }

  private resolveTranslatorEngine(engine: TranslatorEngine): TranslatorEngine {
    return this.fallbackTranslatorEngines.get(engine) ?? engine;
  }

  isReady(
    modelPreset: WhisperModelPreset,
    translatorEngine: TranslatorEngine = 'opus-mt',
  ): boolean {
    const effectiveEngine = this.resolveTranslatorEngine(translatorEngine);
    const translatorOk =
      this.translatorReady && this.loadedTranslatorEngine === effectiveEngine;
    return this.asrReady && translatorOk && this.loadedPreset === modelPreset;
  }

  getBackend(): CaptionBackend | null {
    return this.backend;
  }

  getTranslatorBackend(): CaptionBackend | null {
    return this.translatorBackend;
  }

  async initModels(
    modelPreset: WhisperModelPreset,
    priority: WorkerPriority = 'high',
    translatorEngine: TranslatorEngine = 'opus-mt',
  ): Promise<CaptionBackend | null> {
    let resolvedBackend: CaptionBackend | null;

    if (modelPreset === 'mlx-large-v3') {
      try {
        await ensureMlxAsrModelsReady(this.mlxConfig);
      } catch (err) {
        this.asrReady = false;
        this.loadedPreset = null;
        this.backend = null;
        this.notifyState();
        throw err instanceof Error ? err : new Error('Failed to connect to MLX ASR.');
      }
      this.asrReady = true;
      this.loadedPreset = 'mlx-large-v3';
      this.backend = 'local';
      this.notifyState();
      resolvedBackend = 'local';
    } else {
      resolvedBackend =
        this.asrReady && this.loadedPreset === modelPreset
          ? this.backend
          : await new Promise<CaptionBackend | null>((resolve, reject) => {
              insertByPriority(this.asrQueue, {
                kind: 'init',
                priority,
                modelPreset,
                resolve,
                reject,
              });
              this.pumpAsrQueue();
            });
    }

    // Initialize translator after ASR finishes so both heavy ONNX sessions never allocate WASM/WebGPU buffers concurrently.
    const effectiveEngine = this.resolveTranslatorEngine(translatorEngine);
    if (!(this.translatorReady && this.loadedTranslatorEngine === effectiveEngine)) {
      await new Promise<void>((resolve, reject) => {
        insertByPriority(this.translatorQueue, {
          kind: 'init',
          priority,
          engine: effectiveEngine,
          resolve,
          reject,
        });
        this.pumpTranslatorQueue();
      });
    }

    return resolvedBackend;
  }

  async transcribeChunk(options: {
    priority: WorkerPriority;
    modelPreset: WhisperModelPreset;
    numBeams?: CaptionBeamSize;
    chunkStartSec: number;
    chunkEndSec: number;
    allowSmartSplit?: boolean;
    audio: Float32Array;
    signal?: AbortSignal;
  }): Promise<{
    segments: AsrSegment[];
    effectiveEndSec: number;
    backend: CaptionBackend | null;
  }> {
    if (options.signal?.aborted) {
      return Promise.reject(new DOMException('Aborted', 'AbortError'));
    }

    if (options.modelPreset === 'mlx-large-v3') {
      const mlxRes = await transcribeWithMlxAsr({
        config: this.mlxConfig,
        audio: options.audio,
        chunkStartSec: options.chunkStartSec,
        chunkEndSec: options.chunkEndSec,
        signal: options.signal,
      });
      return {
        segments: mlxRes.segments,
        effectiveEndSec: options.chunkEndSec,
        backend: 'local',
      };
    }

    return new Promise((resolve, reject) => {
      const task: QueuedAsrChunkTask = {
        kind: 'chunk',
        priority: options.priority,
        modelPreset: options.modelPreset,
        numBeams: options.numBeams,
        chunkStartSec: options.chunkStartSec,
        chunkEndSec: options.chunkEndSec,
        allowSmartSplit: options.allowSmartSplit,
        audio: options.audio,
        signal: options.signal,
        resolve,
        reject,
      };

      if (options.signal) {
        const onAbort = () => {
          if (task.aborted) return;
          task.aborted = true;
          task.cleanupAbort?.();

          const queuedIdx = this.asrQueue.indexOf(task);
          if (queuedIdx >= 0) {
            this.asrQueue.splice(queuedIdx, 1);
          } else if (this.activeAsrTask === task) {
            this.asrGeneration += 1;
            this.asrWorker?.postMessage({ type: 'CANCEL', generation: this.asrGeneration });
          }

          reject(new DOMException('Aborted', 'AbortError'));
        };

        options.signal.addEventListener('abort', onAbort, { once: true });
        task.cleanupAbort = () => {
          options.signal?.removeEventListener('abort', onAbort);
        };
      }

      insertByPriority(this.asrQueue, task);
      this.pumpAsrQueue();
    });
  }

  async translateSegments(options: {
    priority: WorkerPriority;
    translatorEngine?: TranslatorEngine;
    chunkStartSec: number;
    segments: AsrSegment[];
    contextBefore?: string[];
    contextPairs?: Array<{ en: string; vi: string }>;
    signal?: AbortSignal;
  }): Promise<CaptionCue[]> {
    if (options.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (options.segments.length === 0) {
      return [];
    }

    const engine = options.translatorEngine ?? 'opus-mt';
    const texts = options.segments.map((s) => s.en);

    const translations = await new Promise<string[]>((resolve, reject) => {
      const task: QueuedTranslateTask = {
        kind: 'translate',
        priority: options.priority,
        engine,
        texts,
        contextBefore: options.contextBefore,
        contextPairs: options.contextPairs,
        signal: options.signal,
        resolve,
        reject,
      };

      if (options.signal) {
        const onAbort = () => {
          if (task.aborted) return;
          task.aborted = true;
          task.cleanupAbort?.();

          const queuedIdx = this.translatorQueue.indexOf(task);
          if (queuedIdx >= 0) {
            this.translatorQueue.splice(queuedIdx, 1);
          } else if (this.activeTranslatorTask === task) {
            this.translatorGeneration += 1;
            this.translatorWorker?.postMessage({
              type: 'CANCEL',
              generation: this.translatorGeneration,
            });
          }

          reject(new DOMException('Aborted', 'AbortError'));
        };

        options.signal.addEventListener('abort', onAbort, { once: true });
        task.cleanupAbort = () => {
          options.signal?.removeEventListener('abort', onAbort);
        };
      }

      insertByPriority(this.translatorQueue, task);
      this.pumpTranslatorQueue();
    });

    return options.segments.map((seg, idx) => {
      // Preserve non-Latin characters in source transcript (Japanese, Korean, Chinese, etc.) for multilingual ASR.
      const cleanEn = stripCaptionArtifacts(seg.en, { stripForeign: false }) || seg.en;
      const cleanVi =
        stripCaptionArtifacts(translations[idx] ?? '', { stripForeign: true }) || cleanEn;
      return {
        id: `${options.chunkStartSec.toFixed(2)}-${idx}-${seg.start.toFixed(2)}`,
        start: seg.start,
        end: seg.end,
        en: cleanEn,
        vi: cleanVi,
      };
    });
  }

  async processChunk(options: {
    priority: WorkerPriority;
    modelPreset: WhisperModelPreset;
    numBeams?: CaptionBeamSize;
    translatorEngine?: TranslatorEngine;
    chunkStartSec: number;
    chunkEndSec: number;
    audio: Float32Array;
    contextBefore?: string[];
    signal?: AbortSignal;
  }): Promise<{ cues: CaptionCue[]; backend: CaptionBackend | null }> {
    const asr = await this.transcribeChunk(options);
    const cues = await this.translateSegments({
      priority: options.priority,
      translatorEngine: options.translatorEngine,
      chunkStartSec: options.chunkStartSec,
      segments: asr.segments,
      contextBefore: options.contextBefore,
      signal: options.signal,
    });
    return { cues, backend: asr.backend };
  }

  cancelLowPriority(): void {
    const remainingAsr: QueuedAsrTask[] = [];
    for (const task of this.asrQueue) {
      if (task.priority === 'low') {
        if (task.kind === 'chunk') {
          task.aborted = true;
          task.cleanupAbort?.();
        }
        task.reject(new DOMException('Aborted', 'AbortError'));
      } else {
        remainingAsr.push(task);
      }
    }
    this.asrQueue = remainingAsr;

    if (this.activeAsrTask?.kind === 'chunk' && this.activeAsrTask.priority === 'low' && !this.activeAsrTask.aborted) {
      this.activeAsrTask.aborted = true;
      this.activeAsrTask.cleanupAbort?.();
      this.asrGeneration += 1;
      this.asrWorker?.postMessage({ type: 'CANCEL', generation: this.asrGeneration });
      this.activeAsrTask.reject(new DOMException('Aborted', 'AbortError'));
    }

    const remainingTranslator: QueuedTranslatorTask[] = [];
    for (const task of this.translatorQueue) {
      if (task.priority === 'low') {
        if (task.kind === 'translate') {
          task.aborted = true;
          task.cleanupAbort?.();
        }
        task.reject(new DOMException('Aborted', 'AbortError'));
      } else {
        remainingTranslator.push(task);
      }
    }
    this.translatorQueue = remainingTranslator;

    if (
      this.activeTranslatorTask?.kind === 'translate' &&
      this.activeTranslatorTask.priority === 'low' &&
      !this.activeTranslatorTask.aborted
    ) {
      this.activeTranslatorTask.aborted = true;
      this.activeTranslatorTask.cleanupAbort?.();
      this.translatorGeneration += 1;
      this.translatorWorker?.postMessage({
        type: 'CANCEL',
        generation: this.translatorGeneration,
      });
      this.activeTranslatorTask.reject(new DOMException('Aborted', 'AbortError'));
    }
  }

  subscribeProgress(listener: (progress: CaptionModelProgress | null) => void): () => void {
    this.progressListeners.add(listener);
    return () => {
      this.progressListeners.delete(listener);
    };
  }

  subscribeState(
    listener: (state: {
      modelsReady: boolean;
      backend: CaptionBackend | null;
      translatorBackend: CaptionBackend | null;
      translatorEngine: TranslatorEngine | null;
    }) => void,
  ): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  emitCacheUpdated(videoId: string): void {
    for (const listener of this.cacheListeners) {
      listener(videoId);
    }
  }

  subscribeCacheUpdated(listener: (videoId: string) => void): () => void {
    this.cacheListeners.add(listener);
    return () => {
      this.cacheListeners.delete(listener);
    };
  }
}

export const captionWorkerClient = new CaptionWorkerClient();
