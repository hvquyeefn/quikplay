const GEMINI_API_KEY_STORAGE = 'lvp:gemini-api-key';
const GEMINI_ENDPOINT =
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent';

export function loadGeminiApiKey(): string {
  try {
    return localStorage.getItem(GEMINI_API_KEY_STORAGE) ?? '';
  } catch {
    return '';
  }
}

export function saveGeminiApiKey(key: string): void {
  try {
    const trimmed = key.trim();
    if (trimmed) {
      localStorage.setItem(GEMINI_API_KEY_STORAGE, trimmed);
    } else {
      localStorage.removeItem(GEMINI_API_KEY_STORAGE);
    }
  } catch {
    // ignore storage errors
  }
}

export async function translateWithGemini(options: {
  texts: string[];
  contextBefore?: string[];
  signal?: AbortSignal;
}): Promise<string[]> {
  const { texts, contextBefore = [], signal } = options;
  if (texts.length === 0) return [];

  const apiKey = loadGeminiApiKey().trim();
  if (!apiKey) {
    throw new Error('Please enter a Gemini API key in Live Captions settings.');
  }

  const contextSection =
    contextBefore.length > 0
      ? `Previous dialogue context (do NOT translate or include in output):\n${contextBefore
          .map((line) => `- ${line}`)
          .join('\n')}\n\n`
      : '';

  const prompt = [
    'You are an expert English-to-Vietnamese movie/video subtitle translator.',
    'Translate each numbered English line into natural, conversational Vietnamese.',
    'Keep pronouns consistent across lines based on the dialogue context, preserve tone/slang naturally, and keep each subtitle concise.',
    'Return ONLY a JSON array of Vietnamese strings with the EXACT same length and order as the input lines.',
    '',
    `${contextSection}English lines to translate (${texts.length} items):`,
    JSON.stringify(texts),
  ].join('\n');

  const response = await fetch(`${GEMINI_ENDPOINT}?key=${encodeURIComponent(apiKey)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.2,
        responseMimeType: 'application/json',
      },
    }),
  });

  if (!response.ok) {
    let detail = `Gemini API error (${response.status})`;
    try {
      const errBody = (await response.json()) as { error?: { message?: string } };
      if (errBody?.error?.message) {
        detail = errBody.error.message;
      }
    } catch {
      // ignore JSON parse failure
    }
    throw new Error(detail);
  }

  const data = (await response.json()) as {
    candidates?: Array<{
      content?: { parts?: Array<{ text?: string }> };
    }>;
  };

  const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ?? '';
  if (!rawText) {
    throw new Error('Gemini returned an empty translation.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    const match = rawText.match(/\[[\s\S]*\]/);
    if (!match) {
      throw new Error('Gemini returned unexpected format.');
    }
    parsed = JSON.parse(match[0]);
  }

  if (!Array.isArray(parsed)) {
    throw new Error('Gemini translation response was not an array.');
  }

  return texts.map((src, idx) => {
    const val = parsed[idx];
    return typeof val === 'string' && val.trim() ? val.trim() : src;
  });
}
