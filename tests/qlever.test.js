import test from 'node:test';
import assert from 'node:assert/strict';
import * as Q from '../js/qlever.js';
import { parseStations } from '../js/transit.js';

const OSM = 'https://www.openstreetmap.org/', key = (k) => `<${OSM}wiki/Key:${k}>`, thing = (id) => `<${OSM}${id}>`;
const table = (...rows) => ['?a\t?b\t?c', ...rows.map((r) => r.join('\t'))].join('\n') + '\n';
const run = (notes = []) => ({ signal: new AbortController().signal, notes, note: (t) => notes.push(t) });
const box = [{ s: 41, w: -88, n: 42, e: -87 }];

/** Answers each query with the first reply whose pattern it matches. */
function serve(t, replies) {
  const asked = [];
  t.mock.method(globalThis, 'fetch', async (_, { body }) => {
    const query = body.get('query');
    asked.push(query);
    const reply = replies.find(([pattern]) => pattern.test(query))[1];
    return typeof reply === 'function' ? reply() : new Response(reply);
  });
  return asked;
}

test('cells become plain text', () => {
  assert.equal(Q.plain(thing('node/12')), 'node/12');
  assert.equal(Q.plain('<http://www.openstreetmap.org/node/12>'), 'node/12');
  assert.equal(Q.plain(key('name:en')), 'name:en');
  assert.equal(Q.plain('"The \\"L\\""'), 'The "L"');
  assert.equal(Q.plain('"Bern"@de'), 'Bern');
  assert.equal(Q.plain('7'), '7');
});

test('answers become stations sorted by route', async (t) => {
  serve(t, [
    [/VALUES \?r \{|VALUES \?s \{ <[^>]*relation/, table([thing('relation/9'), key('route'), '"subway"'], [thing('relation/9'), key('ref'), '"Red"'])],
    [/VALUES \?s \{ <[^>]*node/, table([thing('node/1'), key('railway'), '"station"'], [thing('node/1'), key('name'), '"Lake"'])],
    [/key:railway/, table([thing('node/1'), 'POINT(-87.63 41.88)'])],
    [/rel:member/, table([thing('relation/9'), thing('node/5'), 'POINT(-87.6301 41.8801)'])],
    [/./, table()],
  ]);
  const { stations } = parseStations(await Q.stations(box, run()), await Q.routes(box, run()));
  assert.deepEqual(stations.map((s) => [s.id, s.name, s.types, s.pos]), [['n1', 'Lake', ['metro'], [41.88, -87.63]]]);
});

test('waits when the server says so, and gives up on an answer cut short', async (t) => {
  let first = true;
  const asked = serve(t, [[/./, () => {
    if (first) { first = false; return new Response('Please retry in 0s', { status: 429 }); }
    return new Response(table([thing('node/7'), 'POINT(1 2)', '"A"', '']));
  }]]);
  const r = run();
  assert.equal(await Q.busStops(box, r), '7\t2\t1\tA\t');
  assert.equal(asked.length, 2);
  assert.match(r.notes[0], /short pause/);

  t.mock.restoreAll();
  serve(t, [[/./, () => new Response(`${table()}!!!!>># An error has occurred`)]]);
  await assert.rejects(Q.busStops(box, run()), /half way/);
});
