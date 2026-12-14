import type {
  CaptionCue,
  CaptionModelProgress,
  CaptionWindow,
  WhisperModelPreset,
} from '../types/captions';

export type WorkerPriority = 'high' | 'low';

interface WorkerOutboundMessage {
  type: 'MODEL_PROGRESS' | 'MODELS_READY' | 'CHUNK_RESULT' | 'CHUNK_SKIPPED' | 'CHUNK_ERROR' | 'ERROR';
  data?: CaptionModelProgress;
  backend?: 'webgpu' | 'wasm';
  jobId?: number;
  generation?: number;
  window?: CaptionWindow;
  cues?: CaptionCue[];
  error?: string;
}

interface QueuedInitTask {
  kind: 'init';
  priority: WorkerPriority;
  modelPreset: WhisperModelPreset;
  resolve: (backend: 'webgpu' | 'wasm' | null) => void;
  reject: (err: Error) => void;
}

interface QueuedChunkTask {
  kind: 'chunk';
  priority: WorkerPriority;
  modelPreset: WhisperModelPreset;
  chunkStartSec: number;
  chunkEndSec: number;
  audio: Float32Array;
  signal?: AbortSignal;
  resolve: (result: { cues: CaptionCue[]; backend: 'webgpu' | 'wasm' | null }) => void;
  reject: (err: Error) => void;
}

type QueuedTask = QueuedInitTask | QueuedChunkTask;

class CaptionWorkerClient {
  private worker: Worker | null = null;
  private queue: QueuedTask[] = [];
  private activeTask: QueuedTask | null = null;
  private activeJobId: number | null = null;
  private nextJobId = 1;
  private generation = 1;

  private loadedPreset: WhisperModelPreset | null = null;
  private modelsReady = false;
  private backend: 'webgpu' | 'wasm' | null = null;

  private progressListeners = new Set<(progress: CaptionModelProgress | null) => void>();
  private stateListeners = new Set<
    (state: { modelsReady: boolean; backend: 'webgpu' | 'wasm' | null }) => void
  >();
  private cacheListeners = new Set<(videoId: string) => void>();

  private getWorker(): Worker {
    if (!this.worker) {
      this.worker = new Worker(new URL('../workers/captionWorker.ts', import.meta.url), {
        type: 'module',
      });
      this.worker.addEventListener('message', this.handleWorkerMessage);
    }
    return this.worker;
  }

  private handleWorkerMessage = (event: MessageEvent<WorkerOutboundMessage>) => {
    const msg = event.data;

    if (msg.type === 'MODEL_PROGRESS' && msg.data) {
      for (const listener of this.progressListeners) {
        listener(msg.data);
      }
      return;
    }

    if (msg.type === 'MODELS_READY') {
      this.modelsReady = true;
      if (msg.backend) this.backend = msg.backend;
      for (const listener of this.progressListeners) {
        listener(null);
      }
      for (const listener of this.stateListeners) {
        listener({ modelsReady: this.modelsReady, backend: this.backend });
      }
      if (this.activeTask?.kind === 'init') {
        const done = this.activeTask;
        this.activeTask = null;
        done.resolve(this.backend);
        this.pumpQueue();
      }
      return;
    }

    if (msg.type === 'ERROR') {
      this.modelsReady = false;
      this.loadedPreset = null;
      const err = new Error(msg.error || 'Failed to load AI caption models.');
      if (this.activeTask) {
        const failed = this.activeTask;
        this.activeTask = null;
        this.activeJobId = null;
        failed.reject(err);
      }
      this.pumpQueue();
      return;
    }

    if (
      (msg.type === 'CHUNK_RESULT' || msg.type === 'CHUNK_SKIPPED' || msg.type === 'CHUNK_ERROR') &&
      typeof msg.jobId === 'number' &&
      msg.jobId === this.activeJobId
    ) {
      const task = this.activeTask;
      this.activeTask = null;
      this.activeJobId = null;

      if (task?.kind === 'chunk') {
        if (msg.type === 'CHUNK_RESULT') {
          task.resolve({ cues: msg.cues ?? [], backend: this.backend });
        } else if (msg.type === 'CHUNK_SKIPPED') {
          task.reject(new DOMException('Aborted', 'AbortError'));
        } else {
          task.reject(new Error(msg.error || 'Caption transcription failed.'));
        }
      }
      this.pumpQueue();
    }
  };

