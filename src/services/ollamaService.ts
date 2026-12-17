import {
  containsForeignScript,
  hasExcessiveRepetition,
  isLikelyUntranslatedEnglish,
  parseNumberedTranslations,
  polishVietnameseSubtitle,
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
        top_p: 0.9,
        num_ctx: 4096,
        num_predict: options.maxTokens ?? 560,
        repeat_penalty: options.repeatPenalty ?? 1.03,
        repeat_last_n: options.repeatLastN ?? 32,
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

function finalizeVietnameseCandidate(
  raw: string,
  options: { isContinuation?: boolean } = {},
): string | null {
  if (!raw || containsForeignScript(raw)) return null;
  const cleaned = stripCaptionArtifacts(raw, { stripForeign: true });
  if (!cleaned) return null;
  const polished = polishVietnameseSubtitle(cleaned, options);
  if (!polished || hasExcessiveRepetition(polished)) return null;
  return polished;
}

export interface TranslationContextPair {
  en: string;
  vi: string;
}

export interface SubtitleCueTiming {
  start: number;
  end: number;
}

const SUBTITLE_TRANSLATOR_SYSTEM_PROMPT =
  'Bạn là biên dịch viên phụ đề phim chuyên nghiệp sang tiếng Việt.\n' +
  'Quy tắc bắt buộc:\n' +
  '1. Tiếng Việt chuẩn ngữ pháp, tự nhiên như lời thoại phim thật, trôi chảy, đúng sắc thái cảm xúc; không dịch word-by-word ngô nghê.\n' +
  '2. Xưng hô NHẤT QUÁN xuyên suốt cuộc hội thoại dựa theo Hướng dẫn ngữ cảnh và các câu trước (ví dụ cặp đôi dùng cố định "anh - em", bạn bè "cậu - tớ", trang trọng "tôi - anh/cô"). TUYỆT ĐỐI không tự ý nhảy đổi xưng hô (như đang "anh - em" lại đổi sang "mày - tao" hay "cậu - tôi") trong cùng cảnh.\n' +
  '3. Câu bị tách làm nhiều dòng: giữ đúng ngôi chủ ngữ (I/you) nối tiếp từ dòng ngay trước và không tự chấm câu sớm ở dòng đầu; nhưng dòng [k] CHỈ dịch đúng phần từ thuộc dòng [k], tuyệt đối không gộp 2 dòng làm 1 và không bỏ sót số thứ tự.\n' +
  '4. Dịch trọn vẹn mọi từ/thán từ và cách gọi thân mật tiếng Anh (Yes -> Vâng/Ừ, Right -> Đúng vậy/Ừ, Oh my god -> Trời ơi, Honey/Baby/Sweetheart -> Em yêu/Anh yêu/Cưng). Chỉ giữ nguyên tên riêng thật của nhân vật/địa danh (như Michael, Sarah).\n' +
  '5. CHỈ xuất danh sách đánh số [1]..[N] bằng tiếng Việt, không giải thích, không thêm ghi chú ngoặc đơn.\n' +
  'Ví dụ:\n[1] Đợi đã nào em yêu! Em định đi đâu thế?\n[2] Em ra ngoài hít thở chút không khí trong lành thôi, Michael.';

const STYLE_GUIDE_SYSTEM_PROMPT =
  'Đọc các câu thoại mẫu trong phim và tóm tắt hướng dẫn dịch tiếng Việt thật ngắn gọn (tối đa 3 dòng):\n' +
  '- Bối cảnh & giọng điệu: <tình cảm / đời thường / căng thẳng / hài...>\n' +
  '- Xưng hô cố định: <chọn 1 cặp xưng hô tự nhiên nhất cho cảnh này, ví dụ: nam "anh" - nữ "em">\n' +
  '- Tên riêng: <tên nhân vật cần giữ nguyên>\n' +
  'Chỉ xuất đúng 3 dòng gạch đầu dòng trên.';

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
    'gi',
  );
  return text
    .replace(phraseRe, '$1, $1')
    .replace(wordRe, '$1, $1')
    .replace(/\s+/g, ' ')
    .trim();
}

