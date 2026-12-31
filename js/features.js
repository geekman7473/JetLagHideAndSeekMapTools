// Turns map data into the places that Matching and Measuring questions ask about.
import * as S from './sources.js';
import { coverBoxes, joinBoxes, boundsOf } from './area.js';
import { CATEGORIES } from './categories.js';
import { Shapes, cut } from './shapes.js';
import { loadSeas } from './seas.js';
import { readable, prepareFor, romanise, isLatin, isJapanese } from './names.js';
import { toVec, distanceM, EARTH_M } from './geo.js';

const EDGE_M = 300; // a border or shore this close to the play area counts as in it
const KM_PER_DEG = 111.195;

/* ---------- Boxes and lines ---------- */

/** Drops points closer than `m` to the last one kept. Ends stay, so that lines still meet. */
export function thin(pts, m) {
  const near = m / (KM_PER_DEG * 1000), out = [pts[0]];
  const squash = Math.cos((pts[0][0] * Math.PI) / 180);
  for (let i = 1; i < pts.length - 1; i++) {
    const [lat, lng] = out.at(-1);
    if (Math.abs(pts[i][0] - lat) + Math.abs(pts[i][1] - lng) * squash >= near) out.push(pts[i]);
  }
  if (pts.length > 1) out.push(pts.at(-1));
  return out;
}

const grow = (boxes, km, max) => joinBoxes(boxes.map((b) => {
  const dy = km / KM_PER_DEG, dx = dy / Math.cos(Math.min(80, Math.max(Math.abs(b.s), Math.abs(b.n))) * Math.PI / 180);
  return { s: Math.max(-89, b.s - dy), w: Math.max(-180, b.w - dx), n: Math.min(89, b.n + dy), e: Math.min(180, b.e + dx) };
}), max);
export const spanKm = (boxes) => Math.max(...boxes.map((b) => distanceM([b.s, b.w], [b.n, b.e]))) / 1000;

/* ---------- Names ---------- */

/** English or romanised names for a list of tag sets. */
async function namesOf(list) {
  const names = list.map((t) => readable(t)), japanese = list.some((t) => isJapanese(t.name ?? ''));
  if (!japanese) await prepareFor(names);
  return names.map((n) => (isLatin(n) ? n : romanise(n, japanese)));
}

/* ---------- What the play area looks like to the loaders ---------- */

/** `rings` is the play area. */
export function areaInfo(rings) {
  const boxes = coverBoxes(rings), all = boundsOf(rings.flatMap((r) => r.pts));
  // Sorted by latitude, because a national border has too many corners to walk each time.
  const edge = new Shapes([{ closed: true, parts: rings.map((r) => [...r.pts, r.pts[0]]) }]), inside = (p) => edge.contains(0, p);
  const samples = [];
  for (let y = 0; y <= 10; y++) for (let x = 0; x <= 10; x++) {
    const p = [all.s + ((all.n - all.s) * y) / 10, all.w + ((all.e - all.w) * x) / 10];
    if (inside(p)) samples.push(p);
  }
  for (const r of rings) for (let i = 0; i < r.pts.length; i += Math.ceil(r.pts.length / 60)) samples.push(r.pts[i]);
  const km = spanKm(boxes);
  /** Whether a spot is in the play area, give or take 300 m. */
  const near = (p) => inside(p) || edge.toEdge(toVec(p)) * EARTH_M <= EDGE_M;
  return {
    rings, boxes, inside, all, samples, km, near,
    /** Whether a line or outline reaches the play area, give or take 300 m. */
    touches: ({ parts, lines = [], closed }) => {
      if ([...parts, ...lines].some((part) => part.some(near))) return true;
      const mine = new Shapes([{ parts, lines, closed }]);
      return samples.some((p) => (closed && mine.contains(0, p)) || mine.toEdge(toVec(p)) * EARTH_M < 1);
    },
  };
}

/* ---------- Loading ---------- */

const far = (run) => ({ ...run, beyond: true }), here = (run) => run;
/** Loads with `get(boxes, far)`, looking further out until nothing nearer that `fits` can have been missed.
 *  `far` marks a request that must be complete outside the play area too. */
async function widen(cat, area, outside, get, fits = () => true) {
  if (!outside) return get(grow(area.boxes, EDGE_M / 1000), here);
  for (let km = cat.margin; ;) {
    const places = await get(grow(area.boxes, km), far);
    if (km >= cat.most) return places;
    const shapes = new Shapes(places.filter((p) => !p.doubt && fits(p)));
    const furthest = Math.max(...area.samples.map((p) => shapes.reach(toVec(p)))) * EARTH_M / 1000 * 1.1;
    if (furthest <= km) return places;
    km = Math.min(cat.most, Math.max(km * 3, Math.min(furthest, km * 8)));
  }
}

