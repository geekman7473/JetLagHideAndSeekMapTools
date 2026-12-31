import test from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync, gzipSync } from 'node:zlib';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pack, unpack, packNumbers, unpackNumbers, slim, joinRings } from '../js/coords.js';
import { pickNear, pickRegions, reader, readerOf, use } from '../js/files.js';
import { parseStations, parseBus, lineWays } from '../js/transit.js';
import { areaInfo, loadPlaces } from '../js/features.js';
import { boxRing } from '../js/area.js';
import { distanceM } from '../js/geo.js';
import { CATEGORIES } from '../js/categories.js';
import { Extract, readLine, nodeLine, relationLine, wayLine, drawPath } from '../tools/osm.mjs';
import { packRegion, rapidShare, wanted } from '../tools/pack.mjs';
import { blocksIn, eachRef, openSource, readHeader, sections } from '../tools/pbf.mjs';
import { cut } from '../tools/planet.mjs';
import { writePbf } from './pbf.js';

test('lines and numbers survive being packed', () => {
  const line = [[47.60621, -122.33207], [47.6, -122.4], [-33.86, 151.2], [0, 0], [89.99999, -179.99999], [-89.99999, 180]];
  assert.deepEqual(unpack(pack(line)), line);
  const numbers = [0, 5, 4, 12_345_678_901, 3, 3, 0];
  assert.deepEqual(unpackNumbers(packNumbers(numbers)), numbers);
  assert.deepEqual([unpack(''), unpackNumbers('')], [[], []]);
});

test('slim keeps ends and corners', () => {
  assert.deepEqual(slim([[0, 0], [0, 0.001], [0.00001, 0.002], [0, 0.003], [0.01, 0.003]], 5), [[0, 0], [0, 0.003], [0.01, 0.003]]);
});

test('rings are joined whichever way round their lines run', () => {
  const l = (first, last, ...pts) => ({ first, last, pts });
  const { rings, open } = joinRings([l('a', 'b', [0, 0], [0, 1]), l('c', 'b', [1, 1], [0, 1]), l('c', 'a', [1, 1], [0, 0]), l('x', 'y', [5, 5], [5, 6])]);
  assert.deepEqual(rings, [[[0, 0], [0, 1], [1, 1], [0, 0]]]);
  assert.equal(open, 1);
});

test('things survive being written as lines', () => {
  assert.deepEqual(readLine(nodeLine(12_345_678_901, { name: 'A\tb "c"', 'name:ja': '東京' }, 22500000, -15000001)), { type: 'n', id: 12_345_678_901, tags: { name: 'A\tb "c"', 'name:ja': '東京' }, pos: [2.25, -1.5000001] });
  const lats = [476062100, 0, -899999999], lngs = [-1223320700, 1800000000, -1800000000], osm = new Extract();
  osm.add(wayLine(5, '{"a":"\\t"}', 7, 9, drawPath(lats, lngs, 3)));
  assert.deepEqual([osm.get('w5').tags, osm.line('w5')], [{ a: '\t' }, { first: 7, last: 9, pts: [[47.60621, -122.33207], [0, 180], [-89.9999999, -180]] }]);
  assert.deepEqual(readLine(relationLine(1, {}, [['n', 1, 'stop'], ['w', 2, '']], 0.5)), { type: 'r', id: 1, tags: {}, members: [{ key: 'n1', role: 'stop' }, { key: 'w2', role: '' }], share: 0.5 });
});

/* A small made-up town around 0.05, 0.05: two districts, a lake with an island, a river, a tram, a museum and buses. */
const corners = { 1: [0, 0], 2: [0, 0.05], 3: [0, 0.1], 4: [0.1, 0.1], 5: [0.1, 0.05], 6: [0.1, 0], // two districts side by side
  11: [0.02, 0.02], 12: [0.02, 0.03], 13: [0.03, 0.03], 14: [0.03, 0.02], 15: [0.024, 0.024], 16: [0.024, 0.026], 17: [0.026, 0.026], 18: [0.026, 0.024], // lake and island
  21: [0.05, -0.02], 22: [0.05, 0.05], 23: [0.05, 0.12], 41: [0.07, 0.01], 42: [0.07, 0.0101], 43: [0.0701, 0.01] };