function isMidSentenceContinuation(
  prevText: string | undefined,
  curText: string,
  prevTiming?: SubtitleCueTiming,
  curTiming?: SubtitleCueTiming,
): boolean {
  if (!prevText) return false;
  if (prevTiming && curTiming && curTiming.start - prevTiming.end > 1.6) {
    return false;
  }
  const prevTrim = prevText.trim();
  const curTrim = curText.trim();
  if (!prevTrim || !curTrim) return false;
  if (/[.!?…。！？]["')\]}]*$/.test(prevTrim)) return false;
  return /^[\p{Ll}]/u.test(curTrim);
}

function sampleRepresentativeLines(texts: string[], maxSamples = 24): string[] {
  const candidates = texts
    .map((t) => t.trim())
    .filter((t) => t.length >= 6 && !isTrivialPassthroughCue(t));
  if (candidates.length <= maxSamples) return candidates;
  const sampled: string[] = [];
  const step = (candidates.length - 1) / (maxSamples - 1);
  for (let i = 0; i < maxSamples; i++) {
    sampled.push(candidates[Math.round(i * step)]);
  }
  return sampled;
}

async function inferVideoStyleGuide(options: {
  config: OllamaConfig;
  model: string;
  texts: string[];
  contextPairs?: TranslationContextPair[];
  signal?: AbortSignal;
}): Promise<string> {
  if (options.texts.length < 6) return '';
  const sampled = sampleRepresentativeLines(options.texts, 24);
  if (sampled.length < 4) return '';

  checkAborted(options.signal);
  try {
    const existingContext =
      options.contextPairs && options.contextPairs.length > 0
        ? `Established pairs:\n${options.contextPairs
            .slice(-3)
            .map((p) => `- "${p.en}" => "${p.vi}"`)
            .join('\n')}\n\n`
        : '';
    const raw = await chatWithOllama({
      config: options.config,
      model: options.model,
      signal: options.signal,
      maxTokens: 150,
      temperature: 0.1,
      messages: [
        { role: 'system', content: STYLE_GUIDE_SYSTEM_PROMPT },
        {
          role: 'user',
          content: `${existingContext}Sample dialogue lines across the video:\n${sampled
            .map((l) => `- ${l}`)
            .join('\n')}`,
        },
      ],
    });
    const cleanLines = raw
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length >= 4 && !/^\[\d+\]/.test(l))
      .slice(0, 4);
    if (cleanLines.length === 0) return '';
    return cleanLines.join('\n').slice(0, 320);
  } catch (err) {
    if (isAbortError(err)) throw err;
    return '';
  }
}

function hasSuspiciousBatchMisalignment(
  sources: string[],
  parsed: Array<string | null>,
): boolean {
  if (sources.length < 4) return false;
  let missingCount = 0;
  for (let i = 0; i < sources.length; i++) {
    if (!parsed[i] || !parsed[i]!.trim()) {
      missingCount++;
    }
  }
  // A missing numbered line in a >=4-line batch strongly indicates the LLM merged 2 lines and shifted indices.
  if (missingCount > 0) {
    return true;
  }

  for (let i = 0; i < sources.length - 1; i++) {
    const sA = sources[i].trim();
    const sB = sources[i + 1].trim();
    const tA = (parsed[i] ?? '').trim();
    const tB = (parsed[i + 1] ?? '').trim();
    if (sA.length >= 44 && sB.length <= 9 && tA.length <= 7 && tB.length >= 34) {
      return true;
    }
    if (sB.length >= 44 && sA.length <= 9 && tB.length <= 7 && tA.length >= 34) {
      return true;
    }
  }
  return false;
}

function buildBatchContextHeader(opts: {
  styleGuide: string;
  rollingPairs: TranslationContextPair[];
  upcomingLines: string[];
}): string {
  const parts: string[] = [];
  if (opts.styleGuide) {
    parts.push(`Video Style & Pronoun Guide:\n${opts.styleGuide}`);
  }
  if (opts.rollingPairs.length > 0) {
    parts.push(
      `Preceding dialogue (for pronoun/sentence continuity, do NOT output):\n${opts.rollingPairs
        .map((p) => (p.vi ? `- "${p.en}" => "${p.vi}"` : `- "${p.en}"`))
        .join('\n')}`,
    );
  }
  if (opts.upcomingLines.length > 0) {
    parts.push(
      `Upcoming lookahead (for split-sentence grammar only, do NOT translate yet):\n${opts.upcomingLines
        .map((l) => `- "${l}"`)
        .join('\n')}`,
    );
  }
  return parts.length > 0 ? `${parts.join('\n\n')}\n\n` : '';
}

async function translateSingleLineSafe(options: {
  config: OllamaConfig;
  model: string;
  text: string;
  styleGuide?: string;
  recentPairs?: TranslationContextPair[];
  nextLine?: string;
  isContinuation?: boolean;
  signal?: AbortSignal;
}): Promise<string> {
  checkAborted(options.signal);
  const contextNoteParts: string[] = [];
  if (options.styleGuide) {
    contextNoteParts.push(`Style guide:\n${options.styleGuide}`);
  }
  if (options.recentPairs && options.recentPairs.length > 0) {
    contextNoteParts.push(
      `Previous lines (do NOT output):\n${options.recentPairs
        .slice(-3)
        .map((p) => (p.vi ? `- "${p.en}" => "${p.vi}"` : `- "${p.en}"`))
        .join('\n')}`,
    );
  }
  if (options.nextLine) {
    contextNoteParts.push(`Next line lookahead (do NOT translate): "${options.nextLine}"`);
  }
  const contextPrefix =
    contextNoteParts.length > 0 ? `${contextNoteParts.join('\n')}\n\n` : '';

  const attempts: Array<{
    input: string;
    systemPrompt: string;
    temperature: number;
    repeatPenalty: number;
    repeatLastN: number;
  }> = [
    {
      input: collapseInputRepetitions(options.text, 3) || options.text,
      systemPrompt:
        'Dịch câu phụ đề phim này sang tiếng Việt tự nhiên, chuẩn ngữ pháp, giữ đúng xưng hô theo ngữ cảnh. Chỉ xuất đúng câu tiếng Việt, không giải thích.',
      temperature: 0.12,
      repeatPenalty: 1.04,
      repeatLastN: 32,
    },
    {
      input: collapseInputRepetitions(options.text, 2) || options.text,
      systemPrompt:
        'Dịch câu thoại phim sang tiếng Việt tự nhiên đời thường, đúng ngữ cảnh xưng hô. BẮT BUỘC dịch hết sang tiếng Việt (không để sót từ tiếng Anh thông thường như Yes/No/Wait/What). Chỉ xuất đúng 1 dòng tiếng Việt.',
      temperature: 0.38,
      repeatPenalty: 1.25,
      repeatLastN: 128,
    },
  ];

  let lastCleaned: string | null = null;
  for (const attempt of attempts) {
    checkAborted(options.signal);
    if (!attempt.input) break;
    try {
      const reply = await chatWithOllama({
        config: options.config,
        model: options.model,
        signal: options.signal,
        maxTokens: 130,
        temperature: attempt.temperature,
        repeatPenalty: attempt.repeatPenalty,
        repeatLastN: attempt.repeatLastN,
        messages: [
          { role: 'system', content: attempt.systemPrompt },
          {
            role: 'user',
            content: contextPrefix
              ? `${contextPrefix}Translate this line to Vietnamese:\n${attempt.input}`
              : attempt.input,
          },
        ],
      });
      const cleaned = finalizeVietnameseCandidate(reply, {
        isContinuation: options.isContinuation,
      });
      if (cleaned) {
        lastCleaned = cleaned;
        if (!isLikelyUntranslatedEnglish(cleaned, attempt.input)) {
          return cleaned;
        }
      }
    } catch (err) {
      if (isAbortError(err)) throw err;
    }
  }

  return (
    lastCleaned ??
    (stripCaptionArtifacts(collapseInputRepetitions(options.text, 2), { stripForeign: false }) ||
      options.text)
  );
}

async function translateDistinctBatchWithRecovery(options: {
  config: OllamaConfig;
  model: string;
  lines: string[];
  styleGuide: string;
  rollingPairs: TranslationContextPair[];
  upcomingLines: string[];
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
        styleGuide: options.styleGuide,
        recentPairs: options.rollingPairs,
        nextLine: options.upcomingLines[0],
        signal: options.signal,
      }),
    ];
  }

  const sanitizedLines = options.lines.map((line) => collapseInputRepetitions(line, 3) || line);
  const numberedInput = sanitizedLines.map((line, k) => `[${k + 1}] ${line}`).join('\n');
  const contextHeader = buildBatchContextHeader({
    styleGuide: options.styleGuide,
    rollingPairs: options.rollingPairs,
    upcomingLines: options.upcomingLines,
  });
  const maxTokens = Math.min(960, sanitizedLines.length * 80 + 56);
  const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
    { role: 'system', content: SUBTITLE_TRANSLATOR_SYSTEM_PROMPT },
    {
      role: 'user',
      content: `${contextHeader}Translate all ${sanitizedLines.length} numbered lines [1]..[${sanitizedLines.length}] to Vietnamese:\n${numberedInput}`,
    },
  ];

  const samplerProfiles = [
    { temperature: 0.1, repeatPenalty: 1.03, repeatLastN: 32 },
    { temperature: 0.35, repeatPenalty: 1.25, repeatLastN: 128 },
  ];

  let bestPartial: Array<string | null> | null = null;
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
      const parsed = parseNumberedTranslations(assistantText, sanitizedLines.length);
      if (!hasSuspiciousBatchMisalignment(sanitizedLines, parsed)) {
        return parsed;
      }
      bestPartial = parsed;
    } catch (err) {
      if (isAbortError(err)) throw err;
    }
  }

  // If a small 2-3 line slice still had a missing tag, return bestPartial so individual retry fills it;
  // for >= 4 lines, bisect in half to guarantee zero off-by-one line-shift misalignment!
  if (options.lines.length < 4 && bestPartial) {
    return bestPartial;
  }

  const mid = Math.ceil(options.lines.length / 2);
  const leftLines = options.lines.slice(0, mid);
  const rightLines = options.lines.slice(mid);
  const left = await translateDistinctBatchWithRecovery({
    config: options.config,
    model: options.model,
    lines: leftLines,
    styleGuide: options.styleGuide,
    rollingPairs: options.rollingPairs,
    upcomingLines: rightLines.slice(0, 2),
    signal: options.signal,
  });
  const leftContextPairs: TranslationContextPair[] = leftLines.map((en, idx) => ({
    en,
    vi: left[idx] ?? '',
  }));
  const right = await translateDistinctBatchWithRecovery({
    config: options.config,
    model: options.model,
    lines: rightLines,
    styleGuide: options.styleGuide,
    rollingPairs: [...options.rollingPairs, ...leftContextPairs].slice(-5),
    upcomingLines: options.upcomingLines,
    signal: options.signal,
  });
  return [...left, ...right];
}