/** Airports, parks, museums and so on: one point each, where the map would put its label. `least` is a height in metres. */
async function loadPoints(id, cat, area, outside, least, run) {
  return widen(cat, area, outside, async (boxes, scope) => {
    const [found, halls] = await Promise.all([S.spots(id, boxes, scope(run)), cat.terminals ? S.halls(boxes, scope(run)) : []]);
    const named = found.filter(({ tags }) => tags.name || tags['name:en']);
    const names = await namesOf(named.map((x) => x.tags));
    const places = named.map(({ id, pos, tags }, i) => {
      const t = { ...tags, name: names[i] };
      return { id, name: t.name, detail: cat.detail?.(t) ?? '', doubt: cat.doubt?.(t) ?? '', code: t.iata, high: cat.high?.(t) ?? null, pos, parts: [[pos]], inside: area.inside(pos) };
    });
    const one = merge(places);
    if (cat.terminals) {
      for (const p of one) if (!p.doubt && !halls.some((s) => distanceM(s, p.pos) < 5000)) p.doubt = 'no passenger terminal on the map';
    }
    return outside ? one : one.filter((p) => p.inside);
  }, least ? (p) => p.high >= least : undefined);
}

/** One entry per place, though the map may hold it twice, say as a building and its grounds. */
export function merge(places) {
  const kept = new Map(), rank = (p) => (p.id[0] === 'r' ? 0 : p.id[0] === 'w' ? 1 : 2);
  for (const p of [...places].sort((a, b) => rank(a) - rank(b) || (a.id < b.id ? -1 : 1))) {
    const key = p.code || p.name.toLowerCase(), same = kept.get(key) ?? [];
    if (same.some((o) => distanceM(o.pos, p.pos) < (p.code ? 10_000 : 400))) continue;
    kept.set(key, [...same, p]);
  }
  return [...kept.values()].flat();
}

/** Joins [{ name, detail, doubt, parts, lines, closed, sea, key }] into one place per key. */
function gather(pieces, area, outside, tolerance) {
  const all = new Map();
  for (const p of pieces) {
    const parts = p.parts.filter((x) => x.length > 1).map((x) => thin(x, tolerance));
    const old = all.get(p.key);
    if (old) old.parts.push(...parts);
    else all.set(p.key, { ...p, id: p.key, parts, ...(p.lines && { lines: p.lines.filter((x) => x.length > 1).map((x) => thin(x, tolerance)) }) });
  }
  const places = [...all.values()].filter((p) => p.parts.length);
  for (const p of places) { delete p.key; p.inside = area.touches(p); }
  return outside ? places : places.filter((p) => p.inside);
}
const fineness = (area) => Math.max(2, area.km / 20); // metres

async function readableAreas(list) {
  const names = await namesOf(list.map((a) => ({ name: a.name })));
  return list.map((a, i) => ({ ...a, name: names[i] }));
}

/** Division levels in the play area: [{ level, names, count }]. */
async function loadLevels(area, run) {
  const byLevel = new Map();
  for (const a of await readableAreas(await S.divisions(area.boxes, run))) {
    if (!byLevel.has(a.level)) byLevel.set(a.level, []);
    byLevel.get(a.level).push(a.name);
  }
  return [...byLevel].sort((a, b) => a[0] - b[0]).map(([level, names]) => ({ level, names: names.slice(0, 3), count: names.length }));
}

/** The divisions a point lies in, largest first. */
const loadHere = async (pos, run) => (await readableAreas(await S.divisionsAt(pos, run))).filter((a) => a.level > 2).sort((a, b) => a.level - b.level);

const loadOutline = async (id, area, run) =>
  [{ id, name: '', parts: (await S.outline(id, run)).map((p) => thin(p, fineness(area))), closed: true, inside: true }];

