import type {
  CaptionBeamSize,
  CaptionCue,
  CaptionModelProgress,
  TranslatorEngine,
  WhisperModelPreset,
} from '../types/captions';
import { stripCaptionArtifacts } from '../utils/captionText';
import {
  ensureMlxAsrModelsReady,
  loadMlxAsrConfig,
  stopMlxAsrServer,
  transcribeWithMlxAsr,
  type MlxAsrConfig,
} from './mlxAsrService';
import {
  checkOllamaConnection,
  loadOllamaConfig,
  startOllamaServer,
  stopOllamaServer,
  translateLinesWithOllama,
  type OllamaConfig,
  type TranslationContextPair,
} from './ollamaService';

export type WorkerPriority = 'high' | 'low';
export type CaptionBackend = 'local';

export interface AsrSegment {
  start: number;
  end: number;
  en: string;
}

class CaptionWorkerClient {
  private asrReady = false;
  private translatorReady = false;
  private resolvedOllamaModel: string | null = null;
  private backend: CaptionBackend | null = null;
  private translatorBackend: CaptionBackend | null = null;
  private ollamaConfig: OllamaConfig = loadOllamaConfig();
  private mlxConfig: MlxAsrConfig = loadMlxAsrConfig();
  private shutdownPromise: Promise<void> | null = null;

  private progressListeners = new Set<(progress: CaptionModelProgress | null) => void>();
  private stateListeners = new Set<
    (state: {
      modelsReady: boolean;
      backend: CaptionBackend | null;
      translatorBackend: CaptionBackend | null;
      translatorEngine: TranslatorEngine | null;
    }) => void
  >();
  private cacheListeners = new Set<(videoId: string) => void>();

  setOllamaConfig(config: OllamaConfig): void {
    const changed =
      config.url !== this.ollamaConfig.url || config.model !== this.ollamaConfig.model;
    this.ollamaConfig = { ...config };
    if (changed) {
      this.translatorReady = false;
      this.resolvedOllamaModel = null;
    }
  }

  setMlxAsrConfig(config: MlxAsrConfig): void {
    const changed =
      config.url !== this.mlxConfig.url ||
      config.vocalSeparation !== this.mlxConfig.vocalSeparation;
    this.mlxConfig = { ...config };
    if (changed) {
      this.asrReady = false;
    }
  }

  private notifyProgress(progress: CaptionModelProgress | null): void {
    for (const listener of this.progressListeners) {
      listener(progress);
    }
  }

  private notifyState(progress: CaptionModelProgress | null = null): void {
    const modelsReady = this.asrReady && this.translatorReady;
    this.notifyProgress(progress);
    for (const listener of this.stateListeners) {
      listener({
        modelsReady,
        backend: this.backend,
        translatorBackend: this.translatorBackend,
        translatorEngine: this.translatorReady ? 'ollama' : null,
      });
    }
  }

  private async ensureOllamaReady(signal?: AbortSignal): Promise<string> {
    if (this.shutdownPromise) {
      await this.shutdownPromise;
    }
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    let ollamaStatus = await checkOllamaConnection(this.ollamaConfig);
    if (!ollamaStatus.ok) {
      const startRes = await startOllamaServer(this.ollamaConfig);
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      if (!startRes.ok) {
        throw new Error(startRes.error || 'Không thể tự khởi chạy Ollama Local.');
      }

      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        ollamaStatus = await checkOllamaConnection(this.ollamaConfig);
        if (ollamaStatus.ok) break;
        if (signal?.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
    }

    if (!ollamaStatus.ok || !ollamaStatus.resolvedModel) {
      this.translatorReady = false;
      this.resolvedOllamaModel = null;
      this.translatorBackend = null;
      this.notifyState();
      throw new Error(
        !ollamaStatus.ok
          ? ollamaStatus.error || 'Không thể kết nối Ollama Local sau khi tự khởi chạy.'
          : ollamaStatus.error || 'Chưa có model dịch trong Ollama (chạy: ollama pull gemma3:4b).',
      );
    }

    this.resolvedOllamaModel = ollamaStatus.resolvedModel;
    this.translatorReady = true;
    this.translatorBackend = 'local';
    this.notifyState();
    return ollamaStatus.resolvedModel;
  }

  async initModels(
    _modelPreset: WhisperModelPreset = 'mlx-large-v3',
    _priority: WorkerPriority = 'low',
    _translatorEngine: TranslatorEngine = 'ollama',
    signal?: AbortSignal,
  ): Promise<CaptionBackend | null> {
    if (this.shutdownPromise) {
      await this.shutdownPromise;
    }
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    this.notifyProgress({
      stage: 'asr',
      file: 'mlx-large-v3',
      progress: 0,
      status: 'starting',
    });

    try {
      await ensureMlxAsrModelsReady(this.mlxConfig, signal);
      this.asrReady = true;
      this.backend = 'local';
      this.notifyState({
        stage: 'translator',
        file: 'ollama',
        progress: 0,
        status: 'starting',
      });
    } catch (err) {
      this.asrReady = false;
      this.backend = null;
      this.notifyState(null);
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw err;
      }
      throw err instanceof Error ? err : new Error('Không thể khởi chạy MLX ASR tự động.');
    }

    await this.ensureOllamaReady(signal);
    this.notifyState(null);
    return 'local';
  }