const far = 4_300_000_000; // node numbers no longer fit in 32 bits
const town = {
  nodes: [
    ...Object.entries(corners).filter(([n]) => n < 31).map(([n, p]) => [+n, ...p]),
    [31, 0.01, 0.06, { name: 'South', railway: 'tram_stop' }], [32, 0.09, 0.06, { name: 'North', railway: 'tram_stop' }],
    ...Object.entries(corners).filter(([n]) => n > 40).map(([n, p]) => [+n, ...p]),
    [50, 0.08, 0.08, { tourism: 'museum', name: 'Muzeum', 'name:en': 'Town Museum' }], [51, 0.081, 0.08, { tourism: 'museum' }], [52, 0.5, 0.5, { tourism: 'museum', name: 'Far away' }],
    ...[0.02, 0.03, 0.04, 0.05, 0.06].map((lat, i) => [60 + i, lat, 0.08, { highway: 'bus_stop', name: `Halt ${i}` }]),
    [70, 0.03, 0.04, { amenity: 'bench', name: 'Not wanted' }], [71, 5, 5.0], [72, 5, 5.3], [73, 5.2, 5.3], [far, 5.2, 5.0], [far + 5, 5.1, 5.1, { natural: 'peak', name: 'Peak', ele: '900' }],
  ],
  ways: [
    [100, [2, 5], { boundary: 'administrative' }], [101, [2, 1, 6, 5]], [102, [2, 3, 4, 5]],
    [110, [11, 12, 13, 14, 11]], [111, [15, 16, 17, 18, 15], { place: 'islet', name: 'Rock' }],
    [120, [21, 22], { waterway: 'river', name: 'Flow' }], [121, [22, 23], { waterway: 'river', name: 'Lower Cut' }],
    [130, [31, 32], { railway: 'tram' }], [131, [41, 42, 43, 41], { tourism: 'museum', name: 'Hall', note: 'not read' }], [140, [31, 32], { highway: 'busway' }], [141, [31, 41], { railway: 'platform' }],
    [142, [1, 2, 999], { highway: 'residential', name: 'Street' }], [150, [71, 72, 73]], [151, [73, far, 71]],
  ],
  relations: [
    [200, [['w', 100, 'outer'], ['w', 101, 'outer'], ['n', 1, 'label']], { type: 'boundary', boundary: 'administrative', admin_level: '8', name: 'West' }],
    [201, [['w', 102, 'outer'], ['w', 100, 'outer']], { type: 'boundary', boundary: 'administrative', admin_level: '8', name: 'East' }],
    [202, [['w', 102, 'outer'], ['w', 999, 'outer']], { type: 'boundary', boundary: 'administrative', admin_level: '4', name: 'Cut Off' }],
    [210, [['w', 110, 'outer'], ['w', 111, 'inner']], { type: 'multipolygon', natural: 'water', name: 'Lake' }],
    [220, [['w', 120], ['w', 121]], { type: 'waterway', waterway: 'river', name: 'Flow' }],
    [230, [['n', 31, 'stop'], ['n', 32, 'stop'], ['w', 130], ['w', 141, 'platform']], { type: 'route', route: 'tram', ref: '1;2', colour: 'red' }],
    [240, [60, 61, 62, 63, 64].map((n) => ['n', n]).concat([['w', 140]]), { type: 'route', route: 'bus', ref: '9', name: 'Town BRT' }], [241, [['n', 60], ['n', 61]], { type: 'route', route: 'bus', ref: '10' }],
    [250, [['w', 150, 'outer'], ['w', 151, 'outer']], { type: 'multipolygon', natural: 'water', name: 'Border Lake' }],
  ],
};
const square = (s, w, n, e) => [[[s, w], [s, e], [n, e], [n, w]]];
/** The town as a file, through all steps, for some regions. */
async function build(outlines, perBlock) {
  const work = mkdtempSync(join(tmpdir(), 'town-')), file = join(work, 'town.osm.pbf'), log = console.log;
  writeFileSync(file, writePbf(town, '2026-12-21', perBlock));
  console.log = () => {};
  try {
    const date = await cut(file, work, outlines), out = outlines.map(() => new Extract());
    for (const name of readdirSync(join(work, 'regions'))) readFileSync(join(work, 'regions', name), 'utf8').split('\n').forEach((l) => out[+name.split('.')[0]].add(l));
    return { date, regions: out };
  } finally { console.log = log; rmSync(work, { recursive: true, force: true }); }
}
const built = await build([square(-0.1, -0.1, 0.6, 0.6), square(4.9, 4.9, 5.4, 5.15), square(4.9, 5.2, 5.4, 5.4)]), [osm] = built.regions;
// Through zipped text and back, as the app gets it.
const files = JSON.parse(gunzipSync(gzipSync(JSON.stringify(packRegion(osm)))));
const all = [{ s: -0.1, w: -0.1, n: 0.2, e: 0.2 }], run = { signal: AbortSignal.timeout(5000), note() {} };

