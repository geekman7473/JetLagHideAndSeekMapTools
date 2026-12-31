// Takes what the map files need out of OpenStreetMap's file of the whole planet, sorted by region.
//
// The file is too large to store on GitHub's machines, so it is read once, front to back in spirit but in this
// order: relations (which say what lines and points they need), ways (which say what points they need), nodes.
// Several threads share the work. What was picked is kept in files, what is needed in long rows of bits.
//   node tools/planet.mjs <planet file> <folder> <region id>...      called by tools/build.mjs
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { unpack } from '../js/coords.js';
import { LOOKS, isBus, isBuswayTag, rapidShare, usedTags, wanted } from './pack.mjs';
import { drawPath, nodeLine, relationLine, wayLine } from './osm.mjs';
import { NODES, blocksIn, chunkOf, eachRef, openSource, readHeader, sections } from './pbf.mjs';

const CHUNK = 48e6;
const CELLS = 40, COLS = 360 * CELLS, ROWS = 180 * CELLS; // regions are drawn on a grid of 1/40 degree, some 2 km
const NONE = 1e9; // added to latitudes, so that 0 means "not in the file"
const OWN = 1 << 24; // numbers of region lists from here on are a thread's own

// Memory shared between threads is free once all of them have cleaned up, which they do not get round to by themselves.
setFlagsFromString('--expose-gc');
const cleanUp = runInNewContext('gc');

/* ---------- Rows of bits, shared between threads ---------- */

// Threads are given the bare memory (`buffer`) and make their own arrays of it. Handing over the arrays themselves
// fails without a word from 4 GB on: Node 24 and 26 cut their length to what is left after whole multiples of 4 GB.

class Bits {
  constructor(buffer) { this.words = new Int32Array(buffer); }
  static room(most) { return new SharedArrayBuffer(4 * (Math.floor(most / 32) + 1)); }
  has(n) { const w = (n / 32) | 0; return w < this.words.length && (this.words[w] & (1 << (n - w * 32))) !== 0; }
  add(n) { const w = (n / 32) | 0; if (w < this.words.length && !(this.words[w] & (1 << (n - w * 32)))) Atomics.or(this.words, w, 1 << (n - w * 32)); }
}
const ones = (v) => { v -= (v >>> 1) & 0x55555555; v = (v & 0x33333333) + ((v >>> 2) & 0x33333333); return Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24; };
/** Gives each number in a row of bits its place among them, to look things up by. */
class Rank {
  constructor({ bits, sums }) { this.words = new Int32Array(bits); this.sums = new Uint32Array(sums); }
  /** What the constructor needs, and how many there are. */
  static of(bits) {
    const words = new Int32Array(bits), sums = new Uint32Array(new SharedArrayBuffer(4 * ((words.length >> 3) + 2)));
    let n = 0;
    for (let w = 0; w < words.length; w++) { if (!(w & 7)) sums[w >> 3] = n; if (words[w]) n += ones(words[w]); }
    return { bits, sums: sums.buffer, count: n };
  }
  /** -1 if it is not among them. */
  at(id) {
    const { words } = this, w = (id / 32) | 0, bit = id - w * 32;
    if (w >= words.length || !(words[w] & (1 << bit))) return -1;
    let n = this.sums[w >> 3];
    for (let i = w & ~7; i < w; i++) if (words[i]) n += ones(words[i]);
    return bit ? n + ones(words[w] & ((1 << bit) - 1)) : n;
  }
}

/* ---------- Regions on a grid ---------- */

