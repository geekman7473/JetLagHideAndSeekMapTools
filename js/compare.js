// Works out Matching and Measuring questions: which places count, which one is closest
// to the seekers, and where the hider must be for each answer.
//
// A question holds { type, category, center, counts, outside } plus, where they apply,
// level and within (divisions), street, line, letters, altitude, and the least height or size that counts. `counts` lists only the
// places whose tick the players changed: { id: true | false }.
import { CATEGORIES, levelFor } from './categories.js';
import { Shapes, cut } from './shapes.js';
import { areaInfo, loadPlaces, STREET_REACH } from './features.js';
import { loadHeights, heightAt, heightAtVec } from './heights.js';
import { track } from './sources.js';
import { toVec, fromVec, distanceM, zoneGrid, EARTH_M } from './geo.js';
import { regionOf } from './region.js';
import { loadNear, saveNear } from './store.js';

export const isCompare = (q) => q.type === 'matching' || q.type === 'measuring';
export const kindOf = (q) => CATEGORIES[q.category]?.kind;
/** Questions about the station itself, not about where the hider stands. */
export const aboutStations = (q) => ['line', 'letters'].includes(kindOf(q));

let area = null, areaKey = '', stations = [], tracks = [], listNo = 0;
const held = new Map(); // key -> { data } | { busy, note, tell } | { error }

/** Tells this module the play area, the stations in play, and the tracks drawn, as lists of points.
 *  `source` names the map files in use, so that places are read again from newer ones. */
export function setGame(rings, list, drawnTracks = [], source = '') {
  const key = rings ? hash(JSON.stringify(rings) + source) : '';
  if (key !== areaKey) { areaKey = key; area = null; held.clear(); made.clear(); outlines.clear(); }
  area ??= rings ? areaInfo(rings) : null;
  stations = list;
  tracks = drawnTracks;
  listNo++;
}
function hash(text) {
  let a = 0x811c9dc5, b = 0x1b873593;
  for (let i = 0; i < text.length; i++) {
    a = Math.imul(a ^ text.charCodeAt(i), 0x01000193);
    b = Math.imul(b ^ text.charCodeAt(i), 0x85ebca6b);
  }
  return (a >>> 0).toString(36) + (b >>> 0).toString(36);
}

/* ---------- Loading ---------- */

const near4 = (p) => p.map((v) => +v.toFixed(4));

/** What must be loaded before a question can be worked out, and for showing it while open. */
function needs(q, open) {
  const cat = CATEGORIES[q.category];
  if (!cat) return [];
  const spot = q.center && near4(q.center);
  switch (cat.kind) {
    case 'letters': return [];
    case 'line': { const line = lineOf(q); return line?.routes.length ? [['track', ...line.routes]] : []; }
    case 'height': return [['height']];
    case 'division': return [open && spot && ['here', ...spot], q.within && ['outline', q.within.id]].filter(Boolean);
    case 'street': return [open && spot && ['streets', ...spot], q.street && ['street', q.street.id, ...q.street.at]].filter(Boolean);
    case 'borders': return [cat.nth && (open || !q.level) && ['levels'], (!cat.nth || q.level) && [q.category, !!q.outside, cat.nth ? q.level : 2]].filter(Boolean);
    case 'landmass': return [[q.category, false]];
    // The closest one that is large enough may be further away than the closest of all.
    default: return [[q.category, !!q.outside, ...(q.outside && leastOf(q) ? [leastOf(q)] : [])]];
  }
}
const get = (what) => held.get(JSON.stringify(what))?.data;
const main = (q) => { const [first] = needs(q, false).slice(-1); return first && get(first); };

/**
 * Starts loading whatever `q` still lacks. `changed` runs whenever there is news, also
 * of loads that another question started. Failed loads stay failed until `again` is given.
 */
export function prepare(q, open, changed, again = false) {
  if (!area) return;
  for (const what of needs(q, open)) {
    const key = JSON.stringify(what), old = held.get(key);
    if (old && !(old.error && again)) { old.tell?.set(q, changed); continue; }
    const mine = { busy: true, note: '', tell: new Map([[q, changed]]) }, here = areaKey;
    held.set(key, mine);
    const keep = !['here', 'streets'].includes(what[0]);
    const tell = () => { for (const each of [...mine.tell.values()]) each(); };
    const done = (result) => { if (held.get(key) === mine) { held.set(key, result); tell(); } };
    (async () => {
      const saved = keep ? await loadNear(here, key) : null;
      if (saved) return saved;
      const run = { signal: AbortSignal.timeout(180_000), note: (text) => { mine.note = text; tell(); } };
      const data = what[0] === 'height' ? await loadHeights(padded(2000), run.signal)
        : what[0] === 'track' ? await track([padded(5000)], what.slice(1), run) : await loadPlaces(what, area, run);
      if (keep) saveNear(here, key, data);
      return data;
    })().then((data) => done({ data }), (err) => { console.warn(err); done({ error: err.message }); });
  }
}

