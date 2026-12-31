// Spherical geometry for deciding where the hider can still be.
//
// Every answered question becomes a "cap": the set of points within angular
// distance `rho` of a unit vector `n`. This one shape covers all cases exactly:
//   inside a circle   -> n = centre,            rho = r
//   outside a circle  -> n = -centre,           rho = PI - r
//   closer to B       -> n = normalise(B - A),  rho = PI / 2
// No map projection is involved, so results hold for any size of game.

export const EARTH_M = 6371008.8;
const EPS = 1e-9; // radians, about 6 mm on the ground
const RAD = Math.PI / 180;

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const neg = (a) => [-a[0], -a[1], -a[2]];
const unit = (a) => {
  const l = Math.hypot(a[0], a[1], a[2]);
  return [a[0] / l, a[1] / l, a[2] / l];
};
/** cos(t) * a + sin(t) * b */
const mix = (a, b, t) => {
  const c = Math.cos(t), s = Math.sin(t);
  return [c * a[0] + s * b[0], c * a[1] + s * b[1], c * a[2] + s * b[2]];
};

export function toVec([lat, lng]) {
  const c = Math.cos(lat * RAD);
  return [c * Math.cos(lng * RAD), c * Math.sin(lng * RAD), Math.sin(lat * RAD)];
}
export function fromVec(v) {
  return [Math.atan2(v[2], Math.hypot(v[0], v[1])) / RAD, Math.atan2(v[1], v[0]) / RAD];
}
/** Angle between unit vectors; accurate for tiny and near-PI angles alike. */
export function angle(a, b) {
  const c = cross(a, b);
  return Math.atan2(Math.hypot(c[0], c[1], c[2]), dot(a, b));
}
export const distanceM = (a, b) => angle(toVec(a), toVec(b)) * EARTH_M;