/** Which regions each cell touches: numbers into `lists`, 0 for none. */
export function drawRegions(outlines) {
  const cells = new Uint16Array(new SharedArrayBuffer(2 * COLS * ROWS)), lists = [[]], with_ = new Map();
  const add = (cell, r) => {
    const old = cells[cell], list = lists[old];
    if (list.at(-1) === r) return;
    const key = old * 65536 + r;
    if (!with_.has(key)) with_.set(key, lists.push([...list, r]) - 1);
    cells[cell] = with_.get(key);
  };
  const col = (x) => Math.max(0, Math.min(COLS - 1, Math.floor(x))), row = (y) => Math.max(0, Math.min(ROWS - 1, Math.floor(y)));
  outlines.forEach((rings, r) => {
    const crossings = new Map(); // row -> where the outline crosses its middle
    for (const ring of rings) {
      ring.forEach(([lat, lng], i) => {
        const [lat2, lng2] = ring[(i + 1) % ring.length];
        let y1 = (lat + 90) * CELLS, x1 = (lng + 180) * CELLS, y2 = (lat2 + 90) * CELLS, x2 = (lng2 + 180) * CELLS;
        if (y1 > y2) [y1, x1, y2, x2] = [y2, x2, y1, x1];
        for (let y = row(y1); y <= row(y2); y++) { // every cell the edge runs through
          const at = (v) => (y2 === y1 ? null : x1 + ((x2 - x1) * (Math.max(y1, Math.min(y2, v)) - y1)) / (y2 - y1));
          const a = at(y) ?? x1, b = at(y + 1) ?? x2;
          for (let x = col(Math.min(a, b)); x <= col(Math.max(a, b)); x++) add(y * COLS + x, r);
          if (y1 <= y + 0.5 && y2 > y + 0.5) { if (!crossings.has(y)) crossings.set(y, []); crossings.get(y).push(at(y + 0.5)); }
        }
      });
    }
    for (const [y, xs] of crossings) {
      xs.sort((a, b) => a - b);
      for (let i = 0; i + 1 < xs.length; i += 2) for (let x = Math.ceil(xs[i] - 0.5); x + 0.5 < xs[i + 1]; x++) add(y * COLS + x, r);
    }
  });
  return { cells: cells.buffer, lists };
}

/* ---------- The steps, as each thread does them ---------- */

/** Writes to files of a size that can be read whole, in large pieces. `name` gives the name of each. */
class Out {
  constructor(name) { this.name = name; this.files = 0; this.fd = null; this.parts = []; this.size = 0; this.written = 0; }
  bytes(b) { this.parts.push(b); this.size += b.length; if (this.size > 4e6) this.flush(); }
  line(s) { this.bytes(Buffer.from(`${s}\n`)); }
  flush() {
    if (!this.size) return;
    this.fd ??= openSync(this.name(this.files++), 'w');
    const b = Buffer.concat(this.parts);
    for (let p = 0; p < b.length;) p += writeSync(this.fd, b, p);
    this.parts = []; this.size = 0; this.written += b.length;
    if (this.written > 1.2e8) this.close();
  }
  close() { this.flush(); if (this.fd != null) closeSync(this.fd); this.fd = null; this.written = 0; }
}
/** Writes lines to the files of regions. */
class Sorter {
  constructor(work, count) { this.name = (r) => join(work, 'regions', `${r}.${workerData.n}`); this.parts = Array.from({ length: count }, () => []); this.sizes = new Array(count).fill(0); this.size = 0; }
  add(regions, line) {
    for (const r of regions) { this.parts[r].push(line); this.sizes[r] += line.length; this.size += line.length; if (this.sizes[r] > 5e5) this.flush(r); }
    if (this.size > 6e7) this.close();
  }
  flush(r) { if (this.sizes[r]) appendFileSync(this.name(r), `${this.parts[r].join('\n')}\n`); this.parts[r] = []; this.size -= this.sizes[r]; this.sizes[r] = 0; }
  close() { this.parts.forEach((_, r) => this.flush(r)); }
}
function* linesOf(file) {
  const b = readFileSync(file);
  for (let p = 0; p < b.length;) { const e = b.indexOf(10, p); yield b.utf8Slice(p, e); p = e + 1; }
}

