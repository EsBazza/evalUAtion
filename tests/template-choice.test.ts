import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chooseTemplateId } from '../lib/template-choice.ts';

test('subject form wins over department and level forms', () => {
  assert.equal(chooseTemplateId({ subjectLinked: 's', departmentOverride: 'd', levelGlobal: 'g' }), 's');
});

test('falls back to department override, then level form', () => {
  assert.equal(chooseTemplateId({ subjectLinked: null, departmentOverride: 'd', levelGlobal: 'g' }), 'd');
  assert.equal(chooseTemplateId({ subjectLinked: null, departmentOverride: null, levelGlobal: 'g' }), 'g');
  assert.equal(chooseTemplateId({ subjectLinked: null, departmentOverride: null, levelGlobal: null }), null);
});
