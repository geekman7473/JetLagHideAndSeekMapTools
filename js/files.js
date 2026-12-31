// Reads the map files prepared by tools/build.mjs: one folder per country, or per state or
// province of a large one. They answer the same questions as qlever.js, in the same form.
import { boundsOf, boxesCover, coverBoxes, growBoxes, insideTest } from './area.js';
import { Shapes, limits } from './shapes.js';
import { unpack, unpackNumbers, joinRings } from './coords.js';
import { toVec, EARTH_M } from './geo.js';
import { loadSeas } from './seas.js';
import { loadFile, saveFile, keepFiles } from './store.js';

const FORMAT = 1; // as in tools/pack.mjs
const FOLDER = new URL('../regions/', import.meta.url);
const PARTS = ['transit', 'bus', 'places'];
// Regions near the play area, for places just outside it: how far to look, in steps, and how much to fetch for that.
const NEAR_KM = [20, 50, 115], NEAR_MB = 25;

/* ---------- Which files ---------- */

let index = null;
/** The list of regions: [{ id, name, outline, date, bytes }]. Those without files have no `date`. Null if there is no list. */
function regions() {
  index ??= (async () => {
    const res = await fetch(new URL('index.json', FOLDER), { cache: 'no-cache' });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const list = await res.json();
    return list.format === FORMAT ? list.regions : null;
  })().catch((err) => { index = null; throw err; });
  return index;
}

const outlineOf = (region) => ({ region, closed: true, parts: region.outline.map(unpack).map((r) => [...r, r[0]]) });

/** Spots all over the play area and along its border. */
function samplesOf(rings) {
  const inside = insideTest(rings), out = [], N = 30;
  for (const b of coverBoxes(rings)) {
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      const p = [b.s + ((b.n - b.s) * (y + 0.5)) / N, b.w + ((b.e - b.w) * (x + 0.5)) / N];
      if (inside(p)) out.push(p);
    }
  }
  const total = rings.reduce((n, r) => n + r.pts.length, 0), step = Math.max(1, Math.ceil(total / 1500));
  return [...out, ...rings.flatMap((r) => r.pts.filter((_, i) => i % step === 0))];
}

/** The fewest regions that hold the play area. Null if part of it has no files. `atSea` tells open sea from land. */
export function pickRegions(list, rings, atSea = () => false) {
  const all = boundsOf(rings.flatMap((r) => r.pts));
  const near = list.map(outlineOf).filter((o) => { const b = limits(o.parts); return b.s <= all.n && b.n >= all.s && b.w <= all.e && b.e >= all.w; });
  const one = near.map((o) => new Shapes([o])), samples = samplesOf(rings), chosen = [];
  // Outlines are simplified, so ground this close to a chosen region's edge counts as in it.
  const span = Math.max(all.n - all.s, all.e - all.w) * 111_195, slack = (150 + span / 1000) / EARTH_M;
  let left = samples;
  while (left.length) {
    const held = one.map((o) => left.filter((p) => o.contains(0, p)).length), most = Math.max(0, ...held);
    if (!most) break;
    // Of equals, take the smallest: Hamburg rather than all of its neighbour.
    const best = held.map((n, i) => i).filter((i) => held[i] === most).sort((a, b) => sizeOf(near[a]) - sizeOf(near[b]))[0];
    if (!near[best].region.date) return null;
    chosen.push(near[best].region);
    left = left.filter((p) => !one[best].contains(0, p) && one[best].toEdge(toVec(p)) > slack);
    // Countries include the sea along their coast, and so do their neighbours' files. That is no reason to fetch those.
    if (chosen.length === 1) left = left.filter((p) => !atSea(p));
  }
  // What no region holds is open sea.
  return left.length > samples.length * 0.5 ? null : chosen;
}
const sizeOf = ({ parts }) => { const b = limits(parts); return (b.n - b.s) * (b.e - b.w); };

/** The regions to use for a play area, or null if there are no files for it. Fails if the list cannot be fetched. */
export async function choose(rings) {
  const list = await regions();
  if (!list) return null;
  const seas = await loadSeas();
  return pickRegions(list, rings, (p) => seas.insideAny(p));
}

