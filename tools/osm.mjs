// OpenStreetMap things as lines of text, which is how tools/planet.mjs hands them on, and puts outlines together.
import { areaKm2 } from '../js/area.js';
import { joinRings } from '../js/coords.js';

const UNIT = 1e7; // positions are whole numbers of 0.0000001 degrees, as in OpenStreetMap

/** A point as { type, id, tags, pos }. */
export const nodeLine = (id, tags, lat, lng) => JSON.stringify(['n', id, tags, lat, lng]);
/** A group. `members` are [type, id, role]; `share` is for buses, see rapidShare in pack.mjs. */
export const relationLine = (id, tags, members, share) => JSON.stringify(['r', id, tags, members.map(([type, ref, role]) => [type + ref, role]), share]);
/** A line. `first` and `last` are the numbers of its end nodes, `path` comes from drawPath. `tags` is JSON already. */
export const wayLine = (id, tags, first, last, path) => `["w",${id},${tags},${first},${last}]\t${path}`;

let page = Buffer.alloc(0);
/** Positions one after the other as text: each is the step from the one before, five bits to a letter. */
export function drawPath(lats, lngs, count) {
  // Written to one page, as a text that grows letter by letter takes some thirty times its length in memory.
  if (page.length < count * 16) page = Buffer.alloc(count * 32);
  let p = 0, y = 0, x = 0;
  const step = (n) => {
    let v = n < 0 ? -2 * n - 1 : 2 * n;
    for (; v >= 32; v = Math.floor(v / 32)) page[p++] = (v % 32) + 95;
    page[p++] = v + 63;
  };
  for (let i = 0; i < count; i++) { step(lats[i] - y); step(lngs[i] - x); y = lats[i]; x = lngs[i]; }
  return page.latin1Slice(0, p);
}
function readPath(text) {
  const out = [];
  let at = 0, y = 0, x = 0;
  const step = () => {
    let v = 0, unit = 1, c;
    do { c = text.charCodeAt(at++) - 63; v += (c % 32) * unit; unit *= 32; } while (c >= 32);
    return v % 2 ? -(v + 1) / 2 : v / 2;
  };
  while (at < text.length) out.push([(y += step()) / UNIT, (x += step()) / UNIT]);
  return out;
}

/** One of those lines as { type, id, tags } plus `pos`, or `first`, `last` and `path`, or `members` and `share`. */
export function readLine(line) {
  const tab = line.indexOf('\t'), [type, id, tags, a, b] = JSON.parse(tab < 0 ? line : line.slice(0, tab));
  if (type === 'n') return { type, id, tags, pos: [a / UNIT, b / UNIT] };
  if (type === 'w') return { type, id, tags, first: a, last: b, path: line.slice(tab + 1) };
  return { type, id, tags, members: a.map(([key, role]) => ({ key, role })), share: b ?? null };
}

/** The points of a way, and the numbers of its first and last node. */
const lineOf = (way) => ({ pts: readPath(way.path), first: way.first, last: way.last });

/** Middle of some rings by area, holes taken off. */
function middle(rings) {
  const [lat0, lng0] = rings[0].pts[0], k = Math.cos((lat0 * Math.PI) / 180);
  let sum = 0, x = 0, y = 0;
  for (const { pts, hole } of rings) {
    let s = 0, sx = 0, sy = 0;
    for (let i = 1; i < pts.length; i++) {
      const ax = (pts[i - 1][1] - lng0) * k, ay = pts[i - 1][0] - lat0, bx = (pts[i][1] - lng0) * k, by = pts[i][0] - lat0, c = ax * by - bx * ay;
      s += c; sx += (ax + bx) * c; sy += (ay + by) * c;
    }
    const sign = Math.sign(s) * (hole ? -1 : 1); // rings run either way round
    sum += s * sign; x += sx * sign; y += sy * sign;
  }
  return Math.abs(sum) < 1e-14 ? null : [lat0 + y / (3 * sum), lng0 + x / (3 * sum) / k];
}
const average = (pts) => [0, 1].map((i) => pts.reduce((n, p) => n + p[i], 0) / pts.length);

export class Extract {
  all = new Map(); // 'n12', 'w34' or 'r56' -> element

  add(line) {
    if (!line) return;
    const e = readLine(line), key = e.type + e.id;
    if (this.all.get(key)?.share == null) this.all.set(key, e); // what is both a bus route and something else comes twice
  }
  get(key) { return this.all.get(key); }
  line(key) { const way = this.all.get(key); return way?.path ? lineOf(way) : null; }

  /** Lines of a relation's ways, for the roles that `wanted` accepts. */
  linesIn(relation, wanted = () => true) {
    return relation.members.filter((m) => m.key[0] === 'w' && wanted(m.role)).map((m) => this.line(m.key)).filter((l) => l?.pts.length > 1);
  }

  /**
   * The shape of a way or relation: { closed, parts, center, size }, with `size` in square metres
   * and null for lines. Null if nothing is left of it here.
   */
  shape(e) {
    if (e.pos) return { closed: false, parts: [[e.pos]], center: e.pos, size: null };
    if (e.type === 'w') {
      const { pts, first, last } = this.line(`w${e.id}`);
      if (!pts.length) return null;
      if (first !== last || pts.length < 4) return { closed: false, parts: [pts], center: average(pts), size: null };
      return outline([{ pts, hole: false }]);
    }
    const outer = joinRings(this.linesIn(e, (role) => role !== 'inner')), inner = joinRings(this.linesIn(e, (role) => role === 'inner'));
    if (outer.rings.length && /multipolygon|boundary/.test(e.tags.type)) {
      return { ...outline([...outer.rings.map((pts) => ({ pts, hole: false })), ...inner.rings.map((pts) => ({ pts, hole: true }))]), open: outer.open };
    }
    // Some other kind of group: only where it is matters.
    const spots = e.members.map((m) => this.get(m.key)).filter((x) => x && x.type !== 'r').map((x) => x.pos ?? this.shape(x)?.center).filter(Boolean);
    return spots.length ? { closed: false, parts: [], center: average(spots), size: null } : null;
  }
}

const outline = (rings) => ({
  closed: true, parts: rings.map((r) => r.pts), center: middle(rings) ?? average(rings[0].pts),
  size: Math.max(0, areaKm2(rings.map((r) => ({ pts: r.pts.slice(0, -1), hole: r.hole }))) * 1e6),
});