/** Borders between divisions of one level, one entry per pair of neighbours. */
async function loadBorders(cat, level, area, outside, run) {
  if (level > 6 && area.km > 450 && !S.prepared()) throw new Error('this area is too large for borders that small');
  return widen(cat, area, outside, async (boxes, scope) => {
    const [names, { ways, sides }] = await Promise.all([S.divisions(boxes, scope(run), level), S.borders(level, boxes, scope(run))]);
    const nameOf = new Map((await readableAreas(names)).map((a) => [a.id, a.name]));
    const pieces = ways.filter(({ id, sea }) => !sea && (level > 2 || sides.get(id)?.length > 1)).map(({ id, parts }) => {
      const both = [...new Set(sides.get(id))].sort(), named = both.map((r) => nameOf.get(r) ?? '?').sort();
      return { parts, closed: false, key: both.join('+'), name: named.length > 1 ? named.join(' / ') : `${named[0]}, outer edge`, detail: '', doubt: '' };
    });
    return gather(pieces, area, outside, fineness(area));
  });
}

/** Gives things a readable name each. */
async function withNames(list) {
  const names = await namesOf(list.map((x) => ({ name: '', ...x.tags })));
  return list.map((x, i) => ({ ...x, name: names[i] }));
}

const loadHighspeed = (cat, area, outside, run) => widen(cat, area, outside, async (boxes, scope) => {
  const ways = await withNames(await S.highspeed(boxes, scope(run)));
  return gather(ways.map((x) => ({ parts: x.parts, closed: false, key: x.name || 'High-speed line', name: x.name || 'High-speed line', detail: '', doubt: '' })),
    area, outside, fineness(area));
});

const LAKES = ['Lake Michigan', 'Lake Superior', 'Lake Huron', 'Lake Erie', 'Lake Ontario'];

/** Ocean coast, split where it is not connected, plus the shores of the Great Lakes. */
const loadCoast = (cat, area, outside, run) => widen(cat, area, outside, async (boxes, scope) => {
  const lakes = boxes.some((b) => b.n > 41 && b.s < 50 && b.e > -93 && b.w < -75);
  const [ways, shores] = await Promise.all([S.coast(boxes, scope(run)).then(withNames), !lakes ? [] : S.shores(LAKES, boxes, scope(run))]);
  const group = connect(ways.map((p) => [p.parts[0][0], p.parts[0].at(-1)]));
  const names = new Map();
  ways.forEach((p, i) => { if (p.name && !names.has(group[i])) names.set(group[i], p.name); });
  return gather([
    ...ways.map((p, i) => ({ parts: p.parts, closed: false, key: `coast ${ways[group[i]].parts[0][0].join()}`, name: names.get(group[i]) ?? 'Sea coast', detail: '', doubt: '' })),
    ...shores.map(({ name, parts }) => ({ parts, closed: false, key: name, name, detail: 'shore', doubt: '' })),
  ], area, outside, fineness(area));
});

/** Numbers each line by the group of touching lines it belongs to. `ends` are [first, last]. */
export function connect(ends) {
  const root = ends.map((_, i) => i), top = (i) => { while (root[i] !== i) i = root[i] = root[root[i]]; return i; };
  const at = new Map();
  ends.forEach((pair, i) => pair.forEach((p) => {
    const key = p.join();
    if (at.has(key)) root[top(i)] = top(at.get(key)); else at.set(key, i);
  }));
  return root.map((_, i) => top(i));
}

const LAKE = 2e5, BAY = 2e6, BAY_MOST = 2e10; // square metres. Bays between the last two stand for the sea along their shores.
const poor = /wastewater|basin|fountain|pool|moat|covered/;

/** Named lakes, bays, rivers and canals, and the sea where it has no other name. */
const loadWater = (cat, area, outside, least, run) => widen(cat, area, outside, async (boxes, scope) => {
  // In a whole country, ponds under 5 hectares would be most of the download.
  const pond = area.km > 150 ? 50_000 : 0;
  const [found, sea] = await Promise.all([
    S.water(boxes, pond, BAY_MOST, scope(run)).then(withNames),
    S.coast(grow(boxes, 10), scope(run)), // far enough to tell land from sea throughout
  ]);
  const ways = found.filter((x) => !(x.tags.tunnel && x.tags.waterway)).map((x) => ({ ...x,
    kind: (x.tags.water ?? x.tags.waterway ?? (x.tags.natural === 'water' ? '' : x.tags.natural)).replace(/_/g, ' ') }));
  const flows = (x) => /^(river|canal|stream)$/.test(x.kind), bay = (x) => /bay|strait/.test(x.tags.natural) && x.size >= BAY;
  const outlines = ways.filter((x) => x.closed), still = outlines.filter((x) => !flows(x)), same = new Map();
  // Lakes and bays are one place each, even if they share a name. A river is one place per name.
  for (const { name } of still) same.set(name, (same.get(name) ?? 0) + 1);
  for (const x of ways) x.key = flows(x) ? `${x.name} (river)` : same.get(x.name) > 1 ? `${x.name} ${x.id}` : x.name;
  const coast = sea.flatMap((x) => x.parts).map((x) => thin(x, fineness(area)));
  return gather([...still.filter((x) => !bay(x)).map(place), ...rivers(ways.filter(flows), new Shapes(outlines)),
    ...await salt(still.filter(bay), new Shapes(outlines.filter((x) => x.size >= LAKE)), coast)], area, outside, fineness(area));
}, least ? (p) => p.sure || p.size >= least : undefined);

