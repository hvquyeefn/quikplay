export interface MlxAsrConfig {
  url: string;
  vocalSeparation: boolean;
  language: string; // 'auto' or ISO code like 'en', 'ja', 'ko', 'zh'
}

export interface MlxAsrStatus {
  ok: boolean;
  running: boolean;
  ready: boolean;
  loading: boolean;
  whisperModel?: string;
  demucsModel?: string;
  whisperLoaded?: boolean;
  demucsLoaded?: boolean;
  error?: string;
}

export interface MlxAsrControlResult {
  ok: boolean;
  running: boolean;
  pid?: number;
  error?: string;
}

export const MLX_ASR_CONFIG_KEY = 'lvp:mlx-asr-config';

export const DEFAULT_MLX_ASR_CONFIG: MlxAsrConfig = {
  url: 'http://127.0.0.1:11435',
  vocalSeparation: true,
  language: 'auto',
};

export function normalizeMlxAsrUrl(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed) return DEFAULT_MLX_ASR_CONFIG.url;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.origin;
    }
  } catch {
    // ignore malformed URL
  }
  return DEFAULT_MLX_ASR_CONFIG.url;
}

export function loadMlxAsrConfig(): MlxAsrConfig {
  try {
    const raw = localStorage.getItem(MLX_ASR_CONFIG_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<MlxAsrConfig>;
      return {
        url: normalizeMlxAsrUrl(parsed.url),
        vocalSeparation:
          typeof parsed.vocalSeparation === 'boolean'
            ? parsed.vocalSeparation
            : DEFAULT_MLX_ASR_CONFIG.vocalSeparation,
        language:
          typeof parsed.language === 'string' && parsed.language.trim()
            ? parsed.language.trim()
            : 'auto',
      };
    }
  } catch {
    // ignore
  }
  return DEFAULT_MLX_ASR_CONFIG;
}

export async function checkMlxAsrStatus(
  config: MlxAsrConfig = DEFAULT_MLX_ASR_CONFIG,
): Promise<MlxAsrStatus> {
  const normalizedUrl = normalizeMlxAsrUrl(config.url);
  try {
    const res = await fetch('/__quikplay_mlx/health', {
      headers: { 'X-Mlx-Url': normalizedUrl },
    });
    const data = (await res.json()) as {
      ok?: boolean;
      running?: boolean;
      ready?: boolean;
      loading?: boolean;
      whisper_model?: string;
      demucs_model?: string;
      whisper_loaded?: boolean;
      demucs_loaded?: boolean;
      error?: string;
    };
    if (!res.ok || !data.ok) {
      return {
        ok: false,
        running: false,
        ready: false,
        loading: false,
        error: data.error || `HTTP ${res.status}`,
      };
    }
    return {
      ok: true,
      running: true,
      ready: Boolean(data.ready),
      loading: Boolean(data.loading),
      whisperModel: data.whisper_model,
      demucsModel: data.demucs_model,
      whisperLoaded: Boolean(data.whisper_loaded),
      demucsLoaded: Boolean(data.demucs_loaded),
      error: data.error,
    };
  } catch (err) {
    return {
      ok: false,
      running: false,
      ready: false,
      loading: false,
      error: err instanceof Error ? err.message : 'Cannot reach MLX ASR server.',
    };
  }
}

async function controlMlxAsrServer(
  action: 'start' | 'stop',
  config: MlxAsrConfig = DEFAULT_MLX_ASR_CONFIG,
): Promise<MlxAsrControlResult> {
  const normalizedUrl = normalizeMlxAsrUrl(config.url);
  const res = await fetch(`/__quikplay_mlx_control/${action}`, {
    method: 'POST',
    headers: { 'X-Mlx-Url': normalizedUrl },
  });
  return (await res.json()) as MlxAsrControlResult;
}

export function startMlxAsrServer(
  config: MlxAsrConfig = DEFAULT_MLX_ASR_CONFIG,
): Promise<MlxAsrControlResult> {
  return controlMlxAsrServer('start', config);
}

export function stopMlxAsrServer(
  config: MlxAsrConfig = DEFAULT_MLX_ASR_CONFIG,
): Promise<MlxAsrControlResult> {
  return controlMlxAsrServer('stop', config);
}

