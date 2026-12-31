import test from 'node:test';
import assert from 'node:assert/strict';
import { Shapes } from '../js/shapes.js';
import { regionOf } from '../js/region.js';
import { capFor, zoneStatus, zoneGrid, toVec, distanceM, EARTH_M } from '../js/geo.js';
import { inRing } from '../js/area.js';
import { thin, merge, connect, bySea } from '../js/features.js';
import { readShape } from '../js/qlever.js';
import { CATEGORIES, categoriesFor, levelFor, metresHigh } from '../js/categories.js';
import { setGame, zonesOf, landOf, prepare, solve, offered, leftOut } from '../js/compare.js';
import { formatHeight, formatIn, fromUnit } from '../js/rules.js';

let seed = 11;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const spot = () => [47.4 + rnd() * 0.4, -122.5 + rnd() * 0.5];
const BOX = { s: 47.4, n: 47.8, w: -122.5, e: -122 };
const dot = (pos) => ({ parts: [[pos]] });

/** Distance to a line on a small flat patch, close enough to check against. */
function flat(parts, [lat, lng]) {
  const k = Math.cos(lat * Math.PI / 180) * 111195, xy = ([a, b]) => [(b - lng) * k, (a - lat) * 111195];
  let best = Infinity;
  for (const part of parts) for (let i = 1; i < part.length; i++) {
    const [ax, ay] = xy(part[i - 1]), [bx, by] = xy(part[i]), dx = bx - ax, dy = by - ay;
    const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy || 1)));
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return best;
}

test('nearest place matches a full search', () => {
  const places = Array.from({ length: 400 }, spot), shapes = new Shapes(places.map(dot));
  for (let i = 0; i < 300; i++) {
    const p = spot(), all = places.map((q) => distanceM(p, q)), best = Math.min(...all), hit = shapes.nearest(p);
    assert.equal(hit.index, all.indexOf(best));
    assert.ok(Math.abs(hit.m - best) < 0.01);
  }
});

test('distance to lines matches flat geometry nearby', () => {
  const lines = Array.from({ length: 60 }, () => { let p = spot(); return Array.from({ length: 8 }, () => (p = [p[0] + (rnd() - 0.5) * 0.02, p[1] + (rnd() - 0.5) * 0.02])); });
  const shapes = new Shapes(lines.map((l) => ({ parts: [l] })));
  for (let i = 0; i < 200; i++) {
    const p = spot(), want = flat(lines, p), got = shapes.nearest(p).m;
    if (want < 5000) assert.ok(Math.abs(got - want) < 0.5 + want * 0.001, `${got} and ${want}`);
  }
});

test('inside an outline or at sea the distance is negative', () => {
  const ring = (lat, lng, r) => Array.from({ length: 41 }, (_, i) => [lat + r * Math.sin(i / 20 * Math.PI), lng + r * Math.cos(i / 20 * Math.PI)]);
  const lake = { closed: true, parts: [ring(47.6, -122.3, 0.05), ring(47.6, -122.3, 0.01)] }; // with an island
  const s = new Shapes([lake]);
  assert.ok(s.reach(toVec([47.63, -122.3])) < 0 && s.nearest([47.63, -122.3]).m === 0);
  assert.ok(Math.abs(s.reach(toVec([47.6, -122.3])) * EARTH_M - 749) < 5); // 0.01 degrees of longitude
  // Land lies on the left of a coast: north of a line drawn westwards is sea.
  const coast = new Shapes([{ sea: true, parts: [[[47.6, -122], [47.62, -122.2], [47.6, -122.4]]] }]);
  assert.ok(coast.reach(toVec([47.7, -122.2])) < 0);
  assert.ok(coast.reach(toVec([47.5, -122.2])) * EARTH_M > 9000);
  assert.ok(coast.reach(toVec([47.6201, -122.2])) < 0); // straight above the corner
  assert.ok(coast.reach(toVec([47.6199, -122.2])) > 0);
  // A river mouth that reaches out to sea does not make the water around it land.
  const river = { closed: true, parts: [[[47.6, -122.21], [47.63, -122.21], [47.63, -122.19], [47.6, -122.19], [47.6, -122.21]]] };
  assert.ok(new Shapes([coast.items[0], river]).reach(toVec([47.65, -122.2])) < 0);
});

