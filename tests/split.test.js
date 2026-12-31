import test from 'node:test';
import assert from 'node:assert/strict';
import { samplePoints, splitOf, uneven, halfway } from '../js/split.js';
import { available } from '../js/solver.js';
import { setGame, prepare, settle, solve, progress } from '../js/compare.js';
import { capFor, toVec, distanceM, EARTH_M } from '../js/geo.js';
import { RADAR, toMetres } from '../js/rules.js';

const HOME = [47.6, -122.3], R = 400, rad = R / EARTH_M, NONE = { caps: [], fields: [], tests: [] };
const east = ([lat, lng], m) => [lat, lng + m / (111194.9 * Math.cos(lat * Math.PI / 180))];
const station = (id, pos) => ({ id, name: id, pos, vec: toVec(pos), lines: [], types: ['metro'] });
const radar = (center, radiusM, answer) => ({ caps: [capFor({ type: 'radar', center, radiusM }, answer)], fields: [], tests: [] });
const close = (got, want, off, what) => assert.ok(Math.abs(got - want) <= off, `${what}: ${got}, not ${want}`);

test('shares match the exact area of circles, at any latitude', () => {
  for (const at of [HOME, [0.01, 30], [-65, 179.9]]) {
    const points = samplePoints([station('a', at)], NONE, rad);
    assert.ok(points.length > 2000 && points.length < 4500, `${points.length} points`);
    const [inside, outside] = splitOf(points, radar(at, 200, 'yes'));
    close(inside, 0.25, 0.01, 'a circle half as wide');
    close(inside + outside, 1, 1e-9, 'both together');
  }
});

test('zones that overlap count once, and earlier answers are left out', () => {
  const two = [station('a', HOME), station('b', HOME)], far = station('c', east(HOME, 5000));
  const [near] = splitOf(samplePoints([...two, far], NONE, rad), radar(HOME, 1000, 'yes'));
  close(near, 0.5, 0.015, 'two zones on one spot against one elsewhere');
  // Only a small part of the zone is left. It still gets enough points to split.
  const sliver = samplePoints([far], { ...NONE, caps: radar(far.pos, 80, 'yes').caps }, rad);
  assert.ok(sliver.length > 1500, `${sliver.length} points`);
  assert.ok(sliver.every((p) => distanceM(p.pos, far.pos) <= 80.01));
  assert.deepEqual(samplePoints([], NONE, rad), []);
});

test('for a question about the station, a spot in two zones can stay in play either way', () => {
  const all = [station('a', HOME), station('b', HOME), station('c', east(HOME, 5000))], points = samplePoints(all, NONE, rad);
  const [yes, no] = splitOf(points, { ...NONE, tests: [(s) => s.id === 'a'] });
  close(yes, 0.5, 0.015, 'yes');
  close(no, 1, 1e-9, 'no');
  close(uneven([yes, no]), 0.5, 1e-9, 'so it may tell nothing');
  assert.ok(uneven([0.5, 0.5]) < uneven([0.4, 0.6]) && uneven([0.4, 0.6]) === uneven([0.6, 0.4]));
});

test('the chosen radar distance halves what is left', () => {
  const points = samplePoints(Array.from({ length: 40 }, (_, i) => station(`s${i}`, east(HOME, i * 900))), NONE, rad);
  for (const units of ['mi', 'km']) {
    const [inside] = splitOf(points, radar(HOME, halfway(points, HOME, units), 'yes'));
    close(inside, 0.5, 0.02, units);
  }
});

test('questions already asked are not offered, and never a thermometer', () => {
  const line = (label) => ({ label, colour: '#123456' });
  setGame([{ hole: false, pts: [[47.5, -122.4], [47.7, -122.4], [47.7, -122.2], [47.5, -122.2]] }], [{ ...station('a', HOME), lines: [line('1'), line('2')] }]);
  const state = { questions: [], units: 'mi', outside: false, counts: { museum: { x: false } } };
  const all = available(state, HOME, 3456), names = (list) => list.map(({ q }) => [q.type, q.category ?? Math.round(q.radiusM), q.line?.label].join(' ').trim());
  assert.equal(names(all).filter((n) => n.startsWith('radar')).length, RADAR.length + 1);
  assert.deepEqual(names(all).filter((n) => n.includes(' line ')), ['matching line 1', 'matching line 2']);
  assert.equal(all.length, 10 + 19 + 2 + 22);
  assert.ok(!names(all).some((n) => n.startsWith('thermometer')));
  assert.deepEqual(all.find(({ q }) => q.category === 'museum').q.counts, { x: false }); // house rules hold
  state.questions = [{ type: 'radar', radiusM: toMetres(3, 'mi') }, { type: 'radar', radiusM: 777 }, { type: 'matching', category: 'museum' }, { type: 'matching', category: 'line', line: line('1') }, { type: 'thermometer' }];
  const left = names(available(state, HOME, 3456));
  assert.equal(left.length, all.length - 5);
  for (const gone of ['radar 4828', 'radar 3456', 'matching museum', 'matching line 2']) assert.ok(names(all).includes(gone) && !left.includes(gone), gone);
  assert.ok(left.includes('measuring museum'));
  // Radars asked in miles stay asked after switching to kilometres.
  assert.equal(names(available({ ...state, units: 'km' }, HOME, 3456)).filter((n) => n.startsWith('radar')).length, RADAR.length - 1);
});

test('everyone waiting for the same places is told, and a missing division gives null', async (t) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  let go;
  const gate = new Promise((r) => { go = r; });
  globalThis.fetch = async () => { await gate; return new Response('?r\t?l\t?name\t?en\n<https://www.openstreetmap.org/relation/1>\t"4"\t"Washington"\t\n'); };
  setGame([{ hole: false, pts: [[47.5, -122.41], [47.7, -122.41], [47.7, -122.2], [47.5, -122.2]] }], []);
  const ask = () => ({ type: 'measuring', category: 'border4', center: HOME }), one = ask(), two = ask(), told = [];
  const both = Promise.all([one, two].map((q, i) => new Promise((r) => prepare(q, true, () => { told.push(i); r(); }))));
  assert.ok(progress(two, true).busy);
  go();
  await both;
  assert.deepEqual(told.sort(), [0, 1]);
  settle(two);
  assert.equal(two.level, null);
  assert.deepEqual(solve(two), { none: true });
});
