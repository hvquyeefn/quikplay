const SPECIAL_TOKENS_RE = /<\|[^|]*\|>|<\/?(?:s|unk|pad|bos|eos|im_start|im_end)[^>]*>/gi;
const HTML_TAG_RE = /<\/?[a-zA-Z][^>]*>/g;
const SYMBOL_CHARS_RE =
  /[♪♫🎵🎶♩♬♭♮♯★☆◆◇■□●○►◄▶◀※→←↑↓•·✓✔✕✖✗✘~|@#^{}\u2500-\u27BF\uE000-\uF8FF\u{1F300}-\u{1FAFF}]+/gu;
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F\u200B-\u200F\u202A-\u202E\uFEFF\uFFFD]/g;
const FOREIGN_SCRIPT_RE =
  /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uAC00-\uD7AF\u0400-\u04FF\u0600-\u06FF\u0E00-\u0E7F\u0370-\u03FF]/;
const FOREIGN_SCRIPT_GLOBAL_RE =
  /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uAC00-\uD7AF\u0400-\u04FF\u0600-\u06FF\u0E00-\u0E7F\u0370-\u03FF]+/g;

const VI_DIACRITIC_RE =
  /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;

const EN_STOPWORD_RE =
  /\b(?:the|this|that|these|those|what|where|when|why|how|who|which|with|from|into|about|because|really|just|like|you|your|yours|they|their|them|have|has|had|been|were|are|was|is|am|will|would|could|should|can't|cannot|don't|didn't|doesn't|won't|wouldn't|couldn't|shouldn't|isn't|aren't|wasn't|weren't|it's|i'm|we're|you're|they're|that's|what's|let's|there|here|going|gonna|wanna|gotta|want|know|think|right|now|very|please|thank|thanks|welcome|something|anything|everything|nothing|actually|literally|yes|yeah|yep|nope|wait|stop|come|look|listen|help|sorry|sure|maybe|never|always|good|great|fine|better|again|still|already|before|after|away|back|down|out|over|more|much|some|time|people|need|make|take|give|tell|mean|feel|keep|leave|stay|hurt|love|hate|fuck|fucking|shit|damn|hell|bitch|god|omg|baby|honey|darling|sweetheart)\b/i;

const SHORT_EN_UNTRANSLATED_WORD_RE =
  /^(?:yes|no|why|who|how|now|run|hey|out|god|sir|mom|mum|dad|man|boy|bro|sis|try|ask|see|get|let|put|say|use|way|day|new|old|big|bad|hot|sad|mad|far|low|end|yet|too|not|all|any|few|own|off)$/i;

const ALLOWED_PASSTHROUGH_SHORT_RE =
  /^(?:ok|okay|hmm+|uh+|um+|ah+|oh+|eh+|ha+|haha+|hehe+|wow|whoa|ooh+|aah+|shh+|psst|amen|bravo|aloha|ciao|halo)$/i;

const SHORT_EN_FUNCTION_RE = /^(?:is|am|be|to|of|in|on|at|we|he|it|my|do|go|no|so|up|if|as|or|by|an|me|us)$/i;

const TRANSLATOR_PREFIX_RE =
  /^(?:here\s+(?:is|are)\s+(?:the\s+)?(?:vietnamese\s+)?translations?|dưới\s+đây\s+là\s+(?:bản\s+)?dịch|translation|vietnamese|tiếng\s*việt|bản\s*dịch|dịch\s*nghĩa|dịch|câu\s*dịch|trả\s*lời)\s*[:\-–]\s*/i;