/** Unit tangent at `a` pointing towards `b`. */
function tangent(a, b) {
  const c = cross(cross(a, b), a);
  if (Math.hypot(...c) > 1e-15) return unit(c);
  return unit(cross(a, Math.abs(a[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0]));
}

const holds = (cap, p) => cap.rho - angle(cap.n, p) >= -EPS;

/** The cap a question + answer restricts the hider to, or null if unanswered. */
export function capFor(q, answer = q.answer) {
  if (!answer) return null;
  if (q.type === 'radar') {
    const c = toVec(q.center), r = q.radiusM / EARTH_M;
    return answer === 'yes' ? { n: c, rho: r } : { n: neg(c), rho: Math.PI - r };
  }
  const a = toVec(q.a), b = toVec(q.b);
  const d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  if (Math.hypot(...d) < 1e-12) return null; // start and end coincide
  const n = unit(d);
  return { n: answer === 'hotter' ? n : neg(n), rho: Math.PI / 2 };
}

/** Points where the boundary circles of two caps meet (0 or 2 points). */
function crossings(c1, c2) {
  const D = angle(c1.n, c2.n);
  if (D < 1e-13 || D > Math.PI - 1e-13) return [];
  // Half-angle formula for the triangle with sides rho1, D, rho2.
  const s = (c1.rho + D + c2.rho) / 2;
  const num = Math.sin(s - c1.rho) * Math.sin(s - D);
  const den = Math.sin(s) * Math.sin(s - c2.rho);
  if (den === 0 || !(num / den >= 0)) return [];
  const delta = 2 * Math.atan(Math.sqrt(num / den));
  const t = tangent(c1.n, c2.n), u = cross(c1.n, t);
  return [delta, -delta].map((d) => mix(c1.n, mix(t, u, d), c1.rho));
}

/**
 * Can a hider whose zone is the disc of `zoneRad` radians around `s` satisfy every
 * cap and field? 'full': anywhere in the zone; 'partial': only part of it; 'out'.
 * A field's `at(vec)` is how far inside the allowed part a point is, in radians. A
 * `rough` field may jump, and instead has `range(vec, rad)`, its extremes in a zone.
 */
export function zoneStatus(s, zoneRad, caps, fields = []) {
  const status = capStatus(s, zoneRad, caps);
  if (status === 'out' || !fields.length) return status;
  const rough = fields.filter((f) => f.rough);
  return rough.length ? sampleZone(s, zoneRad, caps, fields, rough) : searchZone(s, zoneRad, caps, fields);
}

const SLACK = 0.5 / EARTH_M; // half a metre is too close to call, so the station stays in play

/** Least margin over all limits at a point. */
export const marginOf = (caps, fields, enough) => (p) => {
  let least = Infinity;
  for (const c of caps) least = Math.min(least, c.rho - angle(c.n, p));
  for (const f of fields) { if (least < enough) break; least = Math.min(least, f.at(p)); }
  return least;
};
/** Turns offsets from `s`, in radians east and north, into a point of the zone. */
function zonePoints(s, zoneRad) {
  const north = tangent(s, [0, 0, 1]), east = cross(north, s);
  return (x, y) => mix(s, mix(east, north, Math.atan2(y, x)), Math.min(Math.hypot(x, y), zoneRad));
}

/** Knowing the answer in the middle, looks for a point with the other one, best chance first. */
function searchZone(s, zoneRad, caps, fields) {
  const margin = marginOf(caps, fields, -2 * zoneRad), middle = margin(s);
  if (Math.abs(middle) > zoneRad + EPS) return middle > 0 ? 'full' : 'out';
  const point = zonePoints(s, zoneRad), want = middle >= 0 ? -1 : 1, enough = -want * SLACK;
  let cells = [{ x: 0, y: 0, half: zoneRad, bound: Infinity }];
  for (let looked = 0; looked < 2000;) {
    let at = 0;
    for (let i = 1; i < cells.length; i++) if (cells[i].bound > cells[at].bound) at = i;
    if (!cells.length || cells[at].bound <= enough) return want > 0 ? 'out' : 'full';
    const c = cells[at], half = c.half / 2;
    cells[at] = cells.at(-1);
    cells.pop();
    for (const [x, y] of [[c.x - half, c.y - half], [c.x - half, c.y + half], [c.x + half, c.y - half], [c.x + half, c.y + half]]) {
      const over = Math.max(0, Math.hypot(x, y) - zoneRad), corner = half * Math.SQRT2;
      if (over > corner) continue; // beyond the zone
      const score = want * margin(point(x, y));
      looked++;
      if (score > enough) return 'partial';
      if (score + corner + over > enough) cells.push({ x, y, half, bound: score + corner + over });
    }
  }
  return 'partial';
}

/** With a rough field, tries points about a twelfth of the zone apart. */
function sampleZone(s, zoneRad, caps, fields, rough) {
  const ranges = rough.map((f) => f.range(s, zoneRad));
  if (ranges.some(([, most]) => most < 0)) return 'out';
  const rest = zoneStatus(s, zoneRad, caps, fields.filter((f) => !f.rough));
  if (rest === 'out' || ranges.every(([least]) => least >= 0)) return rest;
  if (rest === 'full' && rough.length === 1) return 'partial';
  const margin = marginOf(caps, fields, 0);
  return zoneGrid(s, zoneRad).some((p) => margin(p) >= 0) ? 'partial' : 'out';
}
export function zoneGrid(s, zoneRad) {
  const point = zonePoints(s, zoneRad), out = [];
  for (let y = -6; y <= 6; y++) for (let x = -6; x <= 6; x++) if (Math.hypot(x, y) <= 6.2) out.push(point((x * zoneRad) / 6, (y * zoneRad) / 6));
  return out;
}

function capStatus(s, zoneRad, caps) {
  const cutting = [];
  for (const c of caps) {
    const margin = c.rho - angle(c.n, s);
    if (margin < -zoneRad - EPS) return 'out';
    if (margin < zoneRad) cutting.push(c);
  }
  if (!cutting.length) return 'full';
  if (cutting.length === 1) return 'partial';

  // A non-empty intersection has a boundary made of arcs. Those arcs either
  // meet at a crossing of two circles or form one complete circle, so testing
  // each crossing plus one point per circle is exhaustive.
  const all = [...cutting, { n: s, rho: zoneRad }];
  const ok = (p) => all.every((c) => holds(c, p));
  if (ok(s)) return 'partial';
  for (const c of all) if (ok(mix(c.n, tangent(c.n, s), c.rho))) return 'partial';
  for (let i = 0; i < all.length; i++)
    for (let j = i + 1; j < all.length; j++)
      if (crossings(all[i], all[j]).some(ok)) return 'partial';
  return 'out';
}

/** Outline of a true ground circle as [lat, lng]; lng stays continuous over 180°. */
export function circleOutline(center, radiusM, steps = 180) {
  const n = toVec(center), r = radiusM / EARTH_M;
  const north = tangent(n, [0, 0, 1]), east = cross(north, n);
  const out = [];
  for (let i = 0; i < steps; i++) {
    out.push(near(fromVec(mix(n, mix(north, east, (i / steps) * 2 * Math.PI), r)), center[1]));
  }
  return out;
}

/** The line of points equally far from a and b, as [lat, lng], 2,000 km each way. */
export function bisector(a, b) {
  const va = toVec(a), vb = toVec(b);
  const m = unit([va[0] + vb[0], va[1] + vb[1], va[2] + vb[2]]);
  const t = unit(cross(m, [vb[0] - va[0], vb[1] - va[1], vb[2] - va[2]]));
  const mid = fromVec(m), out = [];
  for (let i = -40; i <= 40; i++) {
    const f = i / 40;
    out.push(near(fromVec(mix(m, t, f * Math.abs(f) * 0.314)), mid[1]));
  }
  return out;
}

const near = ([lat, lng], ref) => [lat, lng - 360 * Math.round((lng - ref) / 360)];
