import {
  containsForeignScript,
  hasExcessiveRepetition,
  isLikelyUntranslatedEnglish,
  parseNumberedTranslations,
  stripCaptionArtifacts,
} from '../utils/captionText';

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
  signal?: AbortSignal;
}): Promise<string> {
  const normalizedUrl = normalizeOllamaUrl(options.config.url);
  const res = await fetch('/__quikplay_ollama/api/chat', {
    method: 'POST',
    signal: options.signal,
    headers: {
      'Content-Type': 'application/json',
      'X-Ollama-Url': normalizedUrl,
    },
    body: JSON.stringify({
      model: options.model,
      messages: options.messages,
      stream: false,
      keep_alive: '30m',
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

function finalizeVietnameseCandidate(raw: string): string | null {
  if (!raw || containsForeignScript(raw)) return null;
  const cleaned = stripCaptionArtifacts(raw, { stripForeign: true });
  if (!cleaned || hasExcessiveRepetition(cleaned)) return null;
  const deduped = cleaned.replace(/(\b[\p{L}\p{N}]+\b[.,!?]*)(?:\s+\1){2,}/giu, '$1').trim();
  if (!deduped) return null;
  return deduped.charAt(0).toUpperCase() + deduped.slice(1);
}

export interface TranslationContextPair {
  en: string;
  vi: string;
}

const SUBTITLE_TRANSLATOR_SYSTEM_PROMPT =
  'Multilingual-to-Vietnamese movie subtitle translator.\n' +
  'Rules: Translate every line into natural spoken Vietnamese matching context pronouns (anh/em, tôi/bạn, ông/bà). ' +
  'Output ONLY numbered lines [1]..[N]. No English/CJK leftovers, no notes, no added parentheses.\n' +
  'Example:\n[1] Nhanh lên, chúng ta phải đi ngay.\n[2] Anh nói thật đấy à?';

function isTrivialPassthroughCue(text: string): boolean {
  const trimmed = text.trim();
  return !trimmed || /^[\d\s.,!?:;+\-–—…'"()/%$€£¥]+$/.test(trimmed);
}

export async function translateLinesWithOllama(options: {
  config: OllamaConfig;
  model: string;
  texts: string[];
  contextBefore?: string[];
  contextPairs?: TranslationContextPair[];
  signal?: AbortSignal;
}): Promise<string[]> {
  if (options.texts.length === 0) return [];
  // Batch 12 lines per request to halve repeated system-prompt prefill passes on Metal GPU.
  const BATCH_SIZE = 12;
  const output: string[] = [];
  let rollingPairs: TranslationContextPair[] =
    options.contextPairs && options.contextPairs.length > 0
      ? options.contextPairs.slice(-2)
      : (options.contextBefore ?? []).slice(-2).map((en) => ({ en, vi: '' }));

  for (let offset = 0; offset < options.texts.length; offset += BATCH_SIZE) {
    if (options.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    const batch = options.texts.slice(offset, offset + BATCH_SIZE);
    const validated: Array<string | null> = new Array(batch.length).fill(null);
    const activeIndices: number[] = [];

    for (let i = 0; i < batch.length; i++) {
      if (isTrivialPassthroughCue(batch[i])) {
        validated[i] = batch[i].trim();
      } else {
        activeIndices.push(i);
      }
    }

    let parsed: Array<string | null> = [];
    const retryIndices: number[] = [];

    if (activeIndices.length > 0) {
      const contextBlock =
        rollingPairs.length > 0
          ? `Context (do NOT output):\n${rollingPairs
              .map((p) => (p.vi ? `- "${p.en}" => "${p.vi}"` : `- "${p.en}"`))
              .join('\n')}\n\n`
          : '';

      const numberedInput = activeIndices.map((srcIdx, k) => `[${k + 1}] ${batch[srcIdx]}`).join('\n');
      const assistantText = await chatWithOllama({
        config: options.config,
        model: options.model,
        signal: options.signal,
        maxTokens: Math.min(960, activeIndices.length * 76 + 48),
        messages: [
          { role: 'system', content: SUBTITLE_TRANSLATOR_SYSTEM_PROMPT },
          {
            role: 'user',
            content: `${contextBlock}Translate ${activeIndices.length} lines to Vietnamese:\n${numberedInput}`,
          },
        ],
      });

      parsed = parseNumberedTranslations(assistantText, activeIndices.length);
      for (let k = 0; k < activeIndices.length; k++) {
        const batchIdx = activeIndices[k];
        const candidate = parsed[k];
        const cleaned = candidate ? finalizeVietnameseCandidate(candidate) : null;
        if (cleaned && !isLikelyUntranslatedEnglish(cleaned, batch[batchIdx])) {
          validated[batchIdx] = cleaned;
        } else {
          retryIndices.push(batchIdx);
        }
      }
    }

    // If multiple lines failed validation, retry them together in ONE compact call instead of N sequential calls.
    let remainingRetries = retryIndices;
    if (remainingRetries.length >= 2) {
      if (options.signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      try {
        const retryInput = remainingRetries.map((bIdx, k) => `[${k + 1}] ${batch[bIdx]}`).join('\n');
        const batchRetryText = await chatWithOllama({
          config: options.config,
          model: options.model,
          signal: options.signal,
          maxTokens: Math.min(480, remainingRetries.length * 80 + 32),
          messages: [
            { role: 'system', content: SUBTITLE_TRANSLATOR_SYSTEM_PROMPT },
            {
              role: 'user',
              content: `Translate ${remainingRetries.length} lines strictly to Vietnamese:\n${retryInput}`,
            },
          ],
        });
        const retryParsed = parseNumberedTranslations(batchRetryText, remainingRetries.length);
        const stillFailed: number[] = [];
        for (let k = 0; k < remainingRetries.length; k++) {
          const bIdx = remainingRetries[k];
          const cleaned = retryParsed[k] ? finalizeVietnameseCandidate(retryParsed[k]!) : null;
          if (cleaned && !isLikelyUntranslatedEnglish(cleaned, batch[bIdx])) {
            validated[bIdx] = cleaned;
          } else {
            stillFailed.push(bIdx);
          }
        }
        remainingRetries = stillFailed;
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') throw err;
      }
    }

    for (const idx of remainingRetries) {
      if (options.signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      try {
        const singleReply = await chatWithOllama({
          config: options.config,
          model: options.model,
          signal: options.signal,
          maxTokens: 110,
          messages: [
            {
              role: 'system',
              content:
                'Translate this subtitle line into natural spoken Vietnamese. Output ONLY the Vietnamese text.',
            },
            { role: 'user', content: batch[idx] },
          ],
        });
        const singleCleaned = finalizeVietnameseCandidate(singleReply);
        if (singleCleaned) {
          validated[idx] = singleCleaned;
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') throw err;
      }
    }

    const batchPairs: TranslationContextPair[] = [];
    for (let i = 0; i < batch.length; i++) {
      const activePos = activeIndices.indexOf(i);
      const fallbackParsed =
        activePos >= 0 && parsed[activePos] ? finalizeVietnameseCandidate(parsed[activePos]!) : null;
      const resolvedVi = validated[i] ?? fallbackParsed ?? batch[i];
      output.push(resolvedVi);
      batchPairs.push({ en: batch[i], vi: resolvedVi });
    }
    rollingPairs = [...rollingPairs, ...batchPairs].slice(-2);
  }

  return output;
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
