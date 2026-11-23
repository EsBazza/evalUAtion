// Pure provider-fallback logic (no SDKs, no env), so it is unit tested.

export type AiProvider = 'deepseek' | 'gemini';

/** An error from the DeepSeek HTTP API, keeping its status code. */
export class DeepSeekError extends Error {
  status: number;
  constructor(status: number, message: string) {
    // The status is in the message so the shared retry check can see 429/5xx
    super(`DeepSeek ${status}: ${message}`);
    this.name = 'DeepSeekError';
    this.status = status;
  }
}

/** Thrown when neither DeepSeek nor the Gemini backup produced an answer. */
export class AiUnavailableError extends Error {
  primaryError: unknown;
  backupError: unknown;
  constructor(primaryError: unknown, backupError: unknown) {
    super(`All AI providers failed. DeepSeek: ${errorText(primaryError)} | Gemini: ${errorText(backupError)}`);
    this.name = 'AiUnavailableError';
    this.primaryError = primaryError;
    this.backupError = backupError;
  }
}

export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** True when a DeepSeek failure means it is out of balance or rate limited. */
export function isQuotaError(e: unknown): boolean {
  if (e instanceof DeepSeekError) return e.status === 402 || e.status === 429;
  return /\b(402|429)\b|insufficient balance|quota|RESOURCE_EXHAUSTED/i.test(errorText(e));
}

/**
 * Runs DeepSeek first. If it fails for any reason (no balance, rate limit,
 * outage, timeout, bad or missing key), logs why and runs the Gemini backup.
 */
export async function runWithFallback<T>(
  primary: (() => Promise<T>) | null,
  backup: (() => Promise<T>) | null,
  log: (msg: string) => void = console.warn
): Promise<{ result: T; provider: AiProvider }> {
  let primaryError: unknown = new Error('DEEPSEEK_API_KEY is not configured.');
  if (primary) {
    try {
      return { result: await primary(), provider: 'deepseek' };
    } catch (e) {
      primaryError = e;
      log(`DeepSeek failed${isQuotaError(e) ? ' (quota/balance)' : ''}, falling back to Gemini: ${errorText(e)}`);
    }
  }
  if (!backup) throw new AiUnavailableError(primaryError, new Error('Gemini backup key is not configured.'));
  try {
    return { result: await backup(), provider: 'gemini' };
  } catch (e) {
    throw new AiUnavailableError(primaryError, e);
  }
}

/** Parses a JSON object from model output, tolerating ```json fences or stray text. */
export function parseJsonObject(text: string): unknown {
  const cleaned = text.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (!match) throw new Error('AI output is not JSON');
    return JSON.parse(match[0]);
  }
}

/** Thrown when every Gemini model in the chain failed. Keeps each model's error. */
export class AllModelsFailedError extends Error {
  failures: { model: string; error: unknown }[];
  constructor(failures: { model: string; error: unknown }[]) {
    super(`All Gemini models failed: ${failures.map(f => `${f.model}: ${errorText(f.error)}`).join(' | ')}`);
    this.name = 'AllModelsFailedError';
    this.failures = failures;
  }
}

/**
 * True when trying a DIFFERENT model may help: overloaded (503/500/502/504),
 * per-model quota (429), model unavailable for this key (404), timeouts and network errors.
 * Bad keys or bad requests (400/401/403) are not model-specific, so they stop the chain.
 */
export function shouldTryNextModel(e: unknown): boolean {
  const msg = errorText(e);
  if (/\b(400|401|403)\b|API key not valid|PERMISSION_DENIED|INVALID_ARGUMENT/i.test(msg)) return false;
  return /\b(404|429|500|502|503|504)\b|UNAVAILABLE|overloaded|high demand|RESOURCE_EXHAUSTED|NOT_FOUND|no longer available|timed out|fetch failed|ECONNRESET/i.test(msg);
}

/** Tries each model in order until one answers. */
export async function tryModels<T>(
  models: string[],
  call: (model: string) => Promise<T>,
  log: (msg: string) => void = console.warn
): Promise<{ result: T; model: string }> {
  const failures: { model: string; error: unknown }[] = [];
  for (const model of models) {
    try {
      return { result: await call(model), model };
    } catch (e) {
      failures.push({ model, error: e });
      if (!shouldTryNextModel(e)) break;
      log(`Gemini model ${model} failed, trying the next model: ${errorText(e).slice(0, 200)}`);
    }
  }
  throw new AllModelsFailedError(failures);
}

/** Parses a comma-separated model list, falling back to the defaults. */
export function parseModelList(raw: string | undefined, defaults: string[]): string[] {
  const list = (raw ?? '').replace(/"/g, '').split(',').map(m => m.trim()).filter(Boolean);
  return list.length > 0 ? [...new Set(list)] : defaults;
}