  async shutdownServices(): Promise<void> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }

    this.shutdownPromise = (async () => {
      await Promise.allSettled([
        stopMlxAsrServer(this.mlxConfig),
        stopOllamaServer(this.ollamaConfig),
      ]);
      this.asrReady = false;
      this.translatorReady = false;
      this.resolvedOllamaModel = null;
      this.backend = null;
      this.translatorBackend = null;
      this.notifyState(null);
    })().finally(() => {
      this.shutdownPromise = null;
    });

    return this.shutdownPromise;
  }

  isReady(
    _modelPreset: WhisperModelPreset = 'mlx-large-v3',
    _translatorEngine: TranslatorEngine = 'ollama',
  ): boolean {
    return this.asrReady && this.translatorReady;
  }

  getBackend(): CaptionBackend | null {
    return this.backend;
  }

  getTranslatorBackend(): CaptionBackend | null {
    return this.translatorBackend;
  }

  async transcribeChunk(options: {
    priority?: WorkerPriority;
    modelPreset?: WhisperModelPreset;
    numBeams?: CaptionBeamSize;
    chunkStartSec: number;
    chunkEndSec: number;
    allowSmartSplit?: boolean;
    videoId?: string;
    audio: Float32Array;
    signal?: AbortSignal;
  }): Promise<{
    segments: AsrSegment[];
    effectiveEndSec: number;
    backend: CaptionBackend | null;
  }> {
    if (options.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    const res = await transcribeWithMlxAsr({
      config: this.mlxConfig,
      audio: options.audio,
      chunkStartSec: options.chunkStartSec,
      chunkEndSec: options.chunkEndSec,
      videoId: options.videoId,
      signal: options.signal,
    });

    this.asrReady = true;
    this.backend = 'local';

    return {
      segments: res.segments,
      effectiveEndSec: options.chunkEndSec,
      backend: 'local',
    };
  }

  async translateSegments(options: {
    priority?: WorkerPriority;
    translatorEngine?: TranslatorEngine;
    chunkStartSec: number;
    segments: AsrSegment[];
    contextBefore?: string[];
    contextPairs?: TranslationContextPair[];
    signal?: AbortSignal;
  }): Promise<CaptionCue[]> {
    if (options.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (options.segments.length === 0) {
      return [];
    }

    let model = this.resolvedOllamaModel;
    if (!model) {
      model = await this.ensureOllamaReady(options.signal);
    }

    const texts = options.segments.map((s) => s.en);
    const translations = await translateLinesWithOllama({
      config: this.ollamaConfig,
      model,
      texts,
      contextBefore: options.contextBefore,
      contextPairs: options.contextPairs,
      signal: options.signal,
    });

    return options.segments.map((seg, idx) => {
      // Preserve non-Latin source scripts (Japanese, Korean, Chinese, etc.) for multilingual ASR.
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

  cancelLowPriority(): void {
    // Active fetches respect AbortSignal passed from useFolderCaptionPreloader.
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
