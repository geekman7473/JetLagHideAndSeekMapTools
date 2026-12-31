import test from 'node:test';
import assert from 'node:assert/strict';
import { capFor, zoneStatus, toVec, fromVec, distanceM, circleOutline, bisector, EARTH_M } from '../js/geo.js';

// Small seeded generator so failures can be reproduced.
let seed = 7;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const offset = ([lat, lng], m, brg) => {
  const dy = (m * Math.cos(brg)) / 111195, dx = (m * Math.sin(brg)) / (111195 * Math.cos(lat * Math.PI / 180));
  return [lat + dy, lng + dx];
};
const HOME = [41.88, -87.63];
const truth = (q, p) => q.type === 'radar'
  ? (distanceM(q.center, p) <= q.radiusM) === (q.answer === 'yes')
  : (distanceM(q.b, p) < distanceM(q.a, p)) === (q.answer === 'hotter');

test('known distance: one degree of latitude', () => {
  assert.ok(Math.abs(distanceM([0, 0], [1, 0]) - 111195) < 1);
});

test('radar keeps a station whose zone overlaps the circle edge', () => {
  const zone = 402 / EARTH_M, r = 1609;
  const at = (m) => toVec(offset(HOME, m, 1));
  const yes = [capFor({ type: 'radar', center: HOME, radiusM: r, answer: 'yes' })];
  const no = [capFor({ type: 'radar', center: HOME, radiusM: r, answer: 'no' })];
  assert.deepEqual([1100, 1700, 2100].map((m) => zoneStatus(at(m), zone, yes)), ['full', 'partial', 'out']);
  assert.deepEqual([1100, 1700, 2100].map((m) => zoneStatus(at(m), zone, no)), ['out', 'partial', 'full']);
});

test('hotter keeps the end side, colder the start side', () => {
  const q = { type: 'thermometer', a: HOME, b: offset(HOME, 5000, 0) };
  const zone = 402 / EARTH_M, north = toVec(offset(HOME, 9000, 0)), south = toVec(offset(HOME, -4000, 0));
  assert.equal(zoneStatus(north, zone, [capFor(q, 'hotter')]), 'full');
  assert.equal(zoneStatus(south, zone, [capFor(q, 'hotter')]), 'out');
  assert.equal(zoneStatus(south, zone, [capFor(q, 'colder')]), 'full');
});

test('zones cut by several questions match brute-force sampling', () => {
  const seen = { full: 0, partial: 0, out: 0 };
  let slivers = 0;
  for (let i = 0; i < 1500; i++) {
    const s = [rnd() * 130 - 65, rnd() * 360 - 180], zoneM = 402 + rnd() * 402;
    const qs = Array.from({ length: 2 + Math.floor(rnd() * 3) }, () => {
      if (rnd() < 0.5) {
        const radiusM = 300 * 10 ** (rnd() * 2.7);
        return { type: 'radar', radiusM, answer: rnd() < 0.5 ? 'yes' : 'no',
          center: offset(s, Math.max(0, radiusM + (rnd() - 0.5) * 2 * zoneM), rnd() * 6.283) };
      }
      const brg = rnd() * 6.283, half = 400 + rnd() * 4000, mid = offset(s, rnd() * zoneM, rnd() * 6.283);
      return { type: 'thermometer', a: offset(mid, half, brg), b: offset(mid, -half, brg), answer: rnd() < 0.5 ? 'hotter' : 'colder' };
    });
    const got = zoneStatus(toVec(s), zoneM / EARTH_M, qs.map((q) => capFor(q)));
    seen[got]++;
    let hits = 0, n = 0;
    for (let ring = 0; ring <= 24; ring++) for (let k = 0; k < 48; k++, n++) {
      const p = offset(s, (ring / 24) * zoneM * 0.999, (k / 48) * 6.283);
      if (qs.every((q) => truth(q, p))) hits++;
    }
    if (got === 'out') assert.equal(hits, 0, `case ${i} ruled out a reachable zone`);
    if (got === 'full') assert.equal(hits, n, `case ${i}`);
    if (got === 'partial' && hits === 0) slivers++;
  }
  assert.ok(seen.partial > 200 && seen.out > 200, JSON.stringify(seen));
  // Sampling may miss a thin sliver, but only rarely.
  assert.ok(slivers < 60, `${slivers} partial zones had no sampled point`);
});

test('outlines lie where they should, including across the antimeridian', () => {
  for (const c of [HOME, [-17, 179.9], [64, -22]]) {
    const ring = circleOutline(c, 160934);
    for (const p of ring) assert.ok(Math.abs(distanceM(c, p) - 160934) < 1);
    for (let i = 1; i < ring.length; i++) assert.ok(Math.abs(ring[i][1] - ring[i - 1][1]) < 5);
    const b = offset(c, 5000, 2);
    for (const p of bisector(c, b)) assert.ok(Math.abs(distanceM(c, p) - distanceM(b, p)) < 0.01);
  }
  assert.deepEqual(fromVec(toVec([10, 20])).map((x) => +x.toFixed(9)), [10, 20]);
});