// A way, as kept between steps: length of all, number, length of tags, tags as JSON, nodes as in the source.
function wayBytes(id, tags, data, from, to) {
  const t = Buffer.from(JSON.stringify(tags)), out = Buffer.allocUnsafe(16 + t.length + to - from);
  out.writeUInt32LE(out.length, 0); out.writeDoubleLE(id, 4); out.writeUInt32LE(t.length, 12); t.copy(out, 16); data.copy(out, 16 + t.length, from, to);
  return out;
}
function* waysOf(file) {
  const b = readFileSync(file);
  for (let p = 0; p < b.length;) {
    const end = p + b.readUInt32LE(p), refs = p + 16 + b.readUInt32LE(p + 12);
    yield { b, from: p, id: b.readDoubleLE(p + 4), tags: () => b.utf8Slice(p + 16, refs), refs, end };
    p = end;
  }
}

const steps = {
  async relations({ blocks, file, need }) {
    const out = new Out(file('relations')), buses = new Out(file('buses'));
    let kept = 0;
    for await (const { block } of blocks()) {
      block.relations(LOOKS, (id, tags, members) => {
        const good = wanted('r', tags);
        if (!good && !isBus(tags)) return;
        const list = members(), line = relationLine(id, usedTags(tags), list);
        if (isBus(tags)) { buses.line(line); for (const [type, ref] of list) if (type === 'w') need.busWays.add(ref); }
        if (!good) return;
        kept++;
        out.line(line);
        for (const [type, ref] of list) if (type === 'w') need.ways.add(ref); else if (type === 'n') { need.points.add(ref); need.nodes.add(ref); }
      });
    }
    out.close(); buses.close();
    return kept;
  },

  async ways({ blocks, file, need }) {
    const out = new Out(file('ways')), maybe = new Out(file('busways'));
    let kept = 0;
    for await (const { block } of blocks()) {
      block.ways(LOOKS, (id, looks, tagsOf, from, to) => {
        const tags = looks ? tagsOf() : null, good = !!tags && wanted('w', tags);
        if (good && isBuswayTag(tags)) need.lanes.add(id);
        if (good || need.ways.has(id)) {
          kept++;
          need.kept.add(id);
          eachRef(block.data, from, to, (n) => need.nodes.add(n));
          out.bytes(wayBytes(id, usedTags(tags ?? tagsOf()), block.data, from, to));
        } else if (need.busWays.has(id)) maybe.bytes(wayBytes(id, usedTags(tagsOf()), block.data, from, to));
      });
    }
    out.close(); maybe.close();
    return kept;
  },

  // Which bus routes may be rapid transit shows only once all busways are known.
  async buses({ files, file, need }) {
    const out = new Out(file('relations'));
    let kept = 0;
    for (const f of files('buses')) {
      for (const line of linesOf(f)) {
        const [, id, tags, members] = JSON.parse(line), refs = members.map(([key, role]) => [key[0], +key.slice(1), role]);
        const share = rapidShare(tags, refs.length, refs.filter(([type, ref]) => type === 'w' && need.lanes.has(ref)).length);
        if (share == null) continue;
        kept++;
        out.line(relationLine(id, tags, refs, share));
        for (const [type, ref] of refs) if (type === 'w') need.chosen.add(ref); else if (type === 'n') { need.points.add(ref); need.nodes.add(ref); }
      }
    }
    out.close();
    return kept;
  },
  async busways({ files, file, need }) {
    const out = new Out(file('ways'));
    let kept = 0;
    for (const f of files('busways')) {
      for (const w of waysOf(f)) {
        if (!need.chosen.has(w.id)) continue;
        kept++;
        need.kept.add(w.id);
        eachRef(w.b, w.refs, w.end, (n) => need.nodes.add(n));
        out.bytes(Buffer.from(w.b.subarray(w.from, w.end)));
      }
    }
    out.close();
    return kept;
  },

  async nodes({ blocks, need, places, grid, sorter }) {
    let kept = 0;
    for await (const { block } of blocks()) {
      block.nodes(LOOKS, (id, lat, lng, looks, at) => {
        const i = places.rank.at(id);
        if (i >= 0) { places.at[2 * i] = lat + NONE; places.at[2 * i + 1] = lng; }
        if (!looks && (i < 0 || !need.points.has(id))) return;
        const tags = block.nodeTags(at);
        if (!wanted('n', tags) && !(i >= 0 && need.points.has(id))) return;
        kept++;
        sorter.add(grid.lists[grid.at(lat, lng)], nodeLine(id, usedTags(tags), lat, lng));
      });
    }
    return kept;
  },

  /** Which regions each way is in. Returns the lists this thread had to make, and how many positions were there and not. */
  async placeWays({ files, places, grid, wayLists }) {
    const own = new Map(), made = [];
    let found = 0, missing = 0;
    const join_ = (a, b) => { // two lists' numbers -> number of the list with both
      if (a === b || !b) return a;
      if (!a) return b;
      const x = a >= OWN ? made[a - OWN] : grid.lists[a], y = grid.lists[b];
      if (y.every((r) => x.includes(r))) return a;
      const all = [...new Set([...x, ...y])].sort((p, q) => p - q), key = all.join();
      if (!own.has(key)) own.set(key, made.push(all) - 1 + OWN);
      return own.get(key);
    };
    for (const f of files('ways')) {
      for (const w of waysOf(f)) {
        let list = 0;
        eachRef(w.b, w.refs, w.end, (n) => {
          const i = places.rank.at(n), lat = i < 0 ? 0 : places.at[2 * i];
          if (!lat) { missing++; return; }
          found++;
          list = join_(list, grid.at(lat - NONE, places.at[2 * i + 1]));
        });
        // The thread's number goes in the high bits, so that the others can tell whose list it is.
        wayLists.at[wayLists.rank.at(w.id)] = list >= OWN ? (list - OWN) + OWN * (workerData.n + 1) : list;
      }
    }
    return { made, found, missing };
  },

  /** Sorts the groups. Returns the ways that must also go where they are not, to complete an outline there. */
  async placeRelations({ files, places, grid, wayLists, regionsOf, sorter }) {
    const extra = [];
    for (const f of files('relations')) {
      for (const line of linesOf(f)) {
        const [, , tags, members] = JSON.parse(line), regions = new Set(), ways = [];
        for (const [key] of members) {
          if (key[0] === 'w') {
            const i = wayLists.rank.at(+key.slice(1));
            if (i >= 0) { ways.push(+key.slice(1)); for (const r of regionsOf(wayLists.at[i])) regions.add(r); }
          } else if (key[0] === 'n') {
            const i = places.rank.at(+key.slice(1)), lat = i < 0 ? 0 : places.at[2 * i];
            if (lat) for (const r of grid.lists[grid.at(lat - NONE, places.at[2 * i + 1])]) regions.add(r);
          }
        }
        if (!regions.size) continue;
        sorter.add(regions, line);
        // A lake or park across a border is no use in part. Countries are: only the borders near by matter.
        if (tags.type === 'multipolygon' || (tags.type === 'boundary' && tags.boundary !== 'administrative')) {
          for (const w of ways) {
            const here = regionsOf(wayLists.at[wayLists.rank.at(w)]), more = [...regions].filter((r) => !here.includes(r));
            if (more.length) extra.push([w, more]);
          }
        }
      }
    }
    return extra;
  },
  async sortWays({ files, places, wayLists, regionsOf, extra, sorter }) {
    let lats = new Float64Array(2048), lngs = new Float64Array(2048);
    for (const f of files('ways')) {
      for (const w of waysOf(f)) {
        let regions = regionsOf(wayLists.at[wayLists.rank.at(w.id)]);
        if (extra.has(w.id)) regions = [...new Set([...regions, ...extra.get(w.id)])];
        if (!regions.length) continue;
        let n = 0, first = null, last = null;
        eachRef(w.b, w.refs, w.end, (id) => {
          const i = places.rank.at(id), lat = i < 0 ? 0 : places.at[2 * i];
          if (!lat) return;
          if (n === lats.length) { const a = new Float64Array(2 * n), b = new Float64Array(2 * n); a.set(lats); b.set(lngs); lats = a; lngs = b; }
          first ??= id; last = id;
          lats[n] = lat - NONE; lngs[n++] = places.at[2 * i + 1];
        });
        if (n) sorter.add(regions, wayLine(w.id, w.tags(), first, last, drawPath(lats, lngs, n)));
      }
    }
  },
};