export async function translateLinesWithOllama(options: {
  config: OllamaConfig;
  model: string;
  texts: string[];
  timings?: SubtitleCueTiming[];
  styleGuide?: string;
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
  // Batch 10 lines with 5 rolling context pairs + 2 lookahead lines + video style guide
  // maximizes per-line attention accuracy & tag fidelity on gemma3:4b while staying fast on Metal.
  const BATCH_SIZE = 10;
  const output: string[] = [];
  let rollingPairs: TranslationContextPair[] =
    options.contextPairs && options.contextPairs.length > 0
      ? options.contextPairs.slice(-5)
      : (options.contextBefore ?? []).slice(-5).map((en) => ({ en, vi: '' }));

  const resolvedStyleGuide =
    options.styleGuide !== undefined
      ? options.styleGuide
      : await inferVideoStyleGuide({
          config: options.config,
          model: options.model,
          texts: options.texts,
          contextPairs: rollingPairs,
          signal: options.signal,
        });

  for (let offset = 0; offset < options.texts.length; offset += BATCH_SIZE) {
    checkAborted(options.signal);

    // If there is a long scene break (> 6.0s silence) entering this batch, clear stale dialogue turns
    // while keeping resolvedStyleGuide for video-wide pronoun/name consistency.
    if (
      offset > 0 &&
      options.timings &&
      options.timings[offset] &&
      options.timings[offset - 1] &&
      options.timings[offset].start - options.timings[offset - 1].end > 6.0
    ) {
      rollingPairs = [];
    }

    const batch = options.texts.slice(offset, offset + BATCH_SIZE);
    const validated: Array<string | null> = new Array(batch.length).fill(null);
    const activeIndices: number[] = [];

    const continuationFlags: boolean[] = batch.map((line, i) => {
      const globalIdx = offset + i;
      const prevText =
        globalIdx > 0
          ? options.texts[globalIdx - 1]
          : rollingPairs.length > 0
            ? rollingPairs[rollingPairs.length - 1].en
            : undefined;
      return isMidSentenceContinuation(
        prevText,
        line,
        globalIdx > 0 ? options.timings?.[globalIdx - 1] : undefined,
        options.timings?.[globalIdx],
      );
    });

    for (let i = 0; i < batch.length; i++) {
      if (isTrivialPassthroughCue(batch[i])) {
        validated[i] = batch[i].trim();
      } else {
        activeIndices.push(i);
      }
    }

    // Collect up to 2 upcoming non-trivial lines right after this batch (if within the same scene <= 4.5s).
    const upcomingLines: string[] = [];
    const lastBatchGlobalIdx = offset + batch.length - 1;
    for (
      let nextIdx = offset + batch.length;
      nextIdx < options.texts.length && upcomingLines.length < 2;
      nextIdx++
    ) {
      if (
        options.timings &&
        options.timings[nextIdx] &&
        options.timings[lastBatchGlobalIdx] &&
        options.timings[nextIdx].start - options.timings[lastBatchGlobalIdx].end > 4.5
      ) {
        break;
      }
      const nextText = options.texts[nextIdx].trim();
      if (nextText && !isTrivialPassthroughCue(nextText)) {
        upcomingLines.push(nextText);
      }
    }

    const fallbackByBatchIdx: Array<string | null> = new Array(batch.length).fill(null);
    const retryIndices: number[] = [];

    if (activeIndices.length > 0) {
      // Collapse ONLY immediately adjacent identical lines (preserving chronological dialogue flow!).
      const runLines: string[] = [];
      const runGroups: number[][] = [];
      let prevNormKey: string | null = null;
      let prevBatchIdx = -2;

      for (const batchIdx of activeIndices) {
        const key = batch[batchIdx].trim().toLowerCase();
        const prevGlobal = offset + prevBatchIdx;
        const curGlobal = offset + batchIdx;
        const withinSameMoment =
          !options.timings ||
          !options.timings[prevGlobal] ||
          !options.timings[curGlobal] ||
          options.timings[curGlobal].start - options.timings[prevGlobal].end <= 5.0;

        if (batchIdx === prevBatchIdx + 1 && key === prevNormKey && withinSameMoment) {
          runGroups[runGroups.length - 1].push(batchIdx);
        } else {
          runLines.push(batch[batchIdx]);
          runGroups.push([batchIdx]);
          prevNormKey = key;
        }
        prevBatchIdx = batchIdx;
      }

      const runParsed = await translateDistinctBatchWithRecovery({
        config: options.config,
        model: options.model,
        lines: runLines,
        styleGuide: resolvedStyleGuide,
        rollingPairs,
        upcomingLines,
        signal: options.signal,
      });

      for (let g = 0; g < runLines.length; g++) {
        const candidate = runParsed[g];
        for (const batchIdx of runGroups[g]) {
          const cleaned = candidate
            ? finalizeVietnameseCandidate(candidate, {
                isContinuation: continuationFlags[batchIdx],
              })
            : null;
          if (cleaned) {
            fallbackByBatchIdx[batchIdx] = cleaned;
          }
          if (cleaned && !isLikelyUntranslatedEnglish(cleaned, batch[batchIdx])) {
            validated[batchIdx] = cleaned;
          } else {
            retryIndices.push(batchIdx);
          }
        }
      }
    }

    // Compact batch retry for multiple lines that left English words untranslated, including style/context!
    let remainingRetries = retryIndices;
    if (remainingRetries.length >= 2) {
      checkAborted(options.signal);
      try {
        const retryContext = buildBatchContextHeader({
          styleGuide: resolvedStyleGuide,
          rollingPairs: rollingPairs.slice(-3),
          upcomingLines: [],
        });
        const retryInput = remainingRetries
          .map((bIdx, k) => `[${k + 1}] ${collapseInputRepetitions(batch[bIdx], 2) || batch[bIdx]}`)
          .join('\n');
        const batchRetryText = await chatWithOllama({
          config: options.config,
          model: options.model,
          signal: options.signal,
          maxTokens: Math.min(520, remainingRetries.length * 80 + 40),
          temperature: 0.25,
          repeatPenalty: 1.25,
          repeatLastN: 160,
          messages: [
            { role: 'system', content: SUBTITLE_TRANSLATOR_SYSTEM_PROMPT },
            {
              role: 'user',
              content: `${retryContext}Dịch đầy đủ ${remainingRetries.length} dòng sau sang tiếng Việt tự nhiên (KHÔNG để sót từ tiếng Anh):\n${retryInput}`,
            },
          ],
        });
        const retryParsed = parseNumberedTranslations(batchRetryText, remainingRetries.length);
        const stillFailed: number[] = [];
        for (let k = 0; k < remainingRetries.length; k++) {
          const bIdx = remainingRetries[k];
          const cleaned = retryParsed[k]
            ? finalizeVietnameseCandidate(retryParsed[k]!, {
                isContinuation: continuationFlags[bIdx],
              })
            : null;
          if (cleaned) {
            fallbackByBatchIdx[bIdx] = cleaned;
          }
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
      const localContext: TranslationContextPair[] = [...rollingPairs];
      for (let prev = 0; prev < idx; prev++) {
        const viSoFar = validated[prev] ?? fallbackByBatchIdx[prev];
        if (viSoFar) {
          localContext.push({ en: batch[prev], vi: viSoFar });
        }
      }
      const nextInVideo =
        idx + 1 < batch.length ? batch[idx + 1] : upcomingLines[0];

      validated[idx] = await translateSingleLineSafe({
        config: options.config,
        model: options.model,
        text: batch[idx],
        styleGuide: resolvedStyleGuide,
        recentPairs: localContext.slice(-4),
        nextLine: nextInVideo,
        isContinuation: continuationFlags[idx],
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
    rollingPairs = [...rollingPairs, ...batchPairs].slice(-5);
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