test('stations and lines come back as the live servers give them', () => {
  const r = readerOf('transit', [files.transit]), routes = r.routes(all), { stations } = parseStations(r.stations(all), routes);
  assert.deepEqual(stations.map((s) => [s.id, s.name, s.types, s.lines]).sort(), [
    ['n31', 'South', ['tram'], [{ label: '1 / 2', colour: 'red', routes: [230] }]], ['n32', 'North', ['tram'], [{ label: '1 / 2', colour: 'red', routes: [230] }]]]);
  assert.deepEqual(lineWays(routes).map((l) => l.routes), [[230]]);
  assert.deepEqual(r.parts(all, [230]), [[[0.01, 0.06], [0.09, 0.06]]], 'the track without the platform');
  assert.deepEqual(r.routes([{ s: 0.08, w: 0, n: 0.1, e: 0.1 }]).length, 2, 'only stops in the box');
  assert.deepEqual(r.parts([{ s: 0, w: 0, n: 0.1, e: 0.01 }], [230]), []);
});

test('only bus routes that may be rapid transit are kept', () => {
  assert.deepEqual([osm.get('r240').share, osm.get('r241')], [1 / 6, undefined]);
  assert.deepEqual([rapidShare({}, 100, 6), rapidShare({}, 100, 5), rapidShare({}, 10, 2), rapidShare({ network: 'Metro Bus Rapid Transit' }, 10, 0)], [0.06, null, null, 0]);
  const r = readerOf('bus', [files.bus]), found = parseBus(r.bus(all, [boxRing({ s: 0, w: 0, n: 0.045, e: 0.1 })]));
  assert.deepEqual([found.stops.length, found.busCount, found.lines[0].routes], [5, 3, [240]]);
  assert.equal(r.busStops(all).split('\n').length, 5);
  assert.match(r.busStops(all), /^60\t0\.02\t0\.08\tHalt 0\t$/m);
});

test('places come back with what the questions need', () => {
  const r = readerOf('places', [files.places]);
  assert.deepEqual(r.spots('museum', all).map((x) => [x.id, x.tags.name]).sort(), [['node/50', 'Muzeum'], ['way/131', 'Hall']], 'named ones in the box');
  const [lake] = r.water(all, 0).filter((x) => x.closed), side = distanceM([0.02, 0.02], [0.02, 0.03]);
  assert.ok(Math.abs(lake.size - (side ** 2 - (side * 0.2) ** 2)) < side ** 2 * 0.001, 'the island does not count as water');
  assert.equal(lake.parts.length, 2);
  assert.deepEqual(r.water(all, 0).filter((x) => !x.closed).map((x) => x.tags.name).sort(), ['Flow', 'Flow', 'Lower Cut'], 'a part with its own name is under both');
  assert.deepEqual(r.water(all, 1e9).length, 3, 'rivers have no size');
  assert.deepEqual(r.outlines('islands', all).map((x) => [x.id, x.tags.name]), [['way/111', 'Rock']]);
});

test('water is kept to 20 m and coast to 10 m, but no pond is lost', () => {
  const osm = new Extract(), bend = [[1, 1], [1.000135, 1.001], [1, 1.002]], pond = [[1.1, 1.1], [1.1, 1.100225], [1.100225, 1.100225], [1.100225, 1.1], [1.1, 1.1]]; // 15 m off, 25 m wide
  const way = (id, tags, pts, last) => osm.add(wayLine(id, JSON.stringify(tags), 1, last, drawPath(...[0, 1].map((k) => pts.map((p) => Math.round(p[k] * 1e7))), pts.length)));
  way(1, { waterway: 'river', name: 'Bend' }, bend, 2);
  way(2, { natural: 'coastline' }, bend, 2);
  way(3, { natural: 'water', name: 'Pond' }, pond, 1);
  const { lines, outlines } = packRegion(osm).places, count = (l) => unpack(l).length;
  assert.deepEqual([count(lines.water[0][1][0]), count(lines.coast[0][1][0]), count(outlines.water[0][3][0])], [2, 3, 5]);
});

