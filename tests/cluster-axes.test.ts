import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clusterAxes } from '../lib/cluster-axes.ts';

test('merges clusters with the same title into one axis', () => {
  assert.deepEqual(clusterAxes([
    { title: 'OVERALL FACILITATOR EVALUATION', order: 1 }, { title: 'SOCIAL MOBILIZATION', order: 2 },
    { title: 'OVERALL FACILITATOR EVALUATION', order: 1 }, { title: 'VALUES AND VIRTUES', order: 2 },
  ]), ['OVERALL FACILITATOR EVALUATION', 'SOCIAL MOBILIZATION', 'VALUES AND VIRTUES']);
});

test('drops comment sections', () => {
  assert.deepEqual(clusterAxes([{ title: 'Student Comments', order: 3 }, { title: 'Cluster 1: Teaching', order: 1 }]), ['Cluster 1: Teaching']);
});

test('keeps a rated cluster whose title mentions feedback', () => {
  assert.deepEqual(clusterAxes([{ title: 'Assessment and Feedback', order: 2 }, { title: 'Cluster 1: Teaching', order: 1 }]), ['Cluster 1: Teaching', 'Assessment and Feedback']);
});

test('sorts by the lowest order seen for a title, ties by first seen', () => {
  assert.deepEqual(clusterAxes([
    { title: 'B', order: 2 }, { title: 'A', order: 3 }, { title: 'C', order: 2 }, { title: 'A', order: 1 },
    { title: 'Comments and Suggestions', order: 0 },
  ]), ['A', 'B', 'C']);
  assert.deepEqual(clusterAxes([]), []);
});
