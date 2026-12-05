import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeScore } from '../lib/score-normalize.ts';

test('maps a 1-5 scale onto 0-100', () => {
  assert.equal(normalizeScore('SCALE_1_TO_5', 1), 0);
  assert.equal(normalizeScore('SCALE_1_TO_5', 5), 100);
});

test('maps a 0-4 scale onto 0-100', () => {
  assert.equal(normalizeScore('SCALE_0_TO_4', 2), 50);
});

test('returns null for non-scale criteria', () => {
  assert.equal(normalizeScore('TEXT_LONG', 3), null);
});