test('divisions: which one a point is in, their outlines and shared borders', () => {
  const r = readerOf('places', [files.places]);
  assert.deepEqual(r.divisionsAt([0.05, 0.02]).map((a) => a.name), ['West'], 'the one cut off by the edge is left out');
  assert.deepEqual(r.divisionsAt([0.05, 0.08]).map((a) => a.name), ['East']);
  assert.equal(r.outline('relation/200').length, 1);
  assert.equal(r.outline('relation/202'), null, 'then the live servers are asked');
  const { ways, sides } = r.borders(8, all), shared = ways.find((w) => sides.get(w.id).length === 2);
  assert.deepEqual([ways.length, shared.parts, sides.get(shared.id).sort()], [3, [[[0, 0.05], [0.1, 0.05]]], ['relation/200', 'relation/201']]);
  // The same region twice stands for two that overlap.
  const twice = readerOf('places', [files.places, files.places]);
  assert.deepEqual([twice.divisions(all).length, twice.borders(8, all).ways.length, twice.spots('museum', all).length, twice.water(all, 0).length], [3, 3, 2, r.water(all, 0).length]);
});

test('every kind of place is kept, but only with a name', () => {
  for (const [id, c] of Object.entries(CATEGORIES)) {
    if (c.kind !== 'points') continue;
    for (const [k, v] of c.find) {
      const tags = { [k]: v.split('|')[0], ...(c.need && { [c.need]: 'X' }) };
      for (const type of 'nwr') assert.ok(wanted(type, { ...tags, name: 'A' }), `${id} ${k}`);
      if (k !== 'railway') assert.ok(!wanted('n', tags), `${id} ${k} without a name`);
    }
  }
  assert.ok(!wanted('w', { highway: 'residential', name: 'Street' }) && !wanted('w', { natural: 'water' }) && wanted('w', { natural: 'coastline' }));
});

test('regions get what is in them, and outlines across a border whole', () => {
  const [, west, east] = built.regions, keys = (x) => [...x.all.keys()].sort();
  assert.equal(built.date, '2026-12-21');
  assert.deepEqual([keys(west), keys(east)], [[`n${far + 5}`, 'r250', 'w150', 'w151'], ['r250', 'w150', 'w151']]);
  assert.ok(west.shape(west.get('r250')).closed && !west.shape(west.get('r250')).open);
  assert.ok(!osm.get('n70') && !osm.get('w142') && !osm.get('r250'));
  assert.deepEqual(osm.get('w131').tags, { tourism: 'museum', name: 'Hall' }, 'without the tags nothing reads');
});

test('a file read in pieces gives every block once, wherever it is cut', async () => {
  const work = mkdtempSync(join(tmpdir(), 'town-')), file = join(work, 'a.osm.pbf');
  writeFileSync(file, writePbf(town, '2026-12-21', 3));
  const source = await openSource(file);
  try {
    assert.deepEqual(await readHeader(source), { date: '2026-12-21', sorted: true });
    const at = await sections(source), ids = [town.nodes, town.ways, town.relations].map((l) => l.map((x) => x[0]));
    for (const piece of [50, 137, 400, 1e6]) {
      const seen = [[], [], []], from = [0, at.ways, at.relations, source.size], any = { has: () => true, get: () => ({ has: () => true }) }, refs = new Map();
      for (const k of [0, 1, 2]) {
        for (let p = from[k]; p < from[k + 1]; p += piece) {
          for await (const { block } of blocksIn(source, p, Math.min(from[k + 1], p + piece))) {
            if (k === 0) block.nodes(any, (id, lat, lng) => { seen[0].push(id); assert.deepEqual([lat, lng], town.nodes.find((n) => n[0] === id).slice(1, 3).map((v) => Math.round(v * 1e7))); });
            else if (k === 1) block.ways(any, (id, _, tags, a, b) => { seen[1].push(id); const l = []; eachRef(block.data, a, b, (n) => l.push(n)); refs.set(id, l); });
            else block.relations(any, (id, tags, members) => { seen[2].push(id); assert.deepEqual(members().map((m) => m[1]), town.relations.find((r) => r[0] === id)[1].map((m) => m[1])); });
          }
        }
      }
      assert.deepEqual(seen, ids, `pieces of ${piece}`);
      for (const [id, l] of refs) assert.deepEqual(l, town.ways.find((w) => w[0] === id)[1]);
    }
  } finally { await source.close(); rmSync(work, { recursive: true, force: true }); }
});