/** { busy, note, error } for the loads a question is waiting for. */
export function progress(q, open) {
  const parts = needs(q, open).map((w) => held.get(JSON.stringify(w)) ?? { busy: true });
  return { busy: parts.some((p) => p.busy), note: parts.find((p) => p.note && p.busy)?.note ?? '', error: parts.find((p) => p.error)?.error ?? '' };
}

/** The play area as one box, with a margin in metres. */
export function padded(m) {
  const { s, w, n, e } = area.all, dy = m / 111195, dx = dy / Math.cos(Math.min(80, Math.max(Math.abs(s), Math.abs(n))) * Math.PI / 180);
  return { s: s - dy, w: w - dx, n: n + dy, e: e + dx };
}

/* ---------- Choices ---------- */

/** The height or size a place must have to count, or 0. */
const leastOf = (q) => q[CATEGORIES[q.category]?.least?.field] || 0;
const measure = (q, p) => p[CATEGORIES[q.category].least?.of] ?? null;
/** Whether the question's limit leaves a place out. If unknown, only those in the play area are worth asking about. */
function tooSmall(q, p) {
  const least = leastOf(q), size = least && measure(q, p);
  return !!least && !p.sure && (size == null ? !p.inside : size < least);
}
const doubtOf = (q, p) => p.doubt || (leastOf(q) && !p.sure && measure(q, p) == null ? CATEGORIES[q.category].least.unknown : '');
const counts = (q, p) => !tooSmall(q, p) && (q.counts?.[p.id] ?? !doubtOf(q, p));
/** How many places the question's limit leaves out. */
export const leftOut = (q) => (leastOf(q) ? (main(q) ?? []).filter((p) => tooSmall(q, p)).length : 0);

/** Fills in what follows from the pin, such as the street, and from the `house` rules chosen earlier. */
export function settle(q, house = {}) {
  const cat = CATEGORIES[q.category], levels = house.levels ?? {}, limit = cat?.least?.field;
  if (limit && !q.id && q[limit] === undefined) q[limit] = house[limit] ?? null;
  if (cat?.kind === 'division' && q.center) {
    const list = get(['here', ...near4(q.center)]);
    if (!list) return;
    const present = list.map((a) => a.level), wanted = q.level ?? levels[cat.nth];
    q.within = list.find((a) => a.level === (present.includes(wanted) ? wanted : levelFor(cat.nth, present))) ?? null;
  }
  if (cat?.kind === 'borders' && cat.nth && !q.level) {
    const present = get(['levels'])?.map((l) => l.level);
    if (present) q.level = present.includes(levels[cat.nth]) ? levels[cat.nth] : levelFor(cat.nth, present);
  }
  if (cat?.kind === 'street' && q.center) {
    const list = get(['streets', ...near4(q.center)])?.filter((p) => counts(q, p));
    if (!list) return;
    const hit = list.length ? new Shapes(list).nearest(q.center) : null;
    if (hit?.item.id !== q.street?.id) q.street = hit && { id: hit.item.id, name: hit.item.name, at: hit.at.map((v) => +v.toFixed(3)) };
  }
  if (cat?.kind === 'line' && q.center) {
    const options = linesNear(q.center);
    if (q.line && !options.some((l) => sameLine(l, q.line))) q.line = null;
    if (!q.line && options.length === 1) q.line = options[0];
  }
}

/** Divisions to choose from: those at the pin, or for borders those in the play area. */
export const levelChoices = (q) => (kindOf(q) === 'division' ? (q.center && get(['here', ...near4(q.center)])) || [] : get(['levels']) ?? [])
  .filter((l) => l.level > 2);

const sameLine = (a, b) => a.label === b.label && (a.colour ?? '') === (b.colour ?? '');
/** Lines that call at the few stations closest to a point. */
export function linesNear(pos) {
  const out = [];
  for (const { s } of stationsBy(pos).filter(({ s }) => s.lines.length).slice(0, 4)) {
    for (const l of s.lines) if (!out.some((o) => sameLine(o, l))) out.push({ label: l.label, colour: l.colour ?? null });
  }
  return out;
}
/**
 * The line of a question: the stations it calls at, closest to the pin first, and its routes.
 * Many cities have a line 1, so only stations tied to the closest one count: by a shared
 * route, or by being so close that they must be opposite platforms of one stop.
 */
