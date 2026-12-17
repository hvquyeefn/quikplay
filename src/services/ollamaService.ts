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
  temperature?: number;
  repeatPenalty?: number;
  repeatLastN?: number;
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
        temperature: options.temperature ?? 0.1,
        num_predict: options.maxTokens ?? 520,
        repeat_penalty: options.repeatPenalty ?? 1.15,
        repeat_last_n: options.repeatLastN ?? 128,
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

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  );
}

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
}

/**
 * Clamp runaway Whisper word/phrase repetitions (e.g. "no, no, no, no, no") so the
 * translation prompt doesn't push small local LLMs into Ollama's token repeat limit.
 */
function collapseInputRepetitions(text: string, minExtraRepeats = 3): string {
  const wordRe = new RegExp(`\\b([a-zA-Z'’-]{1,14})(?:[\\s,;]+\\1\\b){${minExtraRepeats},}`, 'gi');
  const phraseRe = new RegExp(
    `\\b([a-zA-Z'’-]{1,12}\\s+[a-zA-Z'’-]{1,12})(?:[\\s,;]+\\1\\b){${Math.max(2, minExtraRepeats - 1)},}`,
    'gi'
  );
  return text
    .replace(phraseRe, '$1, $1')
    .replace(wordRe, '$1, $1')
    .replace(/\s+/g, ' ')
    .trim();
}

async function translateSingleLineSafe(options: {
  config: OllamaConfig;
  model: string;
  text: string;
  signal?: AbortSignal;
}): Promise<string> {
  checkAborted(options.signal);
  const attempts: Array<{
    input: string;
    temperature: number;
    repeatPenalty: number;
    repeatLastN: number;
  }> = [
    {
      input: collapseInputRepetitions(options.text, 3),
      temperature: 0.15,
      repeatPenalty: 1.18,
      repeatLastN: 128,
    },
    {
      input: collapseInputRepetitions(options.text, 2),
      temperature: 0.45,
      repeatPenalty: 1.32,
      repeatLastN: 192,
    },
  ];

  for (const attempt of attempts) {
    checkAborted(options.signal);
    if (!attempt.input) break;
    try {
      const reply = await chatWithOllama({
        config: options.config,
        model: options.model,
        signal: options.signal,
        maxTokens: 120,
        temperature: attempt.temperature,
        repeatPenalty: attempt.repeatPenalty,
        repeatLastN: attempt.repeatLastN,
        messages: [
          {
            role: 'system',
            content:
              'Translate this subtitle line into natural spoken Vietnamese. Output ONLY the Vietnamese text.',
          },
          { role: 'user', content: attempt.input },
        ],
      });
      const cleaned = finalizeVietnameseCandidate(reply);
      if (cleaned) {
        return cleaned;
      }
    } catch (err) {
      if (isAbortError(err)) throw err;
    }
  }

  return stripCaptionArtifacts(collapseInputRepetitions(options.text, 2), { stripForeign: false }) || options.text;
}

async function translateDistinctBatchWithRecovery(options: {
  config: OllamaConfig;
  model: string;
  lines: string[];
  contextBlock: string;
  signal?: AbortSignal;
}): Promise<Array<string | null>> {
  checkAborted(options.signal);
  if (options.lines.length === 0) return [];
  if (options.lines.length === 1) {
    return [
      await translateSingleLineSafe({
        config: options.config,
        model: options.model,
        text: options.lines[0],
        signal: options.signal,
      }),
    ];
  }

  const sanitizedLines = options.lines.map((line) => collapseInputRepetitions(line, 3) || line);
  const numberedInput = sanitizedLines.map((line, k) => `[${k + 1}] ${line}`).join('\n');
  const maxTokens = Math.min(960, sanitizedLines.length * 76 + 48);
  const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
    { role: 'system', content: SUBTITLE_TRANSLATOR_SYSTEM_PROMPT },
    {
      role: 'user',
      content: `${options.contextBlock}Translate ${sanitizedLines.length} lines to Vietnamese:\n${numberedInput}`,
    },
  ];

  // Try standard deterministic decoding first, then anti-repeat recovery decoding on failure
  // (e.g. "prediction aborted, token repeat limit reached") before bisecting the batch.
  const samplerProfiles = [
    { temperature: 0.1, repeatPenalty: 1.15, repeatLastN: 128 },
    { temperature: 0.38, repeatPenalty: 1.28, repeatLastN: 192 },
  ];

  for (const profile of samplerProfiles) {
    checkAborted(options.signal);
    try {
      const assistantText = await chatWithOllama({
        config: options.config,
        model: options.model,
        signal: options.signal,
        maxTokens,
        temperature: profile.temperature,
        repeatPenalty: profile.repeatPenalty,
        repeatLastN: profile.repeatLastN,
        messages,
      });
      return parseNumberedTranslations(assistantText, sanitizedLines.length);
    } catch (err) {
      if (isAbortError(err)) throw err;
    }
  }

  const mid = Math.ceil(options.lines.length / 2);
  const left = await translateDistinctBatchWithRecovery({
    config: options.config,
    model: options.model,
    lines: options.lines.slice(0, mid),
    contextBlock: options.contextBlock,
    signal: options.signal,
  });
  const right = await translateDistinctBatchWithRecovery({
    config: options.config,
    model: options.model,
    lines: options.lines.slice(mid),
    contextBlock: '',
    signal: options.signal,
  });
  return [...left, ...right];
}