test('the fewest regions that hold the play area are picked', () => {
  const region = (id, s, w, n, e, date = '2027-01-03') => ({ id, name: id, date, outline: [pack([[s, w], [s, e], [n, e], [n, w]])] });
  const west = region('west', 0, 0, 10, 10), east = region('east', 0, 10, 10, 20), city = region('city', 4, 4, 5, 5), none = region('none', 0, 20, 10, 30, undefined);
  const pick = (...b) => pickRegions([west, east, city, { ...none, date: undefined }], [boxRing({ s: b[0], w: b[1], n: b[2], e: b[3] })])?.map((r) => r.id);
  assert.deepEqual(pick(4.2, 4.2, 4.8, 4.8), ['city'], 'the smaller of two');
  assert.deepEqual(pick(1, 1, 2, 2), ['west']);
  assert.deepEqual(pick(1, 9, 2, 12), ['east', 'west']);
  assert.deepEqual(pick(1, 9, 2, 10.0005), ['west'], 'touching the border is not enough');
  assert.equal(pick(1, 19, 2, 22), undefined, 'part of it has no files');
  assert.deepEqual(pick(-0.2, 1, 1, 2), ['west'], 'the rest is sea');
  assert.equal(pick(50, 50, 51, 51), undefined);
  // A strip of sea in the neighbour's region does not call for the neighbour's files.
  assert.deepEqual(pickRegions([west, east], [boxRing({ s: 1, w: 5, n: 2, e: 11 })], ([, lng]) => lng > 9.8).map((r) => r.id), ['west']);
});

test('places just outside the play area come from the files of regions near by', async () => {
  const box = (s, w, n, e) => pack([[s, w], [s, e], [n, e], [n, w]]), bytes = { transit: 1, bus: 1, places: 1e6 };
  const region = (id, outline, more = {}) => ({ id, name: id, date: '2027-01-28', bytes, outline: [outline], ...more });
  const home = region('home', box(0, 0, 0.1, 0.1)), next = region('next', box(0, 0.1, 0.1, 0.4)), further = region('further', box(0, 0.5, 3, 3)), distant = region('distant', box(5, 5, 6, 6)), around = region('around', box(-1, -1, 1.5, 1.5), { date: undefined });
  const rings = [boxRing({ s: 0.02, w: 0.02, n: 0.09, e: 0.09 })];
  const near = pickNear([home, next, further, distant], rings, [home]);
  assert.deepEqual(near.regions.map((r) => [r.id, r.km]), [['next', 20], ['further', 50]]);
  assert.deepEqual(pickNear([home, around], rings, [home]).regions.map((r) => [r.id, r.km, r.date]), [['around', 20, undefined]], 'one that surrounds the play area, without files');

  // The town again as `home`, and next door a museum and one the two share.
  const door = new Extract();
  for (const [id, lat, lng, name] of [[50, 0.08, 0.08, 'Muzeum'], [900, 0.05, 0.2, 'Next Door']]) door.add(nodeLine(id, { tourism: 'museum', name }, lat * 1e7, lng * 1e7));
  const data = { home: files, next: JSON.parse(JSON.stringify(packRegion(door))) }, asked = [], real = globalThis.fetch;
  globalThis.fetch = async (url) => { const [, id, part] = /regions\/(\w+)\/(\w+)\.json/.exec(url); asked.push(`${id} ${part}`); return new Response(gzipSync(JSON.stringify(data[id][part]))); };
  try {
    const names = async (b, more) => (await reader('places', [b], { ...run, ...more }))?.spots('museum', [b]).map((x) => x.tags.name).sort() ?? 'live';
    const wide = { s: 0, w: 0, n: 0.1, e: 0.3 }, beyond = true;
    use([home], near);
    assert.deepEqual(await names(wide, {}), ['Hall', 'Muzeum'], 'without looking beyond');
    assert.deepEqual(await names(wide, { beyond }), ['Hall', 'Muzeum', 'Next Door']);
    assert.deepEqual(asked, ['home places', 'next places'], 'each fetched once');
    assert.equal(await names({ s: 0, w: 0, n: 3, e: 3 }, { beyond }), 'live', 'further than the neighbours that were looked up');
    use([home], { ...near, regions: [{ ...next, date: undefined }] });
    assert.equal(await names(wide, { beyond }), 'live', 'a neighbour without files');
    use([home], { ...near, regions: [{ ...next, bytes: { ...bytes, places: 9e7 } }] });
    assert.equal(await names(wide, { beyond }), 'live', 'too much for one question');
    use([home]);
    assert.equal(await names(wide, { beyond }), 'live', 'a game saved before neighbours were looked up');
    assert.equal(await reader('transit', [wide], { ...run, beyond }), null);
  } finally { globalThis.fetch = real; use(null); }
});