const inRings = (rings, p) => rings.filter((r) => inRing(r, p)).length % 2 === 1;
const fields = () => {
  const places = Array.from({ length: 30 }, spot), all = new Shapes(places.map(dot)), D = 3000 / EARTH_M;
  const one = new Shapes([dot(places[0])]), rest = new Shapes(places.slice(1).map(dot));
  return {
    'within 3 km of a place': { field: { at: (v) => D - all.reach(v) }, truth: (p) => Math.min(...places.map((q) => distanceM(p, q))) - 3000 },
    'closest to the first place': { field: { at: (v) => (rest.reach(v) - one.reach(v)) / 2 },
      truth: (p) => distanceM(p, places[0]) - Math.min(...places.slice(1).map((q) => distanceM(p, q))) },
  };
};

test('the outline agrees with the distances', () => {
  for (let round = 0; round < 6; round++) {
    for (const [name, { field, truth }] of Object.entries(fields())) {
      const rings = regionOf(field, BOX);
      for (let i = 0; i < 400; i++) {
        const p = spot(), t = truth(p);
        if (Math.abs(t) > 60) assert.equal(inRings(rings, p), t < 0, `${name} at ${p}, ${t} m off the edge`);
      }
    }
  }
});

test('outlines close even where the distances jump', () => {
  // A coast that breaks off half way: which side is sea changes suddenly beyond its end.
  const coast = new Shapes([{ sea: true, parts: [[[47.6, -122.02], [47.61, -122.2]]] }]);
  const rings = regionOf({ at: (v) => -coast.reach(v) }, BOX);
  assert.ok(rings.length);
  for (const ring of rings) for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length];
    assert.ok(Math.abs(a[0] - b[0]) < 0.002 && Math.abs(a[1] - b[1]) < 0.002, `gap from ${a} to ${b}`);
  }
});

test('a region that covers everything or nothing', () => {
  assert.equal(regionOf({ at: () => -1 }, BOX).length, 0);
  const all = regionOf({ at: () => 1 }, BOX);
  assert.equal(all.length, 1);
  assert.ok(inRings(all, [47.401, -122.499]) && all[0].every((p) => p[2]));
  const rough = regionOf({ rough: true, at: ([, , z]) => z - Math.sin(47.6 * Math.PI / 180) }, BOX);
  assert.ok(inRings(rough, [47.61, -122.2]) && !inRings(rough, [47.59, -122.2]));
});

test('zones cut by places and circles match sampling', () => {
  const zone = 800 / EARTH_M, seen = { full: 0, partial: 0, out: 0 };
  for (let round = 0; round < 12; round++) {
    const { field, truth } = Object.values(fields())[round % 2], sign = round % 4 < 2 ? 1 : -1;
    const q = { type: 'radar', center: spot(), radiusM: 9000, answer: round % 3 ? 'yes' : 'no' }, caps = [capFor(q)];
    const ok = (p) => truth(p) * sign < 0 && (distanceM(q.center, p) <= 9000) === (q.answer === 'yes');
    for (let i = 0; i < 40; i++) {
      const c = spot(), got = zoneStatus(toVec(c), zone, caps, [{ at: (v) => sign * field.at(v) }]);
      let yes = 0, no = 0;
      for (let k = 0; k < 500; k++) {
        const r = 799 * Math.sqrt(rnd()), a = rnd() * 7, p = [c[0] + (r * Math.cos(a)) / 111195, c[1] + (r * Math.sin(a)) / (111195 * Math.cos(c[0] * Math.PI / 180))];
        if (ok(p)) yes++; else no++;
      }
      seen[got]++;
      if (yes) assert.notEqual(got, 'out');
      if (no) assert.notEqual(got, 'full');
      if (yes > 25 && no > 25) assert.equal(got, 'partial');
      if (!yes) assert.ok(got === 'out' || got === 'partial');
    }
  }
  assert.ok(Object.values(seen).every((n) => n > 10), JSON.stringify(seen));
});

