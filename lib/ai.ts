import { GEMINI_MODEL, getGemini, getScheduleGemini, resolveScheduleApiKey, withGeminiRetry } from '@/lib/gemini';
import {
  AiUnavailableError,
  DeepSeekError,
  errorText,
  isQuotaError,
  parseModelList,
  runWithFallback,
  tryModels,
  type AiProvider,
} from '@/lib/ai-fallback';

// ---------------------------------------------------------------------------
// All AI goes through here: DeepSeek first, Gemini as the backup.
//   purpose 'general'  -> DeepSeek, then GEMINI_API_KEY
//   purpose 'schedule' -> DeepSeek, then GEMINI_SCHEDULE_API_KEY (never the main Gemini key)
// ---------------------------------------------------------------------------

const DEEPSEEK_URL = 'https://api.deepseek.com/chat/completions';
const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * Gemini backup models, tried in order when one is overloaded (503), out of
 * per-model quota (429) or not available to the key (404). Override with
 * GEMINI_MODELS / GEMINI_SCHEDULE_MODELS (comma-separated).
 * gemini-2.5-flash only works on older projects (the main key); new projects skip it.
 */
const DEFAULT_GEMINI_MODELS = [GEMINI_MODEL, 'gemini-3.8-flash', 'gemini-2.5-flash'];

export function geminiModels(purpose: AiPurpose, env: Record<string, string | undefined> = process.env): string[] {
  return parseModelList(purpose === 'schedule' ? env.GEMINI_SCHEDULE_MODELS : env.GEMINI_MODELS, DEFAULT_GEMINI_MODELS);
}

export type AiPurpose = 'general' | 'schedule';

export interface AiRequest {
  purpose: AiPurpose;
  prompt: string;
  /** Optional image (base64, no data: prefix). */
  image?: { base64: string; mimeType: string };
  /** Ask for a JSON object back. The prompt itself should describe the shape. */
  json?: boolean;
  /** Extra JSON schema enforcement on the Gemini backup. */
  geminiJsonSchema?: unknown;
  temperature?: number;
  timeoutMs?: number;
}

export interface AiResponse {
  text: string;
  provider: AiProvider;
}

function cleanKey(raw: string | undefined): string | null {
  const key = raw?.replace(/"/g, '').trim();
  return key || null;
}

export function resolveDeepSeekApiKey(env: Record<string, string | undefined> = process.env): string | null {
  return cleanKey(env.DEEPSEEK_API_KEY);
}

export function deepSeekModel(env: Record<string, string | undefined> = process.env): string {
  return cleanKey(env.DEEPSEEK_MODEL) ?? 'deepseek-flash';
}

/** Whether any provider can serve this purpose. */
export function isAiConfigured(purpose: AiPurpose): boolean {
  if (resolveDeepSeekApiKey()) return true;
  return purpose === 'schedule' ? resolveScheduleApiKey() !== null : cleanKey(process.env.GEMINI_API_KEY) !== null;
}

async function callDeepSeek(apiKey: string, req: AiRequest): Promise<string> {
  const content = req.image
    ? [
        { type: 'text', text: req.prompt },
        { type: 'image_url', image_url: { url: `data:${req.image.mimeType};base64,${req.image.base64}` } },
      ]
    : req.prompt;

  const res = await fetch(DEEPSEEK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: deepSeekModel(),
      messages: [{ role: 'user', content }],
      ...(req.json ? { response_format: { type: 'json_object' } } : {}),
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      stream: false,
    }),
    signal: AbortSignal.timeout(req.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  });

  if (!res.ok) {
    let detail = res.statusText;
    try {
      const body = await res.json();
      detail = body?.error?.message || detail;
    } catch {
      // keep statusText
    }
    throw new DeepSeekError(res.status, detail);
  }

  const body = await res.json();
  const text: unknown = body?.choices?.[0]?.message?.content;
  if (typeof text !== 'string' || !text.trim()) throw new DeepSeekError(502, 'Empty response');
  return text;
}

async function callGemini(req: AiRequest, model: string): Promise<string> {
  const client = req.purpose === 'schedule' ? getScheduleGemini() : getGemini();
  const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [];
  if (req.image) parts.push({ inlineData: { mimeType: req.image.mimeType, data: req.image.base64 } });
  parts.push({ text: req.prompt });

  const call = client.models.generateContent({
    model,
    contents: [{ role: 'user', parts }],
    config: {
      ...(req.json ? { responseMimeType: 'application/json' } : {}),
      ...(req.json && req.geminiJsonSchema ? { responseJsonSchema: req.geminiJsonSchema } : {}),
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    },
  });
  const timeout = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error(`Gemini ${model} request timed out`)), req.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  );
  const response = await Promise.race([call, timeout]);
  return response.text ?? '';
}

/** Generates text with DeepSeek, falling back to the Gemini key for this purpose. */
export async function generateAi(req: AiRequest): Promise<AiResponse> {
  const deepSeekKey = resolveDeepSeekApiKey();
  const geminiConfigured =
    req.purpose === 'schedule' ? resolveScheduleApiKey() !== null : cleanKey(process.env.GEMINI_API_KEY) !== null;

  const { result, provider } = await runWithFallback(
    deepSeekKey ? () => withGeminiRetry(() => callDeepSeek(deepSeekKey, req)) : null,
    // Try each Gemini model once; if all were busy, wait and run the chain one more time
    geminiConfigured
      ? () =>
          withGeminiRetry(
            async () => (await tryModels(geminiModels(req.purpose), model => callGemini(req, model))).result,
            [3000]
          )
      : null
  );
  return { text: result, provider };
}

/** A message about an AI failure that is safe to show users. */
export function describeAiError(e: unknown, feature = 'AI summary'): string {
  console.error(`${feature} error:`, errorText(e));
  const errors = e instanceof AiUnavailableError ? [e.primaryError, e.backupError] : [e];
  if (errors.every(isQuotaError)) {
    return `${feature} unavailable: the AI service quota has been reached. Try again later.`;
  }
  if (errors.some(err => /not configured|API key|API_KEY|\b401\b/i.test(errorText(err)))) {
    return `${feature} unavailable: the AI service is not configured correctly. Please contact the administrator.`;
  }
  return `${feature} generation failed. Please try again later.`;
}
