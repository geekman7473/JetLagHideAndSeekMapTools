import test from 'node:test';
import assert from 'node:assert/strict';
import { parseStations, parseBus, addBrt, parseBusStops, parseLines, routeType, makeReadable, overpass, lineWays } from '../js/transit.js';
import { readable, romanise, prepareFor } from '../js/names.js';

const node = (id, lat, lon, tags) => ({ type: 'node', id, lat, lon, ...(tags && { tags }) });
const route = (id, tags) => ({ type: 'relation', id, tags: { type: 'route', ...tags } });
const way = (id, tags, ...pts) => ({ type: 'way', id, tags, geometry: pts.map(([lat, lon]) => ({ lat, lon })) });

test('train routes split into intercity, commuter and unlisted', () => {
  const t = (x) => routeType({ route: 'train', ...x });
  assert.equal(t({ network: 'Amtrak', passenger: 'regional' }), 'intercity');
  assert.equal(t({ network: 'Metra', passenger: 'suburban' }), 'commuter');
  assert.equal(t({ service: 'high_speed' }), 'intercity');
  assert.equal(t({}), 'train');
  assert.equal(t({ service: 'tourism' }), null);
});

test('stations merge, take types from routes, and drop closed stops and tour docks', () => {
  const base = [
    node(1, 41.88, -87.63, { railway: 'station', name: 'Union', train: 'yes' }),
    node(2, 41.8805, -87.63, { public_transport: 'station', subway: 'yes', name: 'Union' }),
    node(3, 41.90, -87.63, { railway: 'station', name: 'Union' }),
    node(4, 41.85, -87.63, { railway: 'station', name: 'Old', disused: 'yes' }),
    node(5, 41.86, -87.60, { amenity: 'ferry_terminal', name: 'Pier' }),
    node(6, 41.87, -87.60, { amenity: 'ferry_terminal', name: 'Party boat' }),
    node(7, 41.95, -87.60, { aerialway: 'station', name: 'Chairlift' }),
    node(8, 41.96, -87.60, { aerialway: 'station', name: 'Gondola' }),
    way(50, { route: 'ferry', name: 'Taxi' }, [41.8601, -87.60], [41.8, -87.5]),
    way(51, { aerialway: 'gondola' }, [41.96, -87.60], [41.97, -87.60]),
  ];
  const { stations } = parseStations(base, [
    { ...route(9, { route: 'train', network: 'Amtrak', name: 'Lake Shore: A => B' }), members: [{ type: 'node', ref: 100, role: 'stop' }, { type: 'way', ref: 5, role: '' }, { type: 'node', ref: 777, role: 'stop' }] },
    { ...route(10, { route: 'train', network: 'Metra', passenger: 'suburban', ref: 'BNSF' }), members: [{ type: 'node', ref: 100, role: 'stop' }] },
    node(100, 41.8801, -87.6301),
  ]);
  // Before routes arrive the same stations are there, sorted more coarsely.
  assert.deepEqual(parseStations(base).stations.map((s) => s.id), ['n1', 'n3', 'n5', 'n8']);
  const by = Object.fromEntries(stations.map((s) => [s.id, s]));
  assert.deepEqual(Object.keys(by), ['n1', 'n3', 'n5', 'n8']);
  assert.deepEqual(new Set(by.n1.types), new Set(['metro', 'intercity', 'commuter']));
  assert.deepEqual(by.n1.lines.map((l) => l.label), ['Lake Shore', 'BNSF']);
  assert.deepEqual(by.n1.nets, { intercity: ['Amtrak'], commuter: ['Metra'] });
  assert.deepEqual(by.n3.types, ['train']);
  assert.deepEqual(by.n8.types, ['gondola']);
});

test('BRT means a named system, or stops on a busway used for much of the route', () => {
  const lane = way(70, undefined, [10, 0], [10, 0.05]);
  const on = (id, i) => node(id, 10.0001, i * 0.01, { name: `S${i}` }), off = (id, i) => node(id, 11, i * 0.01, { name: `Q${i}` });
  const { stops, lines, busCount } = parseBus([
    route(1, { route: 'bus', ref: 'G' }), on(1, 0), on(2, 1), on(3, 2), on(4, 3), on(5, 4), off(6, 1),
    route(2, { route: 'bus', ref: '205' }), on(1, 0), off(7, 2), off(8, 3), off(9, 4),
    route(3, { route: 'bus', network: 'TransMilenio', ref: 'B1' }), off(10, 9),
    lane, { type: 'count', tags: { total: '1234' } },
  ]);
  assert.deepEqual(lines.flatMap((l) => l.routes), [1, 3]);
  assert.deepEqual(stops.map((s) => s.name), ['S0', 'S1', 'S2', 'S3', 'S4', 'Q9']);
  assert.equal(busCount, 1234);
  const base = [{ id: 'n99', pos: [10.0002, 0], name: 'S0', local: '', types: ['bus_station'], lines: [], nets: {}, networks: [] }];
  const all = addBrt(base, stops);
  assert.equal(all.length, 6);
  assert.deepEqual(all[0].types, ['bus_station', 'brt']);
});

test('bus stops on both sides of a street are one stop', () => {
  const out = parseBusStops('1\t10\t0\tMain St\t\n2\t10.0003\t0\tMain St\t\n3\t10\t0.0001\t\t\n4\t10.05\t0\t南京路\tNanjing Rd\n');
  assert.deepEqual(out.map((s) => s.name), ['Main St', 'Nanjing Rd', 'Unnamed stop']);
});