test('zones on a slope match sampling, alone and with a circle', () => {
  // Height rises to the north, one metre for every ten.
  const high = (v) => (Math.asin(v[2]) * 180 / Math.PI - 47.6) * 11119.5;
  const field = { rough: true, at: (v) => high(v) / EARTH_M, range: (v, rad) => { const all = zoneGrid(v, rad).map((p) => high(p) / EARTH_M); return [Math.min(...all), Math.max(...all)]; } };
  const at = (m) => toVec([47.6 + m / 111195, -122.3]), zone = 800 / EARTH_M;
  assert.deepEqual([-900, -300, 300, 900].map((m) => zoneStatus(at(m), zone, [], [field])), ['out', 'partial', 'partial', 'full']);
  const south = (m) => [capFor({ type: 'radar', center: [47.6 - 0.1, -122.3], radiusM: 11119.5 + m, answer: 'yes' })];
  assert.equal(zoneStatus(at(0), zone, south(-300), [field]), 'out'); // allowed parts do not meet
  assert.equal(zoneStatus(at(0), zone, south(300), [field]), 'partial');
});

test('a question asked from the water itself is settled quickly', () => {
  // Nobody can be closer than 0 m, so only the river itself is left: a line without width.
  const river = new Shapes([{ parts: [Array.from({ length: 200 }, (_, i) => [47.4 + i * 0.002, -122.3 + Math.sin(i) * 0.002])] }]);
  let calls = 0;
  const field = { at: (v) => { calls++; return -river.reach(v); } }, zone = 400 / EARTH_M;
  assert.equal(zoneStatus(toVec([47.6, -122.3]), zone, [], [field]), 'partial');
  assert.equal(zoneStatus(toVec([47.6, -122.2]), zone, [], [field]), 'out');
  assert.ok(calls < 300, `${calls} looks`);
});

test('shapes are read, thinned, merged and joined', () => {
  const s = readShape('MULTIPOLYGON(((-1.5 2,-1 2,-1 3,-1.5 2)),((5 6,7 8,9 1e1,5 6)))');
  assert.ok(s.closed);
  assert.deepEqual(s.parts[0][0], [2, -1.5]);
  assert.deepEqual(s.parts[1][2], [10, 9]);
  assert.equal(readShape('LINESTRING(1 2,3 4)').closed, false);
  assert.deepEqual(thin([[0, 0], [0, 0.00001], [0, 0.001], [0, 0.00101]], 50), [[0, 0], [0, 0.001], [0, 0.00101]]);
  const at = (id, name, lat, code) => ({ id, name, code, pos: [lat, 0] });
  assert.deepEqual(merge([at('node/1', 'Zoo', 0), at('way/2', 'zoo', 0.001), at('node/3', 'Zoo', 1), at('node/4', 'Old', 0, 'SEA'), at('way/5', 'New', 0.02, 'SEA')]).map((p) => p.id).sort(),
    ['node/3', 'way/2', 'way/5']);
  const g = connect([[[0, 0], [0, 1]], [[5, 5], [6, 6]], [[0, 1], [0, 2]], [[6, 6], [0, 9]]]);
  assert.ok(g[0] === g[2] && g[1] === g[3] && g[0] !== g[1]);
});

test('all categories of the rules sheet are there', () => {
  assert.equal(categoriesFor('matching').flatMap(([, ids]) => ids).length, 20);
  assert.equal(categoriesFor('measuring').flatMap(([, ids]) => ids).length, 22); // with the 3rd division border
  const { airport, consulate, water } = CATEGORIES;
  assert.equal(airport.doubt({ name: 'Grissom Air Reserve Base', iata: 'GUS' }), 'military');
  assert.equal(airport.doubt({ name: "Chicago O'Hare International Airport", iata: 'ORD', 'aerodrome:type': 'public' }), '');
  assert.equal(consulate.doubt({ name: 'Honorary Consul of Ireland' }), 'honorary');
  assert.equal(water.limit, 450);
  assert.deepEqual([1, 2, 3, 4].map((n) => levelFor(n, [2, 4, 6, 7, 8, 10])), [4, 6, 8, 10]); // Chicago
  assert.deepEqual([1, 2, 3, 4].map((n) => levelFor(n, [2, 4, 5, 6, 7, 10])), [4, 6, 7, 10]); // New York
});