const PROMPT_LEAK_RE =
  /^(?:previous\s+(?:context|dialogue)|recent\s+context|context\s*\(|do\s+not\s+(?:translate|output)|translate\s+(?:these|every|this)\b|output\s+(?:only|strictly)\b|dưới\s+đây\s+là\s+bản\s+dịch|here\s+(?:is|are)\s+(?:the\s+)?translation)/i;

const PARENTHETICAL_NOTE_RE =
  /\((?:note|meaning|literal|tl|ghi\s*chú|dịch\s*nghĩa|tạm\s*dịch|nghĩa\s*là|tức\s*là|cười|tiếng\s*cười|thở\s*dài|tiếng\s*thở\s*dài|âm\s*nhạc|nhạc|tiếng\s*động|music|applause|laughter|sighs?|cheering|inaudible|chuckles?|groans?|crying)[^)]*\)/gi;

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
    .replace(/\*\*|__|`/g, '')
    .replace(/=?>|<-+/g, ' ');

  if (options.stripAllBrackets) {
    s = s.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ');
  } else {
    // Strip stray subtitle numbering prefixes like "[1] ", stage brackets like "[music]", or empty brackets.
    s = s
      .replace(/^\s*\[\d{1,3}\]\s*/g, '')
      .replace(/\[(?:music|laughter|applause|sighs?|tiếng\s*cười|âm\s*nhạc|nhạc)[^\]]*\]/gi, ' ')
      .replace(/\[\s*\]|\(\s*\)/g, ' ');
  }

  if (options.stripForeign) {
    s = s.replace(FOREIGN_SCRIPT_GLOBAL_RE, ' ');
  }

  s = s
    .replace(/>>+/g, ' ')
    .replace(/^\s*[-–—*•]+\s*/, '')
    .replace(/\s*[-–—*•]+\s*$/, '')
    .replace(/^["'\u201C\u201D]+|["'\u201C\u201D]+$/g, (m, _offset, full) =>
      full.startsWith('"') && full.endsWith('"') ? '' : m,
    )
    .replace(/^"+(.+)"+$/, '$1')
    .replace(/\s+([.,!?;:])/g, '$1')
    .replace(/,\s*([.!?])/g, '$1')
    .replace(/([.,!?]){2,}/g, (m) => (m.startsWith('.') ? '...' : m[0]))
    .replace(/\s+/g, ' ')
    .replace(/^[.,;:!?\s]+/, '')
    .trim();

  if (TRANSLATOR_PREFIX_RE.test(s)) {
    s = s.replace(TRANSLATOR_PREFIX_RE, '').trim();
  }

  // Strip stray wrapping brackets or unmatched trailing quote left by model truncation.
  if (s.startsWith('"') && !s.slice(1).includes('"')) {
    s = s.slice(1).trim();
  } else if (s.endsWith('"') && !s.slice(0, -1).includes('"')) {
    s = s.slice(0, -1).trim();
  }

  return s;
}

export function collapseRepeatedVietnameseWords(text: string): string {
  // Turn "Không không không!" -> "Không, không!" instead of failing validation and reverting to English.
  return text
    .replace(
      /\b([\p{L}\p{N}]{2,14})\s+\1(?:\s+\1)+\b/giu,
      (_m, w: string) => `${w}, ${w.toLowerCase()}`,
    )
    .replace(
      /\b([\p{L}\p{N}]{1,12}\s+[\p{L}\p{N}]{1,12})(?:[\s,;]+\1\b){2,}/giu,
      (_m, phrase: string) => `${phrase}, ${phrase.toLowerCase()}`,
    )
    .replace(/\s+/g, ' ')
    .trim();
}

export function polishVietnameseSubtitle(
  raw: string,
  options: { isContinuation?: boolean } = {},
): string {
  let s = collapseRepeatedVietnameseWords(raw);
  if (!s) return s;

  // Smooth common stiff literal translation calques into natural spoken Vietnamese.
  s = s
    .replace(/\brằng\s+là\b/gi, 'là')
    .replace(/\bmột\s+cách\s+(nhanh\s+chóng|chậm\s+rãi|cẩn\s+thận|thật\s+sự)\b/gi, '$1')
    .replace(/\s+([.,!?;:])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();

  if (!s) return s;
  if (options.isContinuation && /^[\p{Ll}]/u.test(s)) {
    return s;
  }
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function hasExcessiveRepetition(text: string): boolean {
  if (/\b(\w+)(?:\s+\1\b){4,}/i.test(text)) return true;
  if (/\b([\p{L}\p{N}]{2,})(?:\s+\1\b){3,}/iu.test(text)) return true;
  if (/([^\s]{3,14})(?:\s*\1){3,}/i.test(text)) return true;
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
    if (ALLOWED_PASSTHROUGH_SHORT_RE.test(normVi)) return false;
    if (enTokens.length >= 2) return true;
    if (enTokens.length === 1) {
      const tok = enTokens[0];
      if (/^\d+$/.test(tok)) return false;
      if (SHORT_EN_UNTRANSLATED_WORD_RE.test(tok) || EN_STOPWORD_RE.test(tok)) {
        return true;
      }
      // Single capitalized proper name (e.g. "Michael!", "Sarah?") can legitimately match sourceEn.
      const isCapitalizedName =
        /^[A-Z][a-z]{2,}$/.test(cleanEn.replace(/[^A-Za-z]/g, '')) &&
        !EN_STOPWORD_RE.test(tok) &&
        !SHORT_EN_UNTRANSLATED_WORD_RE.test(tok);
      if (isCapitalizedName) return false;
      if (tok.length >= 4) return true;
    }
  }

  const hasViDiacritics = VI_DIACRITIC_RE.test(cleanVi);
  const enTokenSet = new Set(enTokens);

  if (!hasViDiacritics) {
    if (EN_STOPWORD_RE.test(cleanVi)) return true;

    const sharedCount = viTokens.filter((t) => t.length >= 3 && enTokenSet.has(t)).length;
    if (viTokens.length >= 3 && sharedCount >= 2) return true;
    if (enTokens.length >= 4 && sharedCount >= Math.ceil(enTokens.length * 0.4)) return true;
  } else if (viTokens.length >= 4 && enTokens.length >= 3) {
    // Catch half-translated lines where English words/clauses from sourceEn were left verbatim.
    const verbatimSourceWords = viTokens.filter(
      (t) =>
        /^[a-z]+$/.test(t) &&
        enTokenSet.has(t) &&
        (t.length >= 3 || SHORT_EN_FUNCTION_RE.test(t)),
    ).length;
    const enMatches = cleanVi.match(new RegExp(EN_STOPWORD_RE.source, 'gi'))?.length ?? 0;
    if (
      (verbatimSourceWords >= 2 && enMatches >= 1) ||
      verbatimSourceWords >= 3 ||
      verbatimSourceWords >= Math.ceil(viTokens.length * 0.35)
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
    if (PROMPT_LEAK_RE.test(line)) continue;
    // Accept "[1] text", "[#1] text", "[1]: text", "1. text", "1) text", "- [1] text", "**[1]** text"
    const bracketMatch =
      /^(?:[-*•]\s*)?(?:\*\*)?\[#?(\d{1,3})\](?:\*\*)?\s*(?:[:.\-–)]\s*)?(.+)$/.exec(line);
    const plainMatch = bracketMatch
      ? null
      : /^(?:[-*•]\s*)?(?:\*\*)?#?(\d{1,3})(?:\*\*)?\s*[:.\-–)]\s*(.+)$/.exec(line);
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