/** Whether a line from p to q runs through a box. */
function crosses([lat, lng], [lat2, lng2], b) {
  let from = 0, to = 1;
  for (const [start, step, least, most] of [[lat, lat2 - lat, b.s, b.n], [lng, lng2 - lng, b.w, b.e]]) {
    if (!step) { if (start < least || start > most) return false; continue; }
    const t = (least - start) / step, u = (most - start) / step;
    from = Math.max(from, Math.min(t, u));
    to = Math.min(to, Math.max(t, u));
  }
  return from <= to;
}
/** Whether a region has any of some boxes. */
function reaches(region, boxes) {
  const { parts } = outlineOf(region), near = boxes.filter((b) => meets([b])(limits(parts)));
  if (!near.length) return false;
  if (parts.some((ring) => ring.some((p, i) => i && near.some((b) => crosses(ring[i - 1], p, b))))) return true;
  const shape = new Shapes([{ closed: true, parts }]);
  return near.some((b) => shape.contains(0, [b.s, b.w]));
}
/** All other regions near a play area, each with the step of NEAR_KM it is within. Those without files are among them. */
export function pickNear(list, rings, chosen) {
  const boxes = coverBoxes(rings), out = [];
  for (const r of list) {
    if (chosen.some((c) => c.id === r.id) || !reaches(r, growBoxes(boxes, NEAR_KM.at(-1)))) continue;
    out.push({ ...r, km: NEAR_KM.find((km) => reaches(r, growBoxes(boxes, km))) });
  }
  return { boxes: growBoxes(boxes, NEAR_KM.at(-1)), regions: out };
}
export async function around(rings, chosen) {
  const list = chosen && await regions();
  return list ? pickNear(list, rings, chosen) : null;
}

/* ---------- Fetching them ---------- */

let mine = [], outlines = []; // regions in use
let near = null;              // what `around` gave
const have = new Set();       // regions whose places are here already
const files = new Map();      // region and part -> what is in the file, or a promise of it
const open = new Map();       // part and regions -> a reader, or a promise of it

export function use(list, others = null) {
  const names = (l) => JSON.stringify((l ?? []).map((r) => [r.id, r.date]));
  if (names(list) === names(mine) && names(others?.regions) === names(near?.regions)) { near = others; return; }
  mine = list ?? [];
  near = others;
  outlines = mine.map((r) => new Shapes([outlineOf(r)]));
  open.clear(); files.clear(); have.clear();
  if (mine.length) keepFiles([...mine, ...(near?.regions ?? [])].map((r) => r.id));
}
export const inUse = () => mine.length > 0;
export const megabytes = (list) => list.reduce((n, r) => n + Object.values(r.bytes).reduce((a, b) => a + b, 0), 0) / 1e6;
const placesMb = (list) => list.reduce((n, r) => n + r.bytes.places, 0) / 1e6;

async function unzip(data) {
  const bytes = new Uint8Array(data);
  // Some web servers unzip on the way out.
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return new TextDecoder().decode(bytes);
  return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
}