test('a line question with hiding zones shown agrees with checking every station', () => {
  const area = [{ hole: false, pts: [[47.4, -122.5], [47.8, -122.5], [47.8, -122], [47.4, -122]] }], zone = 1500;
  const names = ['Red', 'Blue', 'Green'];
  const list = Array.from({ length: 140 }, (_, i) => { const pos = spot(); return { id: `s${i}`, name: 'x', pos, vec: toVec(pos), lines: names.filter(() => rnd() < 0.4).map((label) => ({ label, colour: null, routes: [names.indexOf(label) + 1] })) }; });
  setGame(area, list);
  const ask = (label, answer) => ({ type: 'matching', category: 'line', center: list[0].pos, line: { label, colour: null }, answer });
  for (const asked of [[ask('Red', 'yes')], [ask('Red', 'no')], [ask('Red', 'no'), ask('Blue', 'no')], [ask('Red', 'yes'), ask('Blue', 'no')], [ask('Green', 'no'), ask('Red', 'yes'), ask('Blue', 'yes')]]) {
    let left = list;
    const shades = asked.map((q) => {
      const [kept, cut] = zonesOf(q, left, zone, 2000), { test } = solve(q);
      left = left.filter((s) => test(s) === (q.answer === 'yes'));
      return (p) => (q.answer === 'yes' ? !inRings(kept, p) : inRings(cut, p));
    });
    const seen = [0, 0];
    for (let i = 0; i < 1500; i++) {
      const p = spot(), far = list.map((s) => distanceM(p, s.pos));
      if (far.some((m) => Math.abs(m - zone) < 60)) continue;
      // The hider can stand here if a station that fits is near, or if no station is and none has to be.
      const may = left.some((s) => far[list.indexOf(s)] < zone) || (asked.every((q) => q.answer === 'no') && far.every((m) => m > zone));
      const shaded = shades.some((f) => f(p));
      assert.equal(shaded, !may, `${asked.map((q) => q.line.label + q.answer)} at ${p}`);
      seen[+shaded]++;
    }
    assert.ok(seen[0] > 20 && seen[1] > 20, `${seen}`);
  }
});

test('a line question splits the land by the closest line', async (t) => {
  const area = [{ hole: false, pts: [[47.4, -122.5], [47.8, -122.5], [47.8, -122], [47.4, -122]] }];
  // Two lines are called 1. Only the one the seekers are on counts, with both its routes.
  const stop = (id, pos, ...routes) => ({ id, name: id.repeat(3), pos, vec: toVec(pos), lines: routes.length ? [{ label: '1', colour: 'red', routes }] : [] });
  const list = [stop('a', [47.45, -122.4], 11), stop('b', [47.55, -122.3], 11, 12), stop('c', [47.7, -122.35], 12), stop('d', [47.5, -122.1], 13), stop('ee', [47.72, -122.05])];
  const track = [[47.45, -122.402], [47.5, -122.34], [47.52, -122.36], [47.55, -122.3], [47.6, -122.2], [47.7, -122.352]];
  // The other line shares the first two stretches, then leaves. One more comes close, but outside the area.
  const other = [...track.slice(0, 3), [47.6, -122.45], [47.75, -122.4]], outside = [[47.5, -121.98], [47.7, -121.98]];
  const crossing = [[47.79, -122.05], [47.9, -122.05], [47.9, -121.9], [47.45, -121.97]]; // leaves near the corner, then runs beside the border
  const asked = [];
  t.mock.method(globalThis, 'fetch', async (_, { body }) => {
    asked.push(body.get('query'));
    const wkt = (pts) => `"LINESTRING(${pts.map(([lat, lng]) => `${lng} ${lat}`).join()})"`;
    return new Response(`?n\t?w\n<https://www.openstreetmap.org/way/1>\t${wkt(track.slice(0, 4))}\n<https://www.openstreetmap.org/way/2>\t${wkt(track.slice(3))}\n`);
  });
  setGame(area, list, [track, other, outside, crossing]);
  const q = { type: 'matching', category: 'line', center: [47.46, -122.39], line: { label: '1', colour: 'red' } };
  assert.equal(landOf(q, 2000), null); // nothing to draw yet, but the stations are known
  assert.deepEqual(list.filter(solve(q).test).map((s) => s.id), ['a', 'b', 'c']);
  await new Promise((done) => { prepare(q, true, done); });
  assert.equal(asked.length, 1);
  assert.deepEqual([11, 12, 13].map((id) => asked[0].includes(`relation/${id}>`)), [true, true, false]);

  const dense = (pts) => pts.slice(1).flatMap((b, i) => Array.from({ length: 301 }, (_, k) => pts[i].map((x, j) => x + ((b[j] - x) * k) / 300)));
  const least = (p, list) => Math.min(...list.map((x) => distanceM(p, x)));
  const check = (rings, mine, others) => {
    const seen = [0, 0];
    for (let i = 0; i < 1200; i++) {
      const p = spot(), gap = least(p, others) - least(p, mine);
      if (Math.abs(gap) < 60) continue; // too close to the edge to tell
      assert.equal(inRings(rings, p), gap > 0, `${p} is ${Math.round(gap)} m closer to the line asked about`);
      seen[+(gap > 0)]++;
    }
    assert.ok(seen[0] > 100 && seen[1] > 100, `${seen}`);
  };
  const at = (...ids) => list.filter((s) => ids.includes(s.id)).map((s) => s.pos);
  const mine = [...dense(track), ...at('a', 'b', 'c')];
  const away = [...dense([[47.79, -122.05], [47.8027, -122.05]]), ...dense(other).filter((p) => least(p, mine) > 25), ...at('d', 'ee')]; // where they share a track, it is a tie
  check(landOf(q, 2000), mine, away);
  // Unticking the middle stop hands the track around it to the other line.
  const skips = (p) => distanceM(p, list[1].pos) < Math.min(distanceM(p, list[0].pos), distanceM(p, list[2].pos));
  check(landOf({ ...q, counts: { b: false } }, 2000), mine.filter((p) => !skips(p)), [...away, ...mine.filter(skips)]);
  // The name of the closest station: three characters, or six.
  check(landOf({ type: 'matching', category: 'letters', center: [47.46, -122.39] }, 2000), at('a', 'b', 'c', 'd'), at('ee'));
});

