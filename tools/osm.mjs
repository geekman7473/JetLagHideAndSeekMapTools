// Reads OpenStreetMap data as osmium prints it (its "OPL" text format), and puts outlines together.
import { areaKm2 } from '../js/area.js';
import { joinRings } from '../js/coords.js';

const decode = (s) => (s.includes('%') ? s.replace(/%([0-9a-f]+)%/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16))) : s);

/** One line of text as { type, id, tags } plus `pos`, `path` (read by lineOf) or `members`. */
export function readLine(line) {
  const out = { type: line[0], id: 0, tags: {} };
  let lat = '', lng = '';
  line.split(' ').forEach((field, i) => {
    const rest = field.slice(1);
    if (!i) out.id = +rest;
    else if (field[0] === 'T') { for (const pair of rest ? rest.split(',') : []) { const [k, v] = pair.split('='); out.tags[decode(k)] = decode(v); } }
    else if (field[0] === 'x') lng = rest;
    else if (field[0] === 'y') lat = rest;
    else if (field[0] === 'N') out.path = rest;
    else if (field[0] === 'M') {
      out.members = !rest ? [] : rest.split(',').map((m) => { const at = m.indexOf('@'); return { key: m.slice(0, at), role: decode(m.slice(at + 1)) }; });
    }
  });
  if (lat && lng) out.pos = [+lat, +lng];
  return out;
}

/** The points of a way, and the numbers of its first and last node. Nodes without a position are skipped. */
function lineOf(way) {
  const pts = [];
  let first = null, last = null;
  for (const [, id, lng, lat] of way.path.matchAll(/n(\d+)x(-?[\d.]+)y(-?[\d.]+)/g)) { first ??= id; last = id; pts.push([+lat, +lng]); }
  return { pts, first, last };
}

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

  add(line) { if (line) { const e = readLine(line); this.all.set(e.type + e.id, e); } }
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