function lineOf(q) {
  if (!q.center || !q.line) return null;
  const all = stationsBy(q.center).map(({ s }) => s).filter((s) => s.lines.some((l) => sameLine(l, q.line)));
  if (!all.length) return null;
  const { stops, routes } = make(`line ${listNo} ${q.line.label} ${q.line.colour ?? ''} ${all[0].id}`, () => {
    const routes = new Set(), stops = new Set();
    const add = (s) => { stops.add(s); for (const l of s.lines) if (sameLine(l, q.line)) for (const r of l.routes ?? []) routes.add(r); };
    const tied = (s) => s.lines.some((l) => sameLine(l, q.line) && l.routes?.some((r) => routes.has(r))) ||
      [...stops].some((o) => Math.abs(o.pos[0] - s.pos[0]) < 0.006 && distanceM(o.pos, s.pos) < 600);
    add(all[0]);
    for (let rest = all.slice(1), before = -1; rest.length !== before;) {
      before = rest.length;
      rest = rest.filter((s) => { if (!tied(s)) return true; add(s); return false; });
    }
    return { stops, routes: [...routes].sort((a, b) => a - b) };
  });
  return { stops: all.filter((s) => stops.has(s)), has: (s) => stops.has(s), routes };
}
let sorted = { key: '', list: [] };
function stationsBy(pos) {
  const key = `${listNo} ${pos}`;
  if (sorted.key !== key) sorted = { key, list: stations.map((s) => ({ s, m: distanceM(pos, s.pos) })).sort((a, b) => a.m - b.m) };
  return sorted.list;
}
export const letterCount = (name) => [...name].length;

const alone = new WeakMap(); // place -> its own Shapes, for measuring to that one place
const only = (p) => { if (!alone.has(p)) alone.set(p, new Shapes([p])); return alone.get(p); };
const away = (p, pos) => (p.parts.length === 1 && p.parts[0].length === 1 ? distanceM(p.pos, pos) : only(p).nearest(pos).m);

/**
 * The places offered for ticking, closest first, or before there is a pin largest first: [{ id, name, detail, doubt, on, m, place }].
 * `m` is the distance from the seekers' pin. Those below the height or size limit are not offered.
 */
export function offered(q) {
  const kind = kindOf(q), pos = q.center;
  let list;
  if (kind === 'letters' || kind === 'line') {
    if (!pos || (kind === 'line' && !q.line)) return [];
    const line = kind === 'line' && lineOf(q);
    list = stationsBy(pos).filter(({ s }) => !line || line.has(s))
      .map(({ s, m }) => ({ id: s.id, name: s.name, detail: kind === 'letters' ? `${letterCount(s.name)} characters` : '', doubt: '', m, pos: s.pos }));
    return list.map((p) => ({ ...p, on: counts(q, p), place: p }));
  }
  if (kind === 'division' || kind === 'height') return [];
  list = kind === 'street' ? pos && get(['streets', ...near4(pos)]) : main(q);
  const size = (p) => measure(q, p.place) ?? -1e4;
  return (list ?? []).filter((p) => !tooSmall(q, p)).map((p) => ({ id: p.id, name: p.name, doubt: doubtOf(q, p), on: counts(q, p), m: pos ? away(p, pos) : null, place: p,
    detail: [p.detail, doubtOf(q, p), !p.inside && 'outside the play area'].filter((x, i, all) => x && all.indexOf(x) === i).join(', ') }))
    .sort((a, b) => (pos ? a.m - b.m : (size(b) - size(a)) || a.name.localeCompare(b.name)));
}

/* ---------- The answer to "where?" ---------- */

const made = new Map(); // shapes built lately, by what went into them
function make(key, build) {
  const hit = made.get(key) ?? build();
  made.delete(key);
  made.set(key, hit); // most recently used last
  if (made.size > 160) made.delete(made.keys().next().value); // enough for every question at once
  return hit;
}
const ticks = (q) => JSON.stringify([leastOf(q), ...Object.entries(q.counts ?? {}).sort()]);

/** `reach`, remembering the answers for the grid that the outline is drawn on. */
function remembering(shapes) {
  return {
    grid: (name) => { if (shapes.gridName !== name || shapes.grid2.size > 300_000) { shapes.gridName = name; shapes.grid2 = new Map(); } },
    at: (v, k) => {
      if (k == null) return shapes.reachKnown(v);
      let d = shapes.grid2.get(k);
      if (d == null) shapes.grid2.set(k, d = shapes.reach(v));
      return d;
    },
  };
}