test('shared track is stored once per line colour', () => {
  const m = (...ids) => ids.map((ref) => ({ type: 'way', ref, role: '' }));
  const ways = lineWays([
    { ...route(1, { route: 'subway', colour: 'red' }), members: m(5, 6) },
    { ...route(2, { route: 'subway', colour: 'red' }), members: m(5) },
  ]);
  assert.deepEqual(ways, [{ type: 'metro', colour: 'red', routes: [1, 2], ways: [5, 6] }]);
  const lines = parseLines([{ ...route(3, { route: 'bus' }), members: m(5) }, way(5, undefined, [0, 0], [0, 1])], ways);
  assert.deepEqual(lines.map((l) => [l.type, l.parts.length]), [['metro', 1], ['brt', 1]]);
});

test('names prefer English, then romanised, then local', () => {
  assert.equal(readable({ name: '上海', 'name:en': 'Shanghai' }), 'Shanghai');
  assert.equal(readable({ name: '人民广场', 'name:zh-Latn-pinyin': 'Rénmín Guǎngchǎng' }), 'Rénmín Guǎngchǎng');
  assert.equal(readable({ name: '渋谷', 'name:ja_rm': 'Shibuya' }), 'Shibuya');
  assert.equal(readable({ name: 'Zürich HB' }), 'Zürich HB');
  assert.equal(readable({ name: '站' }), '站');
});

test('names with no English get an approximate Latin spelling, keeping the original', async () => {
  await prepareFor(['桥']);
  assert.equal(romanise('淡水桥'), 'Dan Shui Qiao');
  assert.equal(romanise('重庆北路(2号口)'), 'Chong Qing Bei Lu (2 Hao Kou)');
  assert.equal(romanise('서울역'), 'Seoulyeok');
  assert.equal(romanise('Площадь Революции'), 'Ploshchad Revolyutsii');
  assert.equal(romanise('Σύνταγμα'), 'Syntagma');
  assert.equal(romanise('新宿', true), '新宿');
  const s = (name) => ({ name, local: '', lines: [], networks: ['上海地铁', 'Shanghai Metro'], nets: { metro: ['松江有轨电车'] } });
  const [a, b] = await makeReadable([s('人民广场'), s('Bund')]);
  assert.deepEqual([a.name, a.local, a.networks, b.name, b.local], ['Ren Min Guang Chang', '人民广场', ['Shanghai Metro'], 'Bund', '']);
  assert.equal((await makeReadable([s('渋谷'), s('お台場')]))[0].name, '渋谷');
});

test('busy servers are retried, dead ones skipped, rejected requests are not repeated', async (t) => {
  const real = globalThis.fetch, asked = [];
  t.after(() => { globalThis.fetch = real; });
  const answers = [() => new Response('', { status: 504 }), () => { throw new TypeError('refused'); }, () => new Response('{"elements":[1]}')];
  globalThis.fetch = async (url) => { asked.push(new URL(url).host); return answers.shift()(); };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const notes = [], signal = new AbortController().signal;
  const run = overpass('q', signal, (n) => notes.push(n));
  const pump = setInterval(() => t.mock.timers.tick(10_000), 5);
  t.after(() => clearInterval(pump));
  assert.deepEqual(await run, [1]);
  assert.deepEqual(asked, ['overpass.private.coffee', 'overpass-api.de', 'overpass.private.coffee']);
  assert.equal(notes.length, 2);
  asked.length = 0;
  answers.push(() => new Response('bad', { status: 400 }));
  await assert.rejects(overpass('q', signal), /did not accept/);
  assert.equal(asked.length, 1);
});

test('branded BRT is recognised, and ordinary buses with similar names are not', () => {
  const isBrt = (tags) => parseBus([route(1, { route: 'bus', ...tags }), node(10, 47.6, -122.3, { name: 'Stop' })]).stops.length === 1;
  for (const tags of [
    { name: 'RapidRide G Line: Madison Valley', network: 'King County Metro', ref: 'G' }, { name: 'Swift Blue: Everett' },
    { name: 'The Vine on Mill Plain: Turtle Place Plaza' }, { name: 'VIVA Purple Westbound' }, { name: 'Emerald Express' },
    { name: 'NYCB - B44 SBS Sheepshead Bay', ref: 'B44 SBS' }, { name: 'Bus SL1 Inbound: Logan Airport => South Station' },
    { name: 'Metro Transit D Line (northbound)' }, { name: '502 Zum Main (Northbound)' }, { name: 'TransMilenio B1' },
  ]) assert.ok(isBrt(tags), tags.name);
  for (const tags of [
    { name: 'Bus Swift: Uttoxeter → Derby', network: 'Trent Barton', ref: 'Swift' }, { name: 'London Buses Superloop route SL1', ref: 'SL1' },
    { name: 'Bus SL1: Geldern => Lüllingen', ref: 'SL1' }, { name: "FX2 Main - St. Mary's to St. Vital Centre", ref: 'FX2' },
    { name: 'Rapid 12: Standale Meijer', network: 'The Rapid' }, { name: 'Svc 27', network: 'SBS', ref: '27' }, { name: 'Bus 40: Northgate' },
  ]) assert.ok(!isBrt(tags), tags.name);
});
