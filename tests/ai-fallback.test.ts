import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AiUnavailableError, DeepSeekError, isQuotaError, parseJsonObject, runWithFallback } from '../lib/ai-fallback.ts';

const quiet = () => {};

test('uses DeepSeek when it works, without touching Gemini', async () => {
  let geminiCalls = 0;
  const r = await runWithFallback(async () => 'ds', async () => { geminiCalls++; return 'gm'; }, quiet);
  assert.deepEqual(r, { result: 'ds', provider: 'deepseek' });
  assert.equal(geminiCalls, 0);
});

test('falls back to Gemini when DeepSeek is out of balance (402)', async () => {
  const r = await runWithFallback(async () => { throw new DeepSeekError(402, 'Insufficient Balance'); }, async () => 'gm', quiet);
  assert.deepEqual(r, { result: 'gm', provider: 'gemini' });
});

test('falls back to Gemini when DeepSeek is rate limited (429)', async () => {
  const r = await runWithFallback(async () => { throw new DeepSeekError(429, 'Rate limit'); }, async () => 'gm', quiet);
  assert.equal(r.provider, 'gemini');
});

test('uses Gemini when no DeepSeek key is configured', async () => {
  const r = await runWithFallback(null, async () => 'gm', quiet);
  assert.equal(r.provider, 'gemini');
});

test('reports both failures when DeepSeek and Gemini fail', async () => {
  await assert.rejects(
    runWithFallback(async () => { throw new DeepSeekError(402, 'Insufficient Balance'); }, async () => { throw new Error('429 quota'); }, quiet),
    (e: unknown) => e instanceof AiUnavailableError && isQuotaError(e.primaryError) && isQuotaError(e.backupError)
  );
});

test('fails clearly when there is no Gemini backup', async () => {
  await assert.rejects(runWithFallback(async () => { throw new DeepSeekError(503, 'busy'); }, null, quiet), AiUnavailableError);
});

test('quota detection', () => {
  assert.equal(isQuotaError(new DeepSeekError(402, 'x')), true);
  assert.equal(isQuotaError(new DeepSeekError(429, 'x')), true);
  assert.equal(isQuotaError(new DeepSeekError(500, 'x')), false);
  assert.equal(isQuotaError(new Error('RESOURCE_EXHAUSTED')), true);
});

test('parses JSON with or without fences', () => {
  assert.deepEqual(parseJsonObject('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseJsonObject('Here: {"a":2} done'), { a: 2 });
  assert.throws(() => parseJsonObject('no json'));
});

import { AllModelsFailedError, parseModelList, shouldTryNextModel, tryModels } from '../lib/ai-fallback.ts';

test('moves to the next Gemini model when one is overloaded', async () => {
  const tried: string[] = [];
  const r = await tryModels(['a', 'b', 'c'], async m => {
    tried.push(m);
    if (m === 'a') throw new Error('{"error":{"code":503,"status":"UNAVAILABLE","message":"high demand"}}');
    return `answer from ${m}`;
  }, quiet);
  assert.deepEqual(r, { result: 'answer from b', model: 'b' });
  assert.deepEqual(tried, ['a', 'b']);
});

test('skips a model that is not available to the key (404)', async () => {
  const r = await tryModels(['old', 'new'], async m => {
    if (m === 'old') throw new Error('404 models/old is no longer available to new users');
    return 'ok';
  }, quiet);
  assert.equal(r.model, 'new');
});

test('stops at a bad key instead of trying every model', async () => {
  const tried: string[] = [];
  await assert.rejects(
    tryModels(['a', 'b'], async m => { tried.push(m); throw new Error('400 API key not valid'); }, quiet),
    AllModelsFailedError
  );
  assert.deepEqual(tried, ['a']);
});

test('reports every model when all are overloaded', async () => {
  await assert.rejects(
    tryModels(['a', 'b'], async () => { throw new Error('503 UNAVAILABLE'); }, quiet),
    (e: unknown) => e instanceof AllModelsFailedError && e.failures.length === 2 && /503/.test(e.message)
  );
});

test('which errors move on to the next model', () => {
  assert.equal(shouldTryNextModel(new Error('429 RESOURCE_EXHAUSTED')), true);
  assert.equal(shouldTryNextModel(new Error('Gemini x request timed out')), true);
  assert.equal(shouldTryNextModel(new Error('403 PERMISSION_DENIED')), false);
});

test('model list from env, with defaults', () => {
  assert.deepEqual(parseModelList(' "m1, m2 ,m1" ', ['d']), ['m1', 'm2']);
  assert.deepEqual(parseModelList('', ['d1', 'd2']), ['d1', 'd2']);
  assert.deepEqual(parseModelList(undefined, ['d']), ['d']);
});
