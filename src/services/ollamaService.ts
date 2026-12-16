export interface OllamaConfig {
  url: string;
  model: string; // 'auto' or explicit tag e.g. 'gemma3:4b', 'translategemma:4b'
}

export interface OllamaModelInfo {
  name: string;
  size: number;
}

export interface OllamaConnectionStatus {
  ok: boolean;
  models: OllamaModelInfo[];
  resolvedModel: string | null;
  error?: string;
}

export const OLLAMA_CONFIG_KEY = 'lvp:ollama-config';

export const DEFAULT_OLLAMA_CONFIG: OllamaConfig = {
  url: 'http://127.0.0.1:11434',
  model: 'auto',
};

export function normalizeOllamaUrl(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed) return DEFAULT_OLLAMA_CONFIG.url;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.origin;
    }
  } catch {
    // ignore malformed URL
  }
  return DEFAULT_OLLAMA_CONFIG.url;
}

export function loadOllamaConfig(): OllamaConfig {
  try {
    const raw = localStorage.getItem(OLLAMA_CONFIG_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<OllamaConfig>;
      return {
        url: normalizeOllamaUrl(parsed.url),
        model: typeof parsed.model === 'string' && parsed.model.trim() ? parsed.model.trim() : 'auto',
      };
    }
  } catch {
    // ignore
  }
  return DEFAULT_OLLAMA_CONFIG;
}

export function pickBestOllamaModel(
  installedModels: OllamaModelInfo[],
  preferredModel: string,
): string | null {
  const chatModels = installedModels.filter((m) => !/embed/i.test(m.name));
  if (chatModels.length === 0) return null;

  const pref = preferredModel.trim();
  if (pref && pref !== 'auto') {
    const exact = chatModels.find((m) => m.name === pref || m.name === `${pref}:latest`);
    if (exact) return exact.name;
    // Allow explicit base name match e.g. 'gemma3:4b' -> 'gemma3:4b-it-q4_K_M'
    const prefixMatch = chatModels.find((m) => m.name.startsWith(pref));
    return prefixMatch ? prefixMatch.name : pref;
  }

  // Prefer translation-tuned and strong multilingual Vietnamese-capable models first.
  const priorityMatchers = [
    /^translategemma\b/i,
    /^gemma3(?::(?:4b|12b|27b))?/i,
    /^gemma3\b/i,
    /^qwen3(?::(?:4b|8b|14b))?/i,
    /^qwen2\.5(?::(?:7b|14b|3b))?/i,
    /^gemma2\b/i,
    /^llama3\b/i,
    /^mistral\b/i,
  ];
  for (const re of priorityMatchers) {
    const found = chatModels.find((m) => re.test(m.name));
    if (found) return found.name;
  }
  return chatModels[0].name;
}

export async function checkOllamaConnection(
  config: OllamaConfig = DEFAULT_OLLAMA_CONFIG,
): Promise<OllamaConnectionStatus> {
  const normalizedUrl = normalizeOllamaUrl(config.url);
  try {
    const res = await fetch('/__quikplay_ollama/api/tags', {
      headers: {
        'X-Ollama-Url': normalizedUrl,
      },
    });
    const data = (await res.json()) as {
      models?: Array<{ name?: string; size?: number }>;
      error?: string;
    };
    if (!res.ok) {
      return {
        ok: false,
        models: [],
        resolvedModel: null,
        error: data.error || `HTTP ${res.status}`,
      };
    }

    const models: OllamaModelInfo[] = (data.models ?? [])
      .filter((m): m is { name: string; size?: number } => typeof m.name === 'string' && m.name.length > 0)
      .map((m) => ({ name: m.name, size: typeof m.size === 'number' ? m.size : 0 }));

    const resolvedModel = pickBestOllamaModel(models, config.model);
    if (!resolvedModel) {
      return {
        ok: true,
        models,
        resolvedModel: null,
        error: 'Ollama is running but no model is installed. Run: ollama pull gemma3:4b',
      };
    }

    return {
      ok: true,
      models,
      resolvedModel,
    };
  } catch (err) {
    return {
      ok: false,
      models: [],
      resolvedModel: null,
      error: err instanceof Error ? err.message : 'Cannot reach local Ollama.',
    };
  }
}

export async function chatWithOllama(options: {
  config: OllamaConfig;
  model: string;
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
  maxTokens?: number;
}): Promise<string> {
  const normalizedUrl = normalizeOllamaUrl(options.config.url);
  const res = await fetch('/__quikplay_ollama/api/chat', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Ollama-Url': normalizedUrl,
    },
    body: JSON.stringify({
      model: options.model,
      messages: options.messages,
      stream: false,
      options: {
        temperature: 0.1,
        num_predict: options.maxTokens ?? 520,
        repeat_penalty: 1.12,
      },
    }),
  });

  const data = (await res.json()) as {
    message?: { content?: string };
    error?: string;
  };
  if (!res.ok) {
    throw new Error(data.error || `Ollama error HTTP ${res.status}`);
  }
  return typeof data.message?.content === 'string' ? data.message.content : '';
}

export interface OllamaControlResult {
  ok: boolean;
  running: boolean;
  pid?: number;
  error?: string;
}

async function controlOllamaServer(
  action: 'start' | 'stop',
  config: OllamaConfig = DEFAULT_OLLAMA_CONFIG,
): Promise<OllamaControlResult> {
  const normalizedUrl = normalizeOllamaUrl(config.url);
  const res = await fetch(`/__quikplay_ollama_control/${action}`, {
    method: 'POST',
    headers: {
      'X-Ollama-Url': normalizedUrl,
    },
  });
  return (await res.json()) as OllamaControlResult;
}

export function startOllamaServer(
  config: OllamaConfig = DEFAULT_OLLAMA_CONFIG,
): Promise<OllamaControlResult> {
  return controlOllamaServer('start', config);
}

export function stopOllamaServer(
  config: OllamaConfig = DEFAULT_OLLAMA_CONFIG,
): Promise<OllamaControlResult> {
  return controlOllamaServer('stop', config);
}
