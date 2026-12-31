import test from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync, gzipSync } from 'node:zlib';
import { pack, unpack, packNumbers, unpackNumbers, slim, joinRings } from '../js/coords.js';
import { pickRegions, readerOf } from '../js/files.js';
import { parseStations, parseBus, lineWays } from '../js/transit.js';
import { areaInfo, loadPlaces } from '../js/features.js';
import { boxRing } from '../js/area.js';
import { distanceM } from '../js/geo.js';
import { Extract, readLine } from '../tools/osm.mjs';
import { packRegion, chooseBus, FILTERS } from '../tools/pack.mjs';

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

test('osmium text is read, escapes included', () => {
  const n = readLine('n12 Tname=A%20%b%2c%%20%c%3d%d,name:ja=%6771%%4eac% x-1.5 y2.25');
  assert.deepEqual([n.id, n.tags, n.pos], [12, { name: 'A b, c=d', 'name:ja': '東京' }, [2.25, -1.5]]);
  assert.deepEqual(readLine('r1 Ttype=route Mn1@stop,w2@,w3@platform%20%x').members, [{ key: 'n1', role: 'stop' }, { key: 'w2', role: '' }, { key: 'w3', role: 'platform x' }]);
  assert.deepEqual(readLine('r1 T M').members, []);
});

/* A small made-up town around 0.05, 0.05: two districts, a lake with an island, a river, a tram, a museum and buses. */
const node = (id, lat, lng, tags = '') => `n${id} T${tags} x${lng} y${lat}`;
const at = {}; // node number -> x,y
const way = (id, nodes, tags = '') => `w${id} T${tags} N${nodes.map((n) => `n${n}x${at[n][1]}y${at[n][0]}`).join()}`;
const corners = { 1: [0, 0], 2: [0, 0.05], 3: [0, 0.1], 4: [0.1, 0.1], 5: [0.1, 0.05], 6: [0.1, 0], // two districts side by side
  11: [0.02, 0.02], 12: [0.02, 0.03], 13: [0.03, 0.03], 14: [0.03, 0.02], 15: [0.024, 0.024], 16: [0.024, 0.026], 17: [0.026, 0.026], 18: [0.026, 0.024], // lake and island
  21: [0.05, -0.02], 22: [0.05, 0.05], 23: [0.05, 0.12], 31: [0.01, 0.06], 32: [0.09, 0.06], 41: [0.07, 0.01], 42: [0.07, 0.0101], 43: [0.0701, 0.01] };
Object.assign(at, corners);
const text = [
  ...Object.entries(corners).filter(([n]) => n < 31).map(([n, p]) => node(n, ...p)),
  node(31, 0.01, 0.06, 'name=South,railway=tram_stop'), node(32, 0.09, 0.06, 'name=North,railway=tram_stop'),
  node(50, 0.08, 0.08, 'tourism=museum,name=Muzeum,name:en=Town%20%Museum'), node(51, 0.081, 0.08, 'tourism=museum'), node(52, 0.5, 0.5, 'tourism=museum,name=Far%20%away'),
  ...[0.02, 0.03, 0.04, 0.05, 0.06].map((lat, i) => node(60 + i, lat, 0.08, `highway=bus_stop,name=Halt%20%${i}`)),
  way(100, [2, 5], 'boundary=administrative'), way(101, [2, 1, 6, 5]), way(102, [2, 3, 4, 5]),
  way(110, [11, 12, 13, 14, 11]), way(111, [15, 16, 17, 18, 15], 'place=islet,name=Rock'),
  way(120, [21, 22], 'waterway=river,name=Flow'), way(121, [22, 23], 'waterway=river,name=Lower%20%Cut'),
  way(130, [31, 32], 'railway=tram'), way(131, [41, 42, 43, 41], 'tourism=museum,name=Hall'), way(140, [31, 32], 'highway=busway'), way(141, [31, 41], 'railway=platform'),
  'r200 Ttype=boundary,boundary=administrative,admin_level=8,name=West Mw100@outer,w101@outer,n1@label',
  'r201 Ttype=boundary,boundary=administrative,admin_level=8,name=East Mw102@outer,w100@outer',
  'r202 Ttype=boundary,boundary=administrative,admin_level=4,name=Cut%20%Off Mw102@outer,w999@outer',
  'r210 Ttype=multipolygon,natural=water,name=Lake Mw110@outer,w111@inner',
  'r220 Ttype=waterway,waterway=river,name=Flow Mw120@,w121@',
  'r230 Ttype=route,route=tram,ref=1;2,colour=red Mn31@stop,n32@stop,w130@,w141@platform',
  'r240 Ttype=route,route=bus,ref=9,name=Town%20%BRT Mn60@,n61@,n62@,n63@,n64@,w140@', 'r241 Ttype=route,route=bus,ref=10 Mn60@,n61@',
];
const osm = new Extract();
text.forEach((l) => osm.add(l));
// Through zipped text and back, as the app gets it.
const files = JSON.parse(gunzipSync(gzipSync(JSON.stringify(packRegion(osm, chooseBus(osm))))));
const all = [{ s: -0.1, w: -0.1, n: 0.2, e: 0.2 }], town = areaInfo([boxRing({ s: 0, w: 0, n: 0.1, e: 0.1 })]), run = { signal: AbortSignal.timeout(5000), note() {} };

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
  assert.deepEqual([...chooseBus(osm).keys()], [240]);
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

test('what osmium is told to keep covers every category', () => {
  for (const f of ['nwr/tourism=museum', 'nwr/railway=station,halt', 'nwr/boundary=national_park', 'r/boundary=administrative', 'wr/waterway=river,canal']) assert.ok(FILTERS.includes(f), f);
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