test('heights are read in metres and shown in feet or metres', () => {
  assert.deepEqual(['135', '4392.5 m', '443 ft', "443'", 'high', undefined, '23015'].map((e) => { const m = metresHigh(e); return m == null ? null : +m.toFixed(1); }), [135, 4392.5, 135, 135, null, null, null]);
  assert.equal(formatHeight(135, 'mi'), '443 ft');
  assert.equal(formatHeight(135, 'km'), '135 m');
  assert.equal(formatHeight(fromUnit('high', 1000, 'mi'), 'mi'), '1,000 ft');
});

test('mountains below the height limit do not count', async (t) => {
  const peaks = [['Low', 47.6, -122.3, '100'], ['Mid', 47.7, -122.3, '400'], ['Unknown', 47.65, -122.2], ['Near outside', 47.82, -122.3, '500'], ['Far outside', 49.5, -121, '3000'], ['Unknown outside', 47.83, -122.31]];
  t.mock.method(globalThis, 'fetch', async (_, { body }) => {
    const q = body.get('query'), at = (i) => `<https://www.openstreetmap.org/node/${i + 1}>`;
    if (!q.includes('centroid')) return new Response(`?s\t?k\t?v\n${peaks.flatMap(([name, , , ele], i) => (q.includes(at(i))
      ? Object.entries({ name, natural: 'peak', ...(ele && { ele }) }).map(([k, v]) => `${at(i)}\t<https://www.openstreetmap.org/wiki/Key:${k}>\t"${v}"\n`) : [])).join('')}`);
    const corners = [...q.matchAll(/(-?\d+\.\d{4}) (-?\d+\.\d{4})/g)], lngs = corners.map((m) => +m[1]), lats = corners.map((m) => +m[2]);
    const inside = ([, lat, lng]) => lat >= Math.min(...lats) && lat <= Math.max(...lats) && lng >= Math.min(...lngs) && lng <= Math.max(...lngs);
    return new Response(`?s\t?c\n${peaks.map((p, i) => (inside(p) ? `${at(i)}\t"POINT(${p[2]} ${p[1]})"\n` : '')).join('')}`);
  });
  setGame([{ hole: false, pts: [[47.4, -122.5], [47.8, -122.5], [47.8, -122], [47.4, -122]] }], []);
  const ask = async (more) => {
    const q = { type: 'matching', category: 'mountain', center: [47.6, -122.31], ...more };
    while (!solve(q).none && !solve(q).near) await new Promise((done) => { prepare(q, true, done); });
    return { near: solve(q).near?.name, key: solve(q).key, low: leftOut(q), list: offered(q).map((p) => `${p.name} ${p.on} ${p.detail}`) };
  };
  const all = await ask({});
  assert.deepEqual([all.near, all.low, all.list], ['Low', 0, ['Low true ', 'Unknown true ', 'Mid true ']]);
  const some = await ask({ minHigh: 300 });
  assert.deepEqual([some.near, some.low, some.list], ['Mid', 1, ['Unknown false height unknown', 'Mid true ']]);
  assert.notEqual(some.key, all.key);
  assert.equal((await ask({ minHigh: 300, counts: { 'node/3': true, 'node/1': true } })).near, 'Unknown'); // a tick beats an unknown height, not a low one
  assert.equal((await ask({ minHigh: 5000 })).near, undefined);
  // With places outside, it looks as far as it must for one that is high enough.
  assert.equal((await ask({ outside: true })).near, 'Low');
  assert.equal((await ask({ outside: true, minHigh: 450 })).near, 'Near outside');
  assert.equal((await ask({ outside: true, minHigh: 2000 })).near, 'Far outside');
  // Unknown heights outside the area are not offered then, and without a pin the highest come first.
  const names = (more) => offered({ type: 'matching', category: 'mountain', outside: true, ...more }).map((p) => p.name);
  assert.ok(names({}).includes('Unknown outside'));
  assert.deepEqual(names({ minHigh: 450 }), ['Near outside', 'Unknown']);
  assert.deepEqual(names({ minHigh: 2000 }), ['Far outside', 'Unknown']);
});

test('bodies of water: named bays, a least size, and one entry per river', async (t) => {
  const box = (s, w, n, e) => `"POLYGON((${[[w, s], [e, s], [e, n], [w, n], [w, s]].map((p) => p.join(' ')).join()}))"`;
  const line = (...pts) => `"LINESTRING(${pts.map(([lat, lng]) => `${lng} ${lat}`).join()})"`;
  const things = [ // name, tags, outline, size
    ['Big Bay', { natural: 'bay' }, box(47.5, -122.45, 47.6, -122.402), 4e7],
    ['Pond', { natural: 'water', water: 'pond' }, box(47.5, -122.2, 47.501, -122.199), 1e4],
    ['Pond', { natural: 'water', water: 'pond' }, box(47.6, -122.1, 47.61, -122.09), 8e5],
    ['Blue River', { natural: 'water', water: 'river' }, box(47.7, -122.2, 47.701, -122.1), 1e5],
    ['Blue River', { waterway: 'river' }, line([47.7005, -122.25], [47.7005, -122.15])],
    ['Lock', { waterway: 'canal' }, line([47.7005, -122.14], [47.7005, -122.13])], // inside the river
    ['Ditch', { waterway: 'canal' }, line([47.45, -122.1], [47.46, -122.1])],
    ['Fountain', { natural: 'water', water: 'fountain' }, box(47.65, -122.3, 47.6501, -122.2999), 100],
  ];
  // Land lies on the left of a coast, so east of one drawn southwards.
  const coast = line(...Array.from({ length: 41 }, (_, i) => [47.8 - i / 100, -122.4]));
  t.mock.method(globalThis, 'fetch', async (_, { body }) => {
    const q = body.get('query'), at = (i) => `<https://www.openstreetmap.org/way/${i + 1}>`;
    if (q.includes('"coastline"')) return new Response(`?s\t?w\n<https://www.openstreetmap.org/way/99>\t${coast}\n`);
    if (q.includes('asWKT')) return new Response(`?s\t?w\t?m\n${things.map(([, , w, m], i) => `${at(i)}\t${w}\t${m ?? ''}\n`).join('')}`);
    return new Response(`?s\t?k\t?v\n${things.flatMap(([name, tags], i) => (q.includes(at(i))
      ? Object.entries({ name, ...tags }).map(([k, v]) => `${at(i)}\t<https://www.openstreetmap.org/wiki/Key:${k}>\t"${v}"\n`) : [])).join('')}`);
  });
  setGame([{ hole: false, pts: [[47.4, -122.5], [47.8, -122.5], [47.8, -122], [47.4, -122]] }], []);
  const ask = (more) => ({ type: 'measuring', category: 'water', center: null, minSize: fromUnit('size', 50, 'mi'), ...more });
  const list = (q) => offered(q).map((p) => `${p.on ? '+' : '-'}${p.name}`);
  const q = ask({});
  await new Promise((done) => { prepare(q, true, done); });
  assert.deepEqual(list(q), ['+Salish Sea', '+Big Bay', '+Pond', '+Blue River', '-Ditch']); // largest first; unknown sizes last
  assert.equal(leftOut(q), 2);
  assert.deepEqual(list(ask({ minSize: null })).sort(), ['+Big Bay', '+Blue River', '+Ditch', '+Pond', '+Pond', '+Salish Sea', '-Fountain']);
  const to = (center, more) => { const { near } = solve(ask({ center, ...more })); return [near.name, Math.round(near.m / 100)]; };
  const river = offered(q).find((p) => p.name === 'Blue River').place;
  assert.ok(river.lines.length === 1 && river.lines[0].every(([, lng]) => lng < -122.1999)); // only where there is no outline
  assert.deepEqual(to([47.7005, -122.26]), ['Blue River', 7]);
  assert.deepEqual(to([47.61, -122.39]), ['Big Bay', 7]); // the shore just past its outline is still the bay's
  assert.deepEqual(to([47.75, -122.39]), ['Salish Sea', 7]);
  assert.deepEqual(to([47.55, -122.47])[1], 0); // afloat, though the coast there goes by the bay's name
  const bay = offered(q)[1].id;
  assert.deepEqual(to([47.55, -122.39], { counts: { [bay]: false } }), ['Salish Sea', 76]); // on land, and not at sea
  assert.deepEqual(list(ask({ minSize: 1e8 })), ['+Salish Sea', '+Blue River', '-Ditch']);
  assert.equal(formatIn('size', 202343, 'mi'), '50 acres');
  assert.equal(formatIn('size', 202343, 'km'), '20 hectares');
});

test('a rock too small to draw is left out of the coast', async (t) => {
  const ways = ['-122.4 47.8,-122.4 47.6,-122.4 47.4', '-122.3 47.6,-122.3 47.600005,-122.299995 47.6,-122.3 47.6']; // the second is under a metre wide
  t.mock.method(globalThis, 'fetch', async () => new Response(`?s\t?w\n${ways.map((w, i) => `<https://www.openstreetmap.org/way/${i + 1}>\t"LINESTRING(${w})"\n`).join('')}`));
  setGame([{ hole: false, pts: [[47.4, -122.5], [47.8, -122.5], [47.8, -122], [47.4, -122]] }], []);
  const q = { type: 'measuring', category: 'coast', center: [47.6, -122.31] };
  await new Promise((done) => { prepare(q, true, done); });
  assert.deepEqual(offered(q).map((p) => [p.name, Math.round(p.m / 100)]), [['Sea coast', 67]]);
});

test('an island between two oceans has both, and each counts by itself', async (t) => {
  // A box in the place of Puerto Rico, drawn with land on the left. The Atlantic is north of it, the Caribbean south.
  const corners = [[18, -67.2], [18, -65.6], [18.5, -65.6], [18.5, -67.2], [18, -67.2]], ring = [corners[0]];
  for (let i = 1; i < 5; i++) for (let k = 1; k <= 60; k++) ring.push([0, 1].map((j) => corners[i - 1][j] + (corners[i][j] - corners[i - 1][j]) * k / 60));
  t.mock.method(globalThis, 'fetch', async (_, { body }) => new Response(body.get('query').includes('"coastline"')
    ? `?s\t?w\n<https://www.openstreetmap.org/way/1>\t"LINESTRING(${ring.map(([lat, lng]) => `${lng} ${lat}`).join()})"\n` : '?s\t?w\t?m\n'));
  setGame([{ hole: false, pts: [[17.8, -67.4], [18.7, -67.4], [18.7, -65.4], [17.8, -65.4]] }], []);
  const q = { type: 'measuring', category: 'water', center: null };
  await new Promise((done) => { prepare(q, true, done); });
  assert.deepEqual(offered(q).map((p) => p.name), ['Atlantic Ocean', 'Caribbean Sea']);
  const [atlantic] = offered(q).map((p) => p.id);
  const to = (center, counts) => { const { near } = solve({ ...q, center, counts }); return [near.name, Math.round(near.m / 1000)]; };
  assert.deepEqual(to([18.4, -66.4]), ['Atlantic Ocean', 11]);
  assert.deepEqual(to([18.1, -66.4]), ['Caribbean Sea', 11]);
  assert.deepEqual(to([18.4, -66.4], { [atlantic]: false }), ['Caribbean Sea', 44]);
  // Afloat is 0 away, but only on water that counts.
  assert.deepEqual([to([18.6, -66.4])[1], to([18.6, -66.4], { [atlantic]: false })[1], to([17.9, -66.4], { [atlantic]: false })[1]], [0, 67, 0]);
});