const place = ({ key, name, kind, size, parts }) => ({ key, name, detail: kind, doubt: poor.test(kind) ? kind : '', closed: true, parts, size });

/** Rivers and canals: one place per name, from outlines where there are any and lines elsewhere. */
function rivers(list, outlines) {
  const byName = new Map();
  for (const x of list) {
    if (!byName.has(x.name)) byName.set(x.name, { key: x.key, name: x.name, detail: '', doubt: '', closed: false, parts: [], lines: [], size: null, sure: false });
    const r = byName.get(x.name);
    if (x.kind === 'river' || !r.detail) r.detail = x.kind;
    if (x.kind === 'river') r.sure = true; // a river is large, however narrow it is here
    if (x.closed) { r.closed = true; r.parts.push(...x.parts); r.size += x.size; }
    // Lines within an outline would only repeat it, also under another name, such as that of a lock.
    else r.lines.push(...cut(x.parts, (p) => outlines.insideAny(p))[1]);
  }
  // A canal is often part of a river too, and drawn for both.
  const all = [...byName.values()], sure = new Shapes(all.filter((r) => r.sure).map((r) => ({ parts: r.lines })));
  for (const r of all) if (!r.sure) r.lines = cut(r.lines, beside(sure, 20))[1];
  return all.map((r) => (r.closed ? r : { ...r, parts: r.lines, lines: undefined })).filter((r) => r.parts.length);
}

const beside = (shapes, m) => (p) => shapes.within(toVec(p), m / EARTH_M) || shapes.insideAny(p);
const middle = (line) => line[line.length >> 1];

/** The coast shared out: large bays with the coast beside them, then each sea with what is left. `named` is all other water. */
async function salt(bays, named, coast) {
  const shapes = new Shapes(bays), docks = bays.map(() => []), shore = new Map();
  const add = (id, line) => { if (!shore.has(id)) shore.set(id, { id, parts: [] }); shore.get(id).parts.push(line); };
  // Outlines of bays skip piers and docks. The coast there still belongs to them, within reason for the bay's size.
  const reach = bays.map((x) => Math.min(2000, Math.sqrt(x.size))), near = beside(shapes, 2000);
  const [close, far] = cut(coast, (p) => { if (!near(p)) return false; const hit = shapes.nearest(p); return hit.m <= reach[hit.index]; });
  for (const line of close) add(shapes.nearest(middle(line)).item.key, line);
  for (const line of cut(close, beside(shapes, 60))[1]) docks[shapes.nearest(middle(line)).index].push(line);
  const [known, rest] = cut(far, beside(named, 150));
  for (const line of known) add(named.nearest(middle(line)).item.key, line);
  const out = bays.map((x, i) => ({ ...place(x), lines: docks[i] }));
  for (const [name, lines] of rest.length ? bySea(rest, await loadSeas()) : []) {
    const own = out.find((x) => x.lines && x.name.toLowerCase() === name.toLowerCase()), key = own?.key ?? `sea ${name}`;
    for (const line of lines) add(key, line);
    if (own) own.lines.push(...lines); else out.push({ key, name, detail: 'coast', doubt: '', closed: false, sea: true, parts: lines, size: Infinity });
  }
  // Each has the whole coast, to tell sea from land and whose sea it is.
  const whole = [...shore.values()];
  return out.map((x) => ({ ...x, shore: whole }));
}

/** Cuts coast lines where they pass from one sea to the next: Map of name to lines. Looks about every kilometre. */
export function bySea(lines, shapes) {
  const out = new Map();
  for (const line of lines) {
    let from = 0, name = null, gone = 0;
    const end = (to) => { if (!out.has(name)) out.set(name, []); out.get(name).push(line.slice(from, to + 1)); from = to; };
    line.forEach((p, i) => {
      if (i && (gone += distanceM(line[i - 1], p)) < 1000) return;
      gone = 0;
      const now = shapes.nearest(p).item.name;
      if (i && now !== name) end(i);
      name = now;
    });
    if (from < line.length - 1) end(line.length - 1);
  }
  return out;
}