/** Distances from sea level, remembered for the drawing grid and for each station's zone. */
function groundOf(heights) {
  const above = (v) => Math.abs(heightAtVec(heights, v)), grids = new Map(), zones = new WeakMap();
  let now = null;
  return {
    grid: (name, size) => {
      if (!grids.has(name)) { if (grids.size > 1) grids.delete(grids.keys().next().value); grids.set(name, new Float32Array(size).fill(NaN)); }
      now = grids.get(name);
    },
    at: (v, k) => { if (k == null) return above(v); if (now[k] !== now[k]) now[k] = above(v); return now[k]; },
    range: (v, rad) => {
      let hit = zones.get(v);
      if (hit?.rad !== rad) {
        const all = zoneGrid(v, rad).map(above);
        zones.set(v, hit = { rad, ends: [Math.min(...all), Math.max(...all)] });
      }
      return hit.ends;
    },
  };
}

/**
 * Works a question out as far as it can be:
 *   near   closest place that counts: { name, m, at, place }
 *   none   nothing counts, so the rulebook makes the answer null
 *   field  how far a point is inside the "yes" or "closer" part (see region.js)
 *   test   for questions about stations: whether a station fits "yes"
 *   key    changes whenever the "yes" part does
 */
export function solve(q) {
  const kind = kindOf(q), pos = q.center;
  if (!kind || !pos || !area) return {};
  if (kind === 'line') {
    if (!q.line) return {};
    const [first] = stationsBy(pos), line = lineOf(q);
    return { near: first && { name: first.s.name, m: first.m, at: first.s.pos }, test: (s) => !!line?.has(s) && counts(q, s) };
  }
  if (kind === 'letters') {
    const hit = stationsBy(pos).find(({ s }) => counts(q, s));
    if (!hit) return { none: true };
    const size = q.letters ?? letterCount(hit.s.name);
    return { near: { name: hit.s.name, m: hit.m, at: hit.s.pos }, size, test: (s) => letterCount(s.name) === size };
  }
  if (kind === 'borders' && q.level === null) return { none: true }; // no such divisions here
  const data = main(q);
  if (!data) return {};
  const base = `${JSON.stringify(needs(q, false).at(-1))}${ticks(q)}`;
  if (kind === 'height') {
    const height = q.altitude ?? heightAt(data, pos), size = Math.abs(height);
    const ground = make('ground', () => groundOf(data)), scale = (m) => m / EARTH_M;
    return { height, key: `height ${size}`, field: { rough: true, grid: ground.grid, at: (v, k) => scale(size - ground.at(v, k)),
      range: (v, rad) => { const [least, most] = ground.range(v, rad); return [scale(size - most - 3), scale(size - least + 3)]; } } }; // the height map is a few metres off
  }
  if (kind === 'division') {
    const line = make(base, () => new Shapes(data)), inside = (p) => line.contains(0, p);
    return { near: { name: q.within.name, m: 0, at: pos }, key: base, field: border(line, inside) };
  }
  if (kind === 'street') {
    const mine = make(`${base} mine`, () => new Shapes([data[0]]));
    const others = make(`${base} others`, () => new Shapes(data.slice(1).filter((p) => counts(q, p))));
    const hit = mine.nearest(pos);
    return { near: { name: data[0].name, m: hit.m, at: hit.at, place: data[0] }, key: base,
      field: { at: (v) => { const d = mine.reach(v); return Math.min((others.reach(v) - d) / 2, STREET_REACH - d); } } };
  }
  const used = make(`${base} list`, () => data.filter((p) => counts(q, p)));
  if (kind === 'landmass') {
    const islands = make(base, () => new Shapes(used)), on = used.findIndex((_, i) => islands.contains(i, pos));
    if (on < 0) return { near: { name: 'the mainland', m: 0, at: pos }, key: `${base} mainland`, field: border(islands, (p) => !islands.insideAny(p)) };
    const own = make(`${base} ${on}`, () => new Shapes([used[on]]));
    return { near: { name: used[on].name, m: 0, at: pos, place: used[on] }, key: `${base} ${on}`, field: border(own, (p) => own.contains(0, p)) };
  }
  if (!used.length) return { none: true };
  const all = make(base, () => new Shapes(used)), hit = all.nearest(pos), near = { name: hit.item.name, m: hit.m, at: hit.at, place: hit.item };
  if (q.type === 'measuring') {
    const { grid, at } = remembering(all), mine = Math.max(0, all.reach(toVec(pos)));
    near.m = mine * EARTH_M;
    return { near, key: `${base} within ${mine}`, field: { grid, at: (v, k) => mine - at(v, k) } };
  }
  const own = make(`${base} ${hit.index}`, () => new Shapes([hit.item]));
  const others = make(`${base} but ${hit.index}`, () => new Shapes(used.filter((p) => p !== hit.item)));
  return { near, key: `${base} ${hit.index}`, field: { at: (v) => (others.reach(v) - own.reach(v)) / 2 } };
}