/** Gives a file's text, and keeps the file for next time. */
async function textOf({ id, date }, part) {
  const saved = await loadFile(id, part);
  let text = null;
  if (saved?.date === date) text = await unzip(saved.data).catch(() => null);
  if (!text) {
    const res = await fetch(new URL(`${id}/${part}.json.gz?${date}`, FOLDER), { signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.arrayBuffer();
    text = await unzip(data); // before saving, as this fails if some of it is missing
    await saveFile(id, part, { date, data });
  }
  if (part === 'places') have.add(id);
  return text;
}
/** What is in a file. Each is read once, also if several readers need it. */
function contents(region, part) {
  const key = `${region.id} ${part}`;
  if (!files.has(key)) {
    const waiting = textOf(region, part).then((text) => {
      const out = JSON.parse(text);
      if (out.format !== FORMAT) throw new Error('the map files are of another version');
      return out;
    }).catch((err) => { if (files.get(key) === waiting) files.delete(key); throw err; });
    files.set(key, waiting);
  }
  return files.get(key);
}

/** Whether all of some boxes is in the regions in use. */
const covers = (boxes) => boxes.every((b) => {
  for (let y = 0; y <= 8; y++) for (let x = 0; x <= 8; x++) {
    const p = [b.s + ((b.n - b.s) * y) / 8, b.w + ((b.e - b.w) * x) / 8];
    if (!outlines.some((o) => o.contains(0, p))) return false;
  }
  return true;
});

/** The neighbours that hold the rest of some boxes. Null if some have no files, or are too much to fetch for one question. */
function neighbours(boxes) {
  if (!near || !boxesCover(near.boxes, boxes)) return null;
  const list = near.regions.filter((r) => reaches(r, boxes));
  return list.every((r) => r.date) && placesMb(list.filter((r) => !have.has(r.id))) <= NEAR_MB ? list : null;
}

/** A reader for one part of the files, or null if the live servers must answer instead. */
export async function reader(part, boxes, run) {
  if (!mine.length) return null;
  const more = !run.beyond || covers(boxes) ? [] : part === 'places' ? neighbours(boxes) : null;
  if (!more) return null;
  const all = [...mine, ...more], key = [part, ...all.map((r) => r.id)].join(' ');
  // Not tied to `run.signal`: others may be waiting for the same file.
  if (!open.has(key)) open.set(key, Promise.all(all.map((r) => contents(r, part))).then((list) => new READERS[part](list)));
  const waiting = open.get(key);
  try { return await waiting; } catch (err) {
    if (open.get(key) === waiting) open.delete(key);
    console.warn(`The map files could not be used (${part}).`, err);
    return null;
  }
}
/** Fetches everything, so that the game no longer needs the live servers. */
export const fetchAll = (run) => Promise.all(PARTS.map((part) => reader(part, [], run)));
/** Fetches the neighbours too, as far out as NEAR_MB allows. Can go on while the game is played. */
export async function fetchNear() {
  const now = near, with_ = (now?.regions ?? []).filter((r) => r.date);
  const list = NEAR_KM.map((km) => with_.filter((r) => r.km <= km)).filter((l) => placesMb(l) <= NEAR_MB).at(-1) ?? [];
  for (const r of list) {
    if (near !== now) return;
    try { await textOf(r, 'places'); } catch (err) { console.warn(`The map of ${r.name} could not be fetched.`, err); }
  }
}

/* ---------- Reading them ---------- */

const KINDS = { n: 'node', w: 'way', r: 'relation' };
const longId = (key) => `${KINDS[key[0]]}/${key.slice(1)}`;
const inAny = (boxes) => ([lat, lng]) => boxes.some((b) => lat >= b.s && lat <= b.n && lng >= b.w && lng <= b.e);
const meets = (boxes) => (l) => boxes.some((b) => l.s <= b.n && l.n >= b.s && l.w <= b.e && l.e >= b.w);
const geometry = (pts) => pts.map(([lat, lon]) => ({ lat, lon }));
/** One entry per key, though regions overlap. */
const once = (list, key) => [...new Map(list.map((x) => [key(x), x])).values()];

/** Lines by number, read when first needed. */
class Lines {
  constructor(texts) { this.texts = texts; this.read = new Array(texts.length); }
  get(i) { return (this.read[i] ??= (() => { const pts = unpack(this.texts[i]); return { pts, ...limits([pts]) }; })()); }
}
const rowsOf = ({ ids, at, tags }) => unpack(at).map((pos, i) => ({ key: ids[i], pos, tags: tags[i] }));
const element = ({ key, pos, tags }) => ({ type: KINDS[key[0]], id: +key.slice(1), tags, lat: pos[0], lon: pos[1] });

/** Tracks of some routes, and which of them each route uses. */
class Tracks {
  constructor(files) { this.files = files.map((f) => ({ lines: new Lines(f.tracks), of: new Map(f.routes.map((r) => [r[0], r.at(-1)])) })); }
  parts(boxes, ids) {
    const near = meets(boxes), out = [];
    for (const { lines, of } of this.files) {
      for (const i of new Set(ids.flatMap((id) => unpackNumbers(of.get(id) ?? '')))) { const l = lines.get(i); if (near(l)) out.push([l.s, l.pts]); }
    }
    return this.files.length > 1 ? once(out, ([, pts]) => pts.join()).map(([, pts]) => pts) : out.map(([, pts]) => pts);
  }
}

class Transit extends Tracks {
  constructor(files) {
    super(files);
    this.places = once(files.flatMap((f) => rowsOf(f.stations)), (x) => x.key);
    this.boats = once(files.flatMap((f) => f.boats), ([id]) => id).map(([id, tags, line]) => ({ id, tags, pts: unpack(line) }));
    this.routeList = files.flatMap((f) => { const at = unpack(f.stops); return f.routes.map(([id, tags, stops]) => ({ id, tags, stops: unpackNumbers(stops).map((i) => at[i]) })); });
  }
  stations(boxes) {
    const near = meets(boxes), here = inAny(boxes);
    return [...this.places.filter((x) => here(x.pos)).map(element),
      ...this.boats.filter((b) => near(limits([b.pts]))).map(({ id, tags, pts }) => ({ type: 'way', id, tags, geometry: geometry(pts) }))];
  }
  routes(boxes) {
    const here = inAny(boxes), found = new Map();
    for (const { id, tags, stops } of this.routeList) {
      const some = stops.filter(here);
      if (!some.length) continue;
      if (!found.has(id)) found.set(id, { tags, stops: new Map() });
      for (const p of some) found.get(id).stops.set(p.join(), p);
    }
    return [...found].flatMap(([id, { tags, stops }]) => [{ type: 'relation', id, tags: { ...tags, type: 'route' } },
      ...[...stops.values()].map(([lat, lon]) => ({ type: 'node', id: 0, tags: {}, lat, lon }))]);
  }
  ferries(boxes, ids) { const near = meets(boxes); return this.boats.filter((b) => ids.includes(-b.id) && near(limits([b.pts]))).map((b) => b.pts); }
}

class Bus extends Tracks {
  constructor(files) {
    super(files);
    this.signs = once(files.flatMap(({ stops: { ids, at, names, english } }) => {
      const numbers = unpackNumbers(ids);
      return unpack(at).map((pos, i) => ({ id: numbers[i], pos, name: names[i], en: english[i] ?? '' }));
    }), (x) => x.id);
    this.routeList = files.flatMap((f) => { const halts = rowsOf(f.halts); return f.routes.map(([id, tags, share, stops]) => ({ id, tags, share, stops: unpackNumbers(stops).map((i) => halts[i]) })); });
    this.ways = once(files.flatMap((f) => f.busways), (x) => x).map(unpack);
  }
  /** As qlever.js: routes that may be rapid transit, each followed by its stops, then busways and a count of bus stops. */
  bus(boxes, rings) {
    // Shapes sorts the border by latitude, which matters with tens of thousands of stops.
    const border = new Shapes([{ closed: true, parts: rings.map((r) => [...r.pts, r.pts[0]]) }]), inside = (p) => border.contains(0, p);
    const here = inAny(boxes), near = meets(boxes), routes = new Map();
    for (const { id, tags, share, stops } of this.routeList) {
      if (!stops.some((s) => here(s.pos))) continue;
      if (!routes.has(id)) routes.set(id, { tags, share, stops: new Map() });
      const r = routes.get(id);
      r.share = Math.max(r.share, share); // a region has only its own part of the busway
      for (const s of stops) r.stops.set(s.key, s);
    }
    return [...[...routes].flatMap(([id, { tags, share, stops }]) => [{ type: 'relation', id, share, tags: { ...tags, type: 'route' } }, ...[...stops.values()].map(element)]),
      ...this.ways.filter((pts) => near(limits([pts]))).map((pts, i) => ({ type: 'way', id: i, tags: {}, geometry: geometry(pts) })),
      { type: 'count', tags: { total: this.signs.filter((s) => inside(s.pos)).length } }];
  }
  busStops(boxes) {
    const here = inAny(boxes), plain = (s) => s.replace(/\s+/g, ' ');
    return this.signs.filter((s) => here(s.pos)).map((s) => [s.id, ...s.pos, plain(s.name), plain(s.en)].join('\t')).join('\n');
  }
}

class Places {
  constructor(files) {
    this.files = files.map((f) => ({ ...f, borders: new Lines(f.borders), sea: new Set(unpackNumbers(f.sea)) }));
    this.kinds = new Map();
    // A division cut off by the edge of one region may be whole in the next.
    this.areas = once(this.files.flatMap((f) => f.divisions.map(([id, level, name, en, whole, ways]) => ({ id: `relation/${id}`, level, name: en || name, whole, file: f, ways })))
      .sort((a, b) => a.whole - b.whole), (a) => a.id);
  }
  _once(name, make) { if (!this.kinds.has(name)) this.kinds.set(name, make()); return this.kinds.get(name); }

  spots(id, boxes) {
    return this._once(`spots ${id}`, () => once(this.files.flatMap((f) => rowsOf(f.spots[id])), (x) => x.key).map((x) => ({ id: longId(x.key), pos: x.pos, tags: x.tags })))
      .filter((x) => inAny(boxes)(x.pos)).map((x) => ({ ...x }));
  }
  halls(boxes) { return this.files.flatMap((f) => unpack(f.halls)).filter(inAny(boxes)); }

  lines(kind, boxes) {
    return this._once(`lines ${kind}`, () => once(this.files.flatMap((f) => f.lines[kind].flatMap(([tags, list]) => list.map((text) => ({ text, tags })))), (x) => `${x.tags.name} ${x.text}`)
      .map(({ text, tags }, i) => { const pts = unpack(text); return { id: `line/${i}`, tags, size: null, closed: false, parts: [pts], ...limits([pts]) }; })).filter(meets(boxes));
  }
  outlines(kind, boxes) {
    return this._once(`outlines ${kind}`, () => once(this.files.flatMap((f) => f.outlines[kind]), ([key]) => key)
      .map(([key, tags, size, rings]) => { const parts = rings.map(unpack); return { id: longId(key), tags, size, closed: true, parts, ...limits(parts) }; })).filter(meets(boxes));
  }
  water(boxes, least) { return [...this.outlines('water', boxes).filter((x) => x.size > least), ...this.lines('water', boxes)]; }
  shores(names, boxes) {
    return this.outlines('water', boxes).filter((x) => names.includes(x.tags.name) && x.id.startsWith('relation')).map((x) => ({ name: x.tags.name, parts: x.parts }));
  }

  _shape(a) {
    a.lines ??= unpackNumbers(a.ways).map((i) => ({ i, ...a.file.borders.get(i) }));
    a.box ??= limits(a.lines.map((l) => l.pts));
    return a;
  }
  _rings(a) {
    return (a.rings ??= joinRings(this._shape(a).lines.map(({ pts }) => ({ pts, first: pts[0].join(), last: pts.at(-1).join() }))).rings);
  }
  _holds(a, p) { return a.whole === 1 && inAny([this._shape(a).box])(p) && insideTest(this._rings(a).map((r) => ({ pts: r.slice(0, -1) })))(p); }
  _near(boxes, level) {
    const near = meets(boxes);
    return this.areas.filter((a) => (!level || a.level === level) && near(this._shape(a).box) && (a.lines.some(near) || boxes.some((b) => this._holds(a, [b.s, b.w]))));
  }
  divisions(boxes, level) { return this._near(boxes, level).map(({ id, level, name }) => ({ id, level, name })); }
  divisionsAt(pos) { return this.areas.filter((a) => this._holds(a, pos)).map(({ id, level, name }) => ({ id, level, name })); }
  outline(id) { const a = this.areas.find((x) => x.id === id && x.whole); return a ? this._rings(a) : null; }
  borders(level, boxes) {
    const near = meets(boxes), ways = new Map(), sides = new Map();
    for (const f of this.files) {
      for (const [id, l, , , , list] of f.divisions) {
        if (l !== level) continue;
        for (const i of unpackNumbers(list)) {
          const line = f.borders.get(i), key = f.borders.texts[i];
          if (!near(line)) continue;
          ways.set(key, { id: key, parts: [line.pts], sea: f.sea.has(i) });
          if (!sides.has(key)) sides.set(key, []);
          if (!sides.get(key).includes(`relation/${id}`)) sides.get(key).push(`relation/${id}`);
        }
      }
    }
    return { ways: [...ways.values()], sides };
  }
}

const READERS = { transit: Transit, bus: Bus, places: Places };
/** For tests: a reader made from file contents. */
export const readerOf = (part, files) => new READERS[part](files);