/** Named islands, large first. Everything else is the mainland. */
const loadIslands = async (cat, area, run) => {
  const list = await withNames(await S.islands(grow(area.boxes, EDGE_M / 1000), run));
  return gather(list.map((x) => ({ closed: x.closed, parts: x.parts, key: x.id, name: x.name, detail: 'island', doubt: '' })), area, false, fineness(area));
};

/* ---------- Streets ---------- */

const REACH_KM = 0.5; // how far from a street its own band can extend

/** Named streets near a point, one entry per name. */
async function loadStreetsNear(pos, area, run) {
  for (const km of [0.25, 1, 4]) {
    const ways = await withNames(await S.streets(grow([{ s: pos[0], n: pos[0], w: pos[1], e: pos[1] }], km), run));
    if (ways.length) return gather(ways.map((x) => ({ parts: x.parts, closed: false, key: x.tags.name, name: x.name, detail: '', doubt: '' })), area, true, 1);
  }
  return [];
}

/** One street from end to end (`mine`), and the other streets along it. */
async function loadStreet(name, pos, area, run) {
  const parts = await S.street(name, grow(area.boxes, 1), run);
  if (!parts.length) throw new Error(`${name} was not found`);
  // Another town may have a street of the same name: keep what connects, over gaps up to 300 m.
  const mine = [], rest = [...parts], from = new Shapes(parts.map((p) => ({ parts: [p] }))).nearest(pos).index;
  mine.push(...rest.splice(from, 1));
  for (let grew = true; grew && rest.length;) {
    const have = new Shapes([{ parts: mine }]), joins = rest.filter((p) => p.some((q) => have.toEdge(toVec(q)) * EARTH_M < 300));
    grew = joins.length > 0;
    for (const p of joins) { mine.push(p); rest.splice(rest.indexOf(p), 1); }
  }
  const tiles = new Map(), step = 0.01;
  const pointsOf = mine.flatMap((p) => p.flatMap((a, i) => (i ? between(p[i - 1], a, step / 2) : [a])));
  for (const [lat, lng] of pointsOf) {
    const y = Math.floor(lat / step), x = Math.floor(lng / step);
    tiles.set(`${y},${x}`, { s: y * step, n: (y + 1) * step, w: x * step, e: (x + 1) * step });
  }
  const ways = await withNames(await S.streets(grow([...tiles.values()], REACH_KM, 20), run));
  const others = ways.filter((x) => x.tags.name !== name).map((x) => ({ parts: x.parts, closed: false, key: x.tags.name, name: x.name, detail: '', doubt: '' }));
  return [{ id: name, name, parts: mine, closed: false, inside: true, mine: true }, ...gather(others, area, true, 1)];
}
const between = (a, b, step) => {
  const n = Math.ceil(Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1])) / step);
  return Array.from({ length: n }, (_, i) => [0, 1].map((k) => a[k] + ((b[k] - a[k]) * (i + 1)) / n));
};
export const STREET_REACH = (REACH_KM * 1000 * 0.9) / EARTH_M;

/* ---------- One entry point ---------- */

/** `what` is [kind, ...details], as made by `needs` in compare.js. */
export async function loadPlaces([kind, ...rest], area, run) {
  if (kind === 'here') return loadHere(rest, run);
  if (kind === 'levels') return loadLevels(area, run);
  if (kind === 'outline') return loadOutline(rest[0], area, run);
  if (kind === 'streets') return loadStreetsNear(rest, area, run);
  if (kind === 'street') return loadStreet(rest[0], rest.slice(1), area, run);
  const [outside, level] = rest, cat = CATEGORIES[kind];
  if (cat.limit && area.km > cat.limit && !S.prepared()) throw new Error(`this area is too large for ${cat.label.toLowerCase()} questions`);
  if (cat.kind === 'points') return loadPoints(kind, cat, area, outside, rest[1], run);
  if (cat.kind === 'borders') return loadBorders(cat, level, area, outside, run);
  if (cat.kind === 'water') return loadWater(cat, area, outside, rest[1], run);
  return { highspeed: loadHighspeed, coast: loadCoast, landmass: (c, a, _, r) => loadIslands(c, a, r) }[cat.kind](cat, area, outside, run);
}
