// Shared Gemini REST API helper with model fallback & optional Google Search grounding

const GEMINI_MODELS = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-2.5-flash-lite'];

export interface GeminiJsonOptions {
  useGoogleSearch?: boolean;
  temperature?: number;
  maxOutputTokens?: number;
  timeoutMs?: number;
}

function parseJsonFromText<T>(rawText: string): T | null {
  if (!rawText) return null;
  const cleaned = rawText
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    return JSON.parse(cleaned) as T;
  } catch {
    // Attempt to extract the first JSON object in the response
    const objMatch = cleaned.match(/\{[\s\S]*\}/);
    if (objMatch) {
      try {
        return JSON.parse(objMatch[0]) as T;
      } catch {
        return null;
      }
    }
    return null;
  }
}

export async function callGeminiJSON<T = Record<string, unknown>>(
  prompt: string,
  options: GeminiJsonOptions = {}
): Promise<T | null> {
  const geminiKey = process.env.GEMINI_API_KEY;
  if (!geminiKey || geminiKey === 'your_gemini_api_key_here') {
    return null;
  }

  const {
    useGoogleSearch = false,
    temperature = 0.1,
    maxOutputTokens = 1024,
    timeoutMs = 8000,
  } = options;

  for (const model of GEMINI_MODELS) {
    try {
      const requestBody: Record<string, unknown> = {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature,
          maxOutputTokens,
          ...(useGoogleSearch ? {} : { responseMimeType: 'application/json' }),
        },
      };

      if (useGoogleSearch) {
        requestBody.tools = [{ google_search: {} }];
      }

      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiKey}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(timeoutMs),
          body: JSON.stringify(requestBody),
        }
      );

      if (!res.ok) continue;

      const data = await res.json();
      const parts = data.candidates?.[0]?.content?.parts || [];
      const textResponse = parts
        .map((p: { text?: string }) => p.text || '')
        .join('\n')
        .trim();

      const parsed = parseJsonFromText<T>(textResponse);
      if (parsed) {
        return parsed;
      }
    } catch {
      // Try next Gemini model
    }
  }

  return null;
}