  private enqueue(task: QueuedTask): void {
    if (task.priority === 'high') {
      const firstLowIndex = this.queue.findIndex((t) => t.priority === 'low');
      if (firstLowIndex === -1) {
        this.queue.push(task);
      } else {
        this.queue.splice(firstLowIndex, 0, task);
      }
    } else {
      this.queue.push(task);
    }
    this.pumpQueue();
  }

  private pumpQueue(): void {
    if (this.activeTask) return;

    while (this.queue.length > 0) {
      const next = this.queue.shift()!;
      if (next.kind === 'chunk' && next.signal?.aborted) {
        next.reject(new DOMException('Aborted', 'AbortError'));
        continue;
      }

      if (next.kind === 'init') {
        if (this.modelsReady && this.loadedPreset === next.modelPreset) {
          next.resolve(this.backend);
          continue;
        }
        this.activeTask = next;
        this.modelsReady = false;
        this.loadedPreset = next.modelPreset;
        this.getWorker().postMessage({
          type: 'INIT',
          modelPreset: next.modelPreset,
        });
        return;
      }

      this.activeTask = next;
      const jobId = this.nextJobId++;
      this.activeJobId = jobId;
      if (this.loadedPreset !== next.modelPreset) {
        this.modelsReady = false;
        this.loadedPreset = next.modelPreset;
      }

      this.getWorker().postMessage(
        {
          type: 'PROCESS_CHUNK',
          jobId,
          generation: this.generation,
          modelPreset: next.modelPreset,
          chunkStartSec: next.chunkStartSec,
          chunkEndSec: next.chunkEndSec,
          audio: next.audio,
        },
        [next.audio.buffer],
      );
      return;
    }
  }

  isReady(modelPreset: WhisperModelPreset): boolean {
    return this.modelsReady && this.loadedPreset === modelPreset;
  }

  getBackend(): 'webgpu' | 'wasm' | null {
    return this.backend;
  }

  initModels(
    modelPreset: WhisperModelPreset,
    priority: WorkerPriority = 'high',
  ): Promise<'webgpu' | 'wasm' | null> {
    if (this.modelsReady && this.loadedPreset === modelPreset) {
      return Promise.resolve(this.backend);
    }
    return new Promise((resolve, reject) => {
      this.enqueue({
        kind: 'init',
        priority,
        modelPreset,
        resolve,
        reject,
      });
    });
  }

  processChunk(options: {
    priority: WorkerPriority;
    modelPreset: WhisperModelPreset;
    chunkStartSec: number;
    chunkEndSec: number;
    audio: Float32Array;
    signal?: AbortSignal;
  }): Promise<{ cues: CaptionCue[]; backend: 'webgpu' | 'wasm' | null }> {
    if (options.signal?.aborted) {
      return Promise.reject(new DOMException('Aborted', 'AbortError'));
    }

    return new Promise((resolve, reject) => {
      this.enqueue({
        kind: 'chunk',
        priority: options.priority,
        modelPreset: options.modelPreset,
        chunkStartSec: options.chunkStartSec,
        chunkEndSec: options.chunkEndSec,
        audio: options.audio,
        signal: options.signal,
        resolve,
        reject,
      });
    });
  }

  cancelLowPriority(): void {
    const remaining: QueuedTask[] = [];
    for (const task of this.queue) {
      if (task.priority === 'low') {
        task.reject(new DOMException('Aborted', 'AbortError'));
      } else {
        remaining.push(task);
      }
    }
    this.queue = remaining;
  }

  subscribeProgress(listener: (progress: CaptionModelProgress | null) => void): () => void {
    this.progressListeners.add(listener);
    return () => {
      this.progressListeners.delete(listener);
    };
  }

  subscribeState(
    listener: (state: { modelsReady: boolean; backend: 'webgpu' | 'wasm' | null }) => void,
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