export async function warmupMlxAsrModels(
  config: MlxAsrConfig = DEFAULT_MLX_ASR_CONFIG,
): Promise<{ ok: boolean; ready?: boolean; loading?: boolean; error?: string }> {
  const normalizedUrl = normalizeMlxAsrUrl(config.url);
  const res = await fetch('/__quikplay_mlx/warmup', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Mlx-Url': normalizedUrl,
    },
    body: JSON.stringify({ vocalSeparation: config.vocalSeparation }),
  });
  return (await res.json()) as {
    ok: boolean;
    ready?: boolean;
    loading?: boolean;
    error?: string;
  };
}

function abortableWait(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function ensureMlxAsrModelsReady(
  config: MlxAsrConfig = DEFAULT_MLX_ASR_CONFIG,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  let status = await checkMlxAsrStatus(config);
  if (!status.ok) {
    const startRes = await startMlxAsrServer(config);
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (!startRes.ok) {
      throw new Error(
        startRes.error || 'Không thể tự khởi chạy MLX ASR (large-v3).',
      );
    }
    status = await checkMlxAsrStatus(config);
    if (!status.ok) {
      throw new Error(
        status.error || 'MLX ASR đã khởi chạy nhưng chưa phản hồi /health.',
      );
    }
  }

  const needDemucs = config.vocalSeparation;
  if (status.whisperLoaded && (!needDemucs || status.demucsLoaded)) {
    return;
  }

  await warmupMlxAsrModels(config);
  const deadline = Date.now() + 360_000;
  while (Date.now() < deadline) {
    await abortableWait(1000, signal);
    const polled = await checkMlxAsrStatus(config);
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (!polled.ok) {
      throw new Error(polled.error || 'MLX ASR server stopped while loading models.');
    }
    if (polled.error) {
      throw new Error(polled.error);
    }
    if (polled.whisperLoaded && (!needDemucs || polled.demucsLoaded) && !polled.loading) {
      return;
    }
  }
  throw new Error('Timed out waiting for MLX Large-v3 / Demucs models to load.');
}

export async function transcribeWithMlxAsr(options: {
  config: MlxAsrConfig;
  audio: Float32Array;
  sampleRate?: number;
  channels?: 1 | 2;
  chunkStartSec: number;
  chunkEndSec: number;
  videoId?: string;
  initialPrompt?: string;
  signal?: AbortSignal;
}): Promise<{
  segments: Array<{ start: number; end: number; en: string }>;
  language: string | null;
  vocalIsolated: boolean;
}> {
  const normalizedUrl = normalizeMlxAsrUrl(options.config.url);
  const bodyBuffer =
    options.audio.byteOffset === 0 && options.audio.byteLength === options.audio.buffer.byteLength
      ? (options.audio.buffer as ArrayBuffer)
      : new Float32Array(options.audio).buffer;
  const headers: Record<string, string> = {
    'Content-Type': 'application/octet-stream',
    'X-Mlx-Url': normalizedUrl,
    'X-Sample-Rate': String(options.sampleRate ?? 16000),
    'X-Channels': String(options.channels ?? 1),
    'X-Chunk-Start': String(options.chunkStartSec),
    'X-Chunk-End': String(options.chunkEndSec),
    'X-Vocal-Separate': options.config.vocalSeparation ? '1' : '0',
    'X-Language': options.config.language || 'auto',
  };
  if (options.videoId) {
    headers['X-Video-Id'] = options.videoId;
  }
  const cleanPrompt = options.initialPrompt?.trim().slice(-180);
  if (cleanPrompt) {
    headers['X-Initial-Prompt'] = encodeURIComponent(cleanPrompt);
  }
  const res = await fetch('/__quikplay_mlx/transcribe', {
    method: 'POST',
    signal: options.signal,
    headers,
    body: bodyBuffer,
  });

  const data = (await res.json()) as {
    segments?: Array<{ start: number; end: number; text: string }>;
    language?: string | null;
    vocal_isolated?: boolean;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(data.error || `MLX ASR error HTTP ${res.status}`);
  }

  return {
    segments: (data.segments ?? [])
      .filter((s) => typeof s.text === 'string' && s.text.trim().length > 0)
      .map((s) => ({
        start: s.start,
        end: s.end,
        en: s.text.trim(),
      })),
    language: data.language ?? null,
    vocalIsolated: Boolean(data.vocal_isolated),
  };
}