async function thread() {
  const { n, work } = workerData;
  const bits = (o) => Object.fromEntries(Object.entries(o).map(([k, buffer]) => [k, new Bits(buffer)]));
  let source = null;
  const kept = {}; // what earlier steps were given and later ones need too
  parentPort.on('message', async ({ step, url, next, from, to, ...given }) => {
    try {
      Object.assign(kept, given);
      cleanUp();
      const { need, places, wayLists, grid, lists, extra } = kept, take = () => Atomics.add(next, 0, 1);
      const cells = grid && new Uint16Array(grid.cells);
      const s = {
        need: bits(need), file: (kind) => (i) => join(work, `${kind}.${step}-${n}-${i}`), extra,
        places: places && { rank: new Rank(places), at: new Int32Array(places.at) }, wayLists: wayLists && { rank: new Rank(wayLists), at: new Uint32Array(wayLists.at) },
        grid: grid && { lists: grid.lists, at: (lat, lng) => cells[Math.min(ROWS - 1, Math.floor((lat / 1e7 + 90) * CELLS)) * COLS + Math.min(COLS - 1, Math.floor((lng / 1e7 + 180) * CELLS))] },
        regionsOf: (l) => (l < OWN ? grid.lists[l] : lists[Math.floor(l / OWN) - 1][l % OWN]),
        sorter: grid && new Sorter(work, grid.count),
        *files(kind) { const all = readdirSync(work).filter((f) => f.startsWith(`${kind}.`)).sort(); for (let i; (i = take()) < all.length;) yield join(work, all[i]); },
        async *blocks() { // fetches the next piece while this one is worked on
          const piece = () => { const a = from + take() * CHUNK, b = Math.min(to, a + CHUNK); return a >= to ? null : { a, b, bytes: chunkOf(source, a, b).then((x) => [x], (err) => [null, err]) }; };
          for (let now = piece(), then; now; now = then) {
            then = piece();
            const [bytes, err] = await now.bytes;
            if (err) throw err;
            yield* blocksIn(source, now.a, now.b, bytes);
          }
        },
      };
      if (url) source ??= await openSource(url);
      const result = await steps[step](s);
      s.sorter?.close();
      parentPort.postMessage({ result });
    } catch (err) { parentPort.postMessage({ error: err.stack }); }
  });
}

