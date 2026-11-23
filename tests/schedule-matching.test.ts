import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchEntries, normalizeKey, type AssignmentCandidate } from '../lib/schedule-matching.ts';

const c = (id: string, subjectCode: string, sectionName: string, professorName: string, subjectName = 'Subject ' + subjectCode): AssignmentCandidate =>
  ({ id, subjectCode, subjectName, sectionName, professorName });

const candidates = [
  c('ta1', 'IT-312', 'BSIT 3-A', 'Juan Dela Cruz', 'Software Engineering'),
  c('ta2', 'IT-312', 'BSIT 3-B', 'Maria Santos', 'Software Engineering'),
  c('ta3', 'GE-104', 'BSN 2-B', 'Ana Reyes', 'Purposive Communication'),
  c('ta4', 'MATH 101', 'BSIT 1-A', 'Pedro Cruz', 'College Algebra'),
  c('ta5', 'MATH 101', 'BSIT 1-A', 'Lito Garcia', 'College Algebra'),
];

test('normalizes codes and sections', () => {
  assert.equal(normalizeKey(' it 312 '), 'IT312');
  assert.equal(normalizeKey('BSIT 3-A'), normalizeKey('bsit3a'));
});

test('a unique code matches even without a section', () => {
  const r = matchEntries([{ subjectCode: 'ge104' }], candidates);
  assert.deepEqual(r.matched.map(m => m.id), ['ta3']);
  assert.equal(r.unmatched.length, 0);
});

test('a shared code is narrowed by section', () => {
  const r = matchEntries([{ subjectCode: 'IT 312', section: 'BSIT3B' }], candidates);
  assert.deepEqual(r.matched.map(m => m.id), ['ta2']);
});

test('same code and section is narrowed by professor name', () => {
  const r = matchEntries([{ subjectCode: 'MATH101', section: 'BSIT 1-A', professorName: 'GARCIA, LITO M.' }], candidates);
  assert.deepEqual(r.matched.map(m => m.id), ['ta5']);
});

test('ambiguous or unknown rows are left unmatched', () => {
  const r = matchEntries([{ subjectCode: 'IT-312' }, { subjectCode: 'XYZ-999', subjectName: 'Unknown' }], candidates);
  assert.equal(r.matched.length, 0);
  assert.equal(r.unmatched.length, 2);
});

test('falls back to the subject title when the code is missing', () => {
  const r = matchEntries([{ subjectCode: '', subjectName: 'purposive communication' }], candidates);
  assert.deepEqual(r.matched.map(m => m.id), ['ta3']);
});

test('the same class is not matched twice', () => {
  const r = matchEntries([{ subjectCode: 'GE-104' }, { subjectCode: 'GE-104' }], candidates);
  assert.equal(r.matched.length, 1);
  assert.equal(r.unmatched.length, 1);
});
