import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NSTP_FORMS, OVERALL_ITEMS, OVERALL_TITLE, FEEDBACK_ITEMS, INSTRUCTIONS } from '../scripts/nstp-forms-data.mjs';

test('seven NSTP forms, each with 7 items and a unique subject code', () => {
  assert.equal(NSTP_FORMS.length, 7);
  for (const f of NSTP_FORMS) assert.equal(f.items.length, 7, f.title);
  assert.equal(new Set(NSTP_FORMS.map(f => f.subjectCode)).size, 7);
});

test('overall block is 10 items under the exact shared title', () => {
  assert.equal(OVERALL_TITLE, 'OVERALL FACILITATOR EVALUATION');
  assert.equal(OVERALL_ITEMS.length, 10);
  assert.equal(OVERALL_ITEMS[0], 'Maintains regular attendance during scheduled NSTP classes and activities.');
  assert.equal(FEEDBACK_ITEMS.length, 2);
});

test('instructions include the rating scale', () => {
  assert.match(INSTRUCTIONS, /RATING SCALE/);
  assert.match(INSTRUCTIONS, /N\/A - Not Applicable/);
});

test('no item has stray whitespace or a leading number', () => {
  const all = [...OVERALL_ITEMS, ...FEEDBACK_ITEMS, ...NSTP_FORMS.flatMap(f => f.items)];
  for (const s of all) {
    assert.equal(s, s.trim(), JSON.stringify(s));
    assert.doesNotMatch(s, /^\d+\s*[.)]/, s);
    assert.ok(s.length > 0);
  }
});