/** Distance to an outline, counted as positive where `inside` says so. */
const border = (shapes, inside) => ({
  at: (v) => { const d = shapes.count ? shapes.toEdge(v) : Math.PI; return inside(fromVec(v)) ? d : -d; },
});

const outlines = new Map();
const FINE = { depth: 11, most: 30_000 };
function drawn(name, draw) {
  const hit = outlines.get(name) ?? draw();
  outlines.delete(name);
  outlines.set(name, hit);
  if (outlines.size > 40) outlines.delete(outlines.keys().next().value);
  return hit;
}

/**
 * Rings around the "yes" or "closer" part of the map, or null if there is none to draw.
 * `margin` is how far past the play area to go, in metres. `quick` is for dragging.
 */
export function outlineOf(q, margin, quick = false) {
  const { field, key } = solve(q);
  if (!field) return null;
  const box = padded(margin);
  if (quick) return regionOf(field, box, { depth: field.rough ? 7 : 9, most: 4000 });
  return drawn(`${key} ${margin}`, () => regionOf(field, box, FINE));
}

const TIE = 25; // metres. A line this close to the one asked about shares its track or street there.
const BESIDE = 40; // metres. A station this close to a track is on it.

/**
 * Rings around the land that goes with a "yes" to a question about the hider's station:
 * where the closest line is the one asked about, or the closest station has as long a name.
 * On track that lines share, the closest stop decides, so land around a station that the
 * line passes without stopping is not its own. Like other places, tracks outside the play
 * area do not exist. Null while the line's track is loading. If tracks cannot be had, the
 * closest stop decides everywhere.
 */
export function landOf(q, margin) {
  const { test } = solve(q), pieces = kindOf(q) === 'line' ? main(q) : null;
  if (!test || (!pieces && progress(q, false).busy)) return null;
  const fits = stations.map((s) => +test(s)).join(''), whole = !!pieces?.length && tracks.length > 0;
  return drawn(`land ${listNo} ${hash(fits)} ${whole ? lineOf(q).routes : ''} ${margin}`, () => {
    const shapes = (list) => new Shapes(list.map((pts) => ({ parts: [pts] }))), dots = (list) => list.map((s) => [s.pos]);
    const near = (to, m) => (p) => to.within(toVec(p), m / EARTH_M), here = (list) => cut(list, area.near)[0];
    const yes = stations.filter(test), no = stations.filter((s) => !test(s)), mine = dots(yes), others = dots(no);
    if (whole) {
      const own = here(pieces), track = shapes(own), stops = shapes(mine), passes = shapes(others.filter(([p]) => near(track, BESIDE)(p)));
      const [ours, theirs] = passes.count ? cut(own, (p) => stops.reach(toVec(p)) <= passes.reach(toVec(p))) : [own, []];
      mine.push(...ours);
      others.push(...theirs, ...cut(make(`tracks ${listNo}`, () => here(tracks)), near(track, TIE))[1]);
    }
    const a = shapes(mine), b = shapes(others);
    return regionOf({ at: (v) => (b.reach(v) - a.reach(v)) / 2 }, padded(margin), { depth: 11, most: 120_000 });
  });
}

/**
 * The map's halves for a question about the hider's station: [the part "yes" leaves, the
 * part "no" rules out], as rings. "Yes" leaves the hiding zones of the stations that fit.
 * "No" rules those zones out, except where the zone of another station overlaps them, since
 * the hider may belong to that one. `left` are the stations still possible beforehand.
 */
export function zonesOf(q, left, zoneM, margin) {
  const { test } = solve(q);
  if (!test) return null;
  const possible = new Set(left), fits = stations.map((s) => (test(s) ? 1 : 0) + (possible.has(s) ? 2 : 0));
  return drawn(`zones ${listNo} ${hash(fits.join(''))} ${zoneM} ${margin}`, () => {
    const around = (kinds) => new Shapes(stations.filter((_, i) => kinds.includes(fits[i])).map((s) => ({ parts: [[s.pos]] })));
    const box = padded(margin), r = zoneM / EARTH_M, yes = around([3]), all = around([1, 3]), others = around([2]);
    return [regionOf({ at: (v) => r - yes.reach(v) }, box, FINE), regionOf({ at: (v) => Math.min(r - all.reach(v), others.reach(v) - r) }, box, FINE)];
  });
}