/* ---------- All steps ---------- */

/**
 * Writes files `regions/<number>.<thread>` in the folder `work`, for the outlines of the same numbers.
 * Their lines are read by readLine in osm.mjs. Returns the day the data is from.
 */
export async function cut(where, work, outlines) {
  const start = Date.now(), source = await openSource(where), { date, sorted } = await readHeader(source);
  if (!sorted) throw new Error(`${where} is not sorted.`);
  const at = await sections(source), gb = (n) => `${(n / 1e9).toFixed(1)} GB`;
  console.log(`${source.url} of ${date}: nodes ${gb(at.ways)}, ways ${gb(at.relations - at.ways)}, relations ${gb(source.size - at.relations)}`);
  mkdirSync(join(work, 'regions'), { recursive: true });

  const threads = Array.from({ length: Math.max(2, Math.min(8, availableParallelism())) }, (_, n) => new Worker(fileURLToPath(import.meta.url), { workerData: { n, work }, resourceLimits: { maxOldGenerationSizeMb: 1500 } }));
  const run = async (step, given = {}, what = '') => {
    cleanUp();
    const t = Date.now(), next = new Int32Array(new SharedArrayBuffer(4));
    const results = await Promise.all(threads.map((w) => new Promise((resolve, reject) => {
      w.removeAllListeners();
      w.once('message', ({ result, error }) => (error ? reject(new Error(error)) : resolve(result))).once('error', reject).once('exit', () => reject(new Error('A thread stopped.')));
      w.postMessage({ step, next, ...given });
    })));
    const total = results.every((n) => typeof n === 'number') ? ` ${results.reduce((a, b) => a + b, 0).toLocaleString('en')} ${what}` : '';
    console.log(`${step}:${total} in ${((Date.now() - t) / 1000).toFixed(0)} s, memory ${gb(process.memoryUsage.rss())}`);
    return results;
  };
  const drop = (kind) => readdirSync(work).filter((f) => f.startsWith(`${kind}.`)).forEach((f) => rmSync(join(work, f)));
  try {
    const top = await highest(source, at), nodes = () => Bits.room(top.node), ways = () => Bits.room(top.way);
    let need = { nodes: nodes(), points: nodes(), ways: ways(), busWays: ways(), lanes: ways(), chosen: ways(), kept: ways() }, { url } = source;
    await run('relations', { url, from: at.relations, to: source.size, need }, 'groups');
    await run('ways', { url, from: at.ways, to: at.relations }, 'lines');
    await run('buses', {}, 'routes');
    await run('busways', {}, 'lines');
    drop('buses'); drop('busways');

    const rank = Rank.of(need.nodes), places = { ...rank, at: new SharedArrayBuffer(8 * rank.count) };
    const grid = { ...drawRegions(outlines), count: outlines.length };
    console.log(`${rank.count.toLocaleString('en')} positions to find; ${grid.lists.length} kinds of place on the grid`);
    // GitHub's machines have 16 GB, and the positions take over 4. So rows of bits go as soon as they are done with.
    const waysKept = Rank.of(need.kept);
    need = { points: need.points };
    await run('nodes', { url, from: 0, to: at.ways, places, grid, need }, 'points');
    need = {};

    const wayLists = { ...waysKept, at: new SharedArrayBuffer(4 * waysKept.count) };
    const placed = await run('placeWays', { wayLists, need }), lists = placed.map((p) => p.made), sum = (k) => placed.reduce((n, p) => n + p[k], 0);
    // The planet file holds every node its ways have. Lines without theirs would vanish from the map unnoticed.
    if (sum('missing') > sum('found') * 0.02) throw new Error(`${sum('missing')} positions are missing, and only ${sum('found')} are there.`);
    const extra = new Map();
    for (const [w, more] of (await run('placeRelations', { lists })).flat()) extra.set(w, [...new Set([...(extra.get(w) ?? []), ...more])]);
    await run('sortWays', { extra });
    drop('ways'); drop('relations');
  } finally { await Promise.all(threads.map((w) => w.terminate())); await source.close(); }
  console.log(`Sorted by region after ${((Date.now() - start) / 60000).toFixed(0)} minutes`);
  return date;
}

/** The highest numbers of nodes and ways, from the last block of each. */
async function highest(source, at) {
  const last = async (end) => {
    for (let size = 1e7; ; size *= 4) {
      let found = null;
      for await (const { block } of blocksIn(source, Math.max(0, end - size), end)) found = block;
      if (found || size > end) return found;
    }
  };
  let node = 0, way = 0;
  const [n, w] = await Promise.all([last(at.ways), last(at.relations)]);
  if (n?.kind === NODES) n.nodes(new Map(), (id) => { node = Math.max(node, id); });
  if (w && w.kind !== NODES) w.ways(new Map(), (id) => { way = Math.max(way, id); });
  return { node, way };
}

if (!isMainThread) thread();
else if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , where, work, ...ids] = process.argv, outlines = JSON.parse(readFileSync(new URL('./outlines.json', import.meta.url)));
  writeFileSync(join(work, 'date'), await cut(where, work, ids.map((id) => outlines[id].map(unpack))));
}
