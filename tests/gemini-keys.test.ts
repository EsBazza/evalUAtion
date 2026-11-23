import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveScheduleApiKey } from '../lib/gemini.ts';

test('schedule reading never falls back to the main Gemini key', () => {
  assert.equal(resolveScheduleApiKey({ GEMINI_API_KEY: 'main-key' }), null);
});

test('schedule reading uses only its own key', () => {
  assert.equal(resolveScheduleApiKey({ GEMINI_API_KEY: 'main-key', GEMINI_SCHEDULE_API_KEY: '"schedule-key" ' }), 'schedule-key');
});

test('a blank schedule key counts as not configured', () => {
  assert.equal(resolveScheduleApiKey({ GEMINI_SCHEDULE_API_KEY: '  ' }), null);
});
