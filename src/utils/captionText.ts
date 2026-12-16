const SPECIAL_TOKENS_RE = /<\|[^|]*\|>|<\/?(?:s|unk|pad|bos|eos|im_start|im_end)[^>]*>/gi;
const HTML_TAG_RE = /<\/?[a-zA-Z][^>]*>/g;
const SYMBOL_CHARS_RE = /[♪♫🎵🎶♩♬♭♮♯★☆◆◇■□●○►◄▶◀※→←↑↓•·\u2500-\u27BF\uE000-\uF8FF]+/g;
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F\u200B-\u200F\u202A-\u202E\uFEFF\uFFFD]/g;
const FOREIGN_SCRIPT_RE =
  /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uAC00-\uD7AF\u0400-\u04FF\u0600-\u06FF\u0E00-\u0E7F\u0370-\u03FF]/;
const FOREIGN_SCRIPT_GLOBAL_RE =
  /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uAC00-\uD7AF\u0400-\u04FF\u0600-\u06FF\u0E00-\u0E7F\u0370-\u03FF]+/g;

const VI_DIACRITIC_RE =
  /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;

const EN_STOPWORD_RE =
  /\b(?:the|this|that|these|those|what|where|when|why|how|who|which|with|from|into|about|because|really|just|like|you|your|they|their|them|have|has|had|been|were|are|was|is|am|will|would|could|should|can't|don't|didn't|won't|isn't|aren't|it's|i'm|we're|you're|they're|there|here|going|want|know|think|right|now|very|please|thank|thanks|welcome|something|anything|everything|nothing|actually|literally)\b/i;

const SHORT_EN_FUNCTION_RE = /^(?:is|am|be|to|of|in|on|at|we|he|it|my|do|go|no|so|up|if|as|or|by|an)$/i;

const TRANSLATOR_PREFIX_RE =
  /^(?:translation|vietnamese|tiếng\s*việt|bản\s*dịch|dịch\s*nghĩa|dịch)\s*[:\-–]\s*/i;

const PROMPT_LEAK_RE =
  /^(?:previous\s+context|do\s+not\s+translate|translate\s+these\b|output\s+only\b)/i;

const PARENTHETICAL_NOTE_RE =
  /\((?:note|ghi\s*chú|dịch\s*nghĩa|tạm\s*dịch|nghĩa\s*là|music|applause|laughter|sighs?|cheering|inaudible)[^)]*\)/gi;

export function containsForeignScript(text: string): boolean {
  return FOREIGN_SCRIPT_RE.test(text);
}

export function normalizeCommonEntitiesAndPunctuation(raw: string): string {
  return raw
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ')
    .replace(/[，、]/g, ', ')
    .replace(/。/g, '. ')
    .replace(/！/g, '! ')
    .replace(/？/g, '? ')
    .replace(/：/g, ': ')
    .replace(/；/g, '; ')
    .replace(/[（【「『《]/g, ' ')
    .replace(/[）】」』》]/g, ' ')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'");
}

