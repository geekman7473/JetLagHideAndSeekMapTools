import test from 'node:test';
import assert from 'node:assert/strict';
import * as A from '../js/area.js';

const sq = (s, w, n, e, hole = false) => ({ hole, pts: [[n, w], [n, e], [s, e], [s, w]] });

test('islands are inside, gaps are not', () => {
  const inside = A.insideTest([sq(0, 0, 10, 10), sq(4, 4, 6, 6, true), sq(20, 20, 21, 21)]);
  assert.deepEqual([[1, 1], [5, 5], [20.5, 20.5], [15, 15]].map(inside), [true, false, true, false]);
});

test('area of a one-degree square at the equator, minus a gap', () => {
  assert.ok(Math.abs(A.areaKm2([sq(0, 0, 1, 1)]) - 12364) < 5);
  assert.ok(Math.abs(A.areaKm2([sq(0, 0, 1, 1), sq(0.25, 0.25, 0.75, 0.75, true)]) - 12364 * 0.75) < 5);
});

test('far-apart parts keep separate boxes, neighbours share one', () => {
  const mainland = sq(25, -125, 49, -67), hawaii = sq(19, -160, 22, -155), key = sq(24.5, -82, 25.2, -80);
  const boxes = A.coverBoxes([mainland, hawaii, key]);
  assert.equal(boxes.length, 2);
  assert.ok(A.boxesCover(boxes, [A.boundsOf(key.pts)]));
  assert.ok(!A.boxesCover(boxes, [{ s: 10, w: -125, n: 20, e: -120 }]));
  const many = Array.from({ length: 40 }, (_, i) => sq(i, i * 4, i + 0.1, i * 4 + 0.1));
  assert.ok(A.coverBoxes(many).length <= 6);
});

test('dragging one handle bends detail and leaves the neighbours fixed', () => {
  const pts = [[0, 0], [0, 1], [0, 2], [0, 3], [0, 4], [-5, 2]];
  const out = A.bendRing(pts, 0, 2, 4, [1, 0]);
  assert.deepEqual(out, [[0, 0], [0.5, 1], [1, 2], [0.5, 3], [0, 4], [-5, 2]]);
  const wrapped = A.bendRing(pts, 5, 0, 1, [0, -1]); // neighbours wrap past the start
  assert.deepEqual([wrapped[5], wrapped[0], wrapped[1]], [[-5, 2], [0, -1], [0, 1]]);
});

test('removing a handle straightens the edge, also across the start', () => {
  const pts = [0, 1, 2, 3, 4, 5].map((i) => [i, 0]);
  assert.deepEqual(A.straighten(pts, 1, 4).map((p) => p[0]), [0, 1, 4, 5]);
  assert.deepEqual(A.straighten(pts, 4, 1).map((p) => p[0]), [1, 2, 3, 4]);
});

test('thinned outlines respect the limit and keep the shape', () => {
  const pts = Array.from({ length: 900 }, (_, i) => [10 + Math.sin(i / 143.24), 20 + Math.cos(i / 143.24)]);
  const out = A.simplifyRing(pts, 50);
  assert.ok(out.length <= 50 && out.length > 8);
  assert.ok(Math.abs(A.areaKm2([{ pts: out }]) / A.areaKm2([{ pts }]) - 1) < 0.02);
});