export async function translateLinesWithOllama(options: {
  config: OllamaConfig;
  model: string;
  texts: string[];
  contextBefore?: string[];
  contextPairs?: TranslationContextPair[];
  signal?: AbortSignal;
  onBatchComplete?: (
    batchStart: number,
    batchEnd: number,
    batchTranslations: string[],
    rollingContext: TranslationContextPair[],
  ) => Promise<void> | void;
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
    checkAborted(options.signal);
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

    const fallbackByBatchIdx: Array<string | null> = new Array(batch.length).fill(null);
    const retryIndices: number[] = [];

    if (activeIndices.length > 0) {
      // Deduplicate identical lines within a batch so repeated exclamations aren't echoed into a loop.
      const distinctLines: string[] = [];
      const distinctGroups: number[][] = [];
      const lineToGroup = new Map<string, number>();

      for (const batchIdx of activeIndices) {
        const key = batch[batchIdx].trim();
        let groupIdx = lineToGroup.get(key);
        if (groupIdx === undefined) {
          groupIdx = distinctLines.length;
          lineToGroup.set(key, groupIdx);
          distinctLines.push(batch[batchIdx]);
          distinctGroups.push([]);
        }
        distinctGroups[groupIdx].push(batchIdx);
      }

      const contextBlock =
        rollingPairs.length > 0
          ? `Context (do NOT output):\n${rollingPairs
              .map((p) => (p.vi ? `- "${p.en}" => "${p.vi}"` : `- "${p.en}"`))
              .join('\n')}\n\n`
          : '';

      const distinctParsed = await translateDistinctBatchWithRecovery({
        config: options.config,
        model: options.model,
        lines: distinctLines,
        contextBlock,
        signal: options.signal,
      });

      for (let g = 0; g < distinctLines.length; g++) {
        const candidate = distinctParsed[g];
        const cleaned = candidate ? finalizeVietnameseCandidate(candidate) : null;
        const isGood = Boolean(cleaned && !isLikelyUntranslatedEnglish(cleaned, distinctLines[g]));
        for (const batchIdx of distinctGroups[g]) {
          if (cleaned) {
            fallbackByBatchIdx[batchIdx] = cleaned;
          }
          if (isGood && cleaned) {
            validated[batchIdx] = cleaned;
          } else {
            retryIndices.push(batchIdx);
          }
        }
      }
    }

    // If multiple distinct lines failed validation, retry them together in ONE compact call.
    let remainingRetries = retryIndices;
    if (remainingRetries.length >= 2) {
      checkAborted(options.signal);
      try {
        const retryInput = remainingRetries
          .map((bIdx, k) => `[${k + 1}] ${collapseInputRepetitions(batch[bIdx], 2) || batch[bIdx]}`)
          .join('\n');
        const batchRetryText = await chatWithOllama({
          config: options.config,
          model: options.model,
          signal: options.signal,
          maxTokens: Math.min(480, remainingRetries.length * 80 + 32),
          temperature: 0.25,
          repeatPenalty: 1.25,
          repeatLastN: 160,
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
        if (isAbortError(err)) throw err;
      }
    }

    for (const idx of remainingRetries) {
      validated[idx] = await translateSingleLineSafe({
        config: options.config,
        model: options.model,
        text: batch[idx],
        signal: options.signal,
      });
    }

    const batchPairs: TranslationContextPair[] = [];
    const batchResolved: string[] = [];
    for (let i = 0; i < batch.length; i++) {
      const resolvedVi = validated[i] ?? fallbackByBatchIdx[i] ?? batch[i];
      output.push(resolvedVi);
      batchResolved.push(resolvedVi);
      batchPairs.push({ en: batch[i], vi: resolvedVi });
    }
    rollingPairs = [...rollingPairs, ...batchPairs].slice(-2);
    if (options.onBatchComplete) {
      checkAborted(options.signal);
      await options.onBatchComplete(offset, offset + batch.length, batchResolved, rollingPairs);
    }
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