export function stripCaptionArtifacts(
  raw: string,
  options: { stripAllBrackets?: boolean; stripForeign?: boolean } = {},
): string {
  let s = normalizeCommonEntitiesAndPunctuation(raw)
    .replace(SPECIAL_TOKENS_RE, ' ')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(HTML_TAG_RE, ' ')
    .replace(SYMBOL_CHARS_RE, ' ')
    .replace(PARENTHETICAL_NOTE_RE, ' ')
    .replace(/\*\*|__|`/g, '');

  if (options.stripAllBrackets) {
    s = s.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ');
  } else {
    // Strip stray subtitle numbering prefixes like "[1] " or empty brackets.
    s = s
      .replace(/^\s*\[\d{1,3}\]\s*/g, '')
      .replace(/\[\s*\]|\(\s*\)/g, ' ');
  }

  if (options.stripForeign) {
    s = s.replace(FOREIGN_SCRIPT_GLOBAL_RE, ' ');
  }

  s = s
    .replace(/>>+/g, ' ')
    .replace(/^\s*[-–—*•]+\s*/, '')
    .replace(/\s*[-–—]+\s*$/, '')
    .replace(/^"+(.+)"+$/, '$1')
    .replace(/\s+([.,!?;:])/g, '$1')
    .replace(/([.,!?]){2,}/g, (m) => (m.startsWith('.') ? '...' : m[0]))
    .replace(/\s+/g, ' ')
    .replace(/^[.,\s]+/, '')
    .trim();

  if (TRANSLATOR_PREFIX_RE.test(s)) {
    s = s.replace(TRANSLATOR_PREFIX_RE, '').trim();
  }

  return s;
}

export function hasExcessiveRepetition(text: string): boolean {
  if (/\b(\w+)(?:\s+\1\b){3,}/i.test(text)) return true;
  if (/\b([\p{L}\p{N}]{2,})(?:\s+\1\b){2,}/iu.test(text)) return true;
  if (/([^\s]{2,12})(?:\s*\1){3,}/i.test(text)) return true;
  return false;
}

export function isPromptLeak(text: string): boolean {
  return PROMPT_LEAK_RE.test(text.trim());
}

/**
 * Returns true if the translated output appears to still be untranslated English,
 * a partial copy-paste of the English source, or contains only punctuation/garbage.
 */
export function isLikelyUntranslatedEnglish(candidateVi: string, sourceEn: string): boolean {
  const cleanVi = candidateVi.trim();
  const cleanEn = sourceEn.trim();
  if (!cleanVi || !/[\p{L}\p{N}]/u.test(cleanVi)) return true;
  if (isPromptLeak(cleanVi)) return true;

  const normVi = cleanVi.toLowerCase().replace(/[^a-z0-9\p{L}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  const normEn = cleanEn.toLowerCase().replace(/[^a-z0-9\p{L}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!normVi) return true;

  const enTokens = normEn.split(' ').filter((w) => w.length >= 2);
  const viTokens = normVi.split(' ').filter(Boolean);

  if (normVi === normEn) {
    // Allow identical single tokens only if numeric/short universal exclamations like "OK".
    if (enTokens.length >= 2) return true;
    if (enTokens.length === 1 && enTokens[0].length >= 4 && !/^\d+$/.test(enTokens[0])) {
      return true;
    }
  }

  const hasViDiacritics = VI_DIACRITIC_RE.test(cleanVi);
  const enTokenSet = new Set(enTokens);

  if (!hasViDiacritics) {
    if (EN_STOPWORD_RE.test(cleanVi)) return true;

    const sharedCount = viTokens.filter((t) => t.length >= 3 && enTokenSet.has(t)).length;
    if (viTokens.length >= 3 && sharedCount >= 2) return true;
    if (enTokens.length >= 4 && sharedCount >= Math.ceil(enTokens.length * 0.4)) return true;
  } else if (viTokens.length >= 5 && enTokens.length >= 4) {
    // Catch half-translated lines where an English clause from sourceEn was left verbatim.
    const verbatimSourceWords = viTokens.filter(
      (t) =>
        /^[a-z]+$/.test(t) &&
        enTokenSet.has(t) &&
        (t.length >= 3 || SHORT_EN_FUNCTION_RE.test(t)),
    ).length;
    const enMatches = cleanVi.match(new RegExp(EN_STOPWORD_RE.source, 'gi'))?.length ?? 0;
    if (
      verbatimSourceWords >= 3 &&
      (enMatches >= 2 || verbatimSourceWords >= Math.ceil(viTokens.length * 0.4))
    ) {
      return true;
    }
  }

  return false;
}

export function parseNumberedTranslations(
  rawResponse: string,
  expectedCount: number,
): Array<string | null> {
  const results = new Array<string | null>(expectedCount).fill(null);
  const lines = rawResponse
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  for (const line of lines) {
    // Accept "[1] text", "[1]: text", "1. text", "1) text", "1: text", "- [1] text", "**[1]** text"
    const bracketMatch =
      /^(?:[-*•]\s*)?(?:\*\*)?\[(\d{1,3})\](?:\*\*)?\s*(?:[:.\-)]\s*)?(.+)$/.exec(line);
    const plainMatch = bracketMatch
      ? null
      : /^(?:[-*•]\s*)?(?:\*\*)?(\d{1,3})(?:\*\*)?\s*[:.\-)]\s*(.+)$/.exec(line);
    const match = bracketMatch ?? plainMatch;
    if (match) {
      const num = Number(match[1]);
      if (num >= 1 && num <= expectedCount) {
        results[num - 1] = match[2].trim();
      }
    }
  }

  // If only 1 cue was requested and the LLM omitted "[1]", take the single translated line cleanly.
  if (expectedCount === 1 && !results[0] && lines.length > 0) {
    const firstValid = lines.find(
      (l) => !PROMPT_LEAK_RE.test(l) && !/^here (?:is|are)\b/i.test(l),
    );
    if (firstValid) {
      results[0] = firstValid;
    }
  }

  return results;
}
