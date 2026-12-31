// The play area: a list of rings { pts: [[lat, lng], ...], hole }. Rings are open
// (the last point is not repeated). A point is inside when it is inside an odd
// number of rings, so islands and gaps need no special handling.
import { EARTH_M } from './geo.js';

const RAD = Math.PI / 180;
const round = (x) => +x.toFixed(5);

export function ringsFromGeoJSON(geo) {
  const polygons = geo?.type === 'Polygon' ? [geo.coordinates] : geo?.type === 'MultiPolygon' ? geo.coordinates : [];
  return polygons.flatMap((poly) => poly.map((ring, i) => ({
    hole: i > 0,
    pts: ring.slice(0, -1).map(([lng, lat]) => [round(lat), round(lng)]),
  }))).filter((r) => r.pts.length >= 3);
}

export function boxRing({ s, w, n, e }) {
  return { hole: false, pts: [[n, w], [n, e], [s, e], [s, w]].map((p) => p.map(round)) };
}

export function boundsOf(pts) {
  let s = 90, w = 180, n = -90, e = -180;
  for (const [lat, lng] of pts) {
    if (lat < s) s = lat;
    if (lat > n) n = lat;
    if (lng < w) w = lng;
    if (lng > e) e = lng;
  }
  return { s, w, n, e };
}

export function inRing(pts, [lat, lng]) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [ay, ax] = pts[i], [by, bx] = pts[j];
    if ((ay > lat) !== (by > lat) && lng < ((bx - ax) * (lat - ay)) / (by - ay) + ax) inside = !inside;
  }
  return inside;
}

/** Returns a fast test for whether a [lat, lng] lies in the area. */
export function insideTest(rings) {
  const boxed = rings.map((r) => ({ pts: r.pts, b: boundsOf(r.pts) }));
  return (p) => {
    let inside = false;
    for (const { pts, b } of boxed) {
      if (p[0] >= b.s && p[0] <= b.n && p[1] >= b.w && p[1] <= b.e && inRing(pts, p)) inside = !inside;
    }
    return inside;
  };
}

export function areaKm2(rings) {
  let total = 0;
  for (const { pts, hole } of rings) {
    let sum = 0;
    for (let i = 0; i < pts.length; i++) {
      const [a, b] = [pts[i], pts[(i + 1) % pts.length]];
      sum += (b[1] - a[1]) * RAD * (Math.sin(a[0] * RAD) + Math.sin(b[0] * RAD));
    }
    total += Math.abs(sum / 2) * (hole ? -1 : 1);
  }
  return (total * EARTH_M * EARTH_M) / 1e6;
}

const boxSize = (b) => Math.max(1e-6, b.n - b.s) * Math.max(1e-6, b.e - b.w);
const join = (a, b) => ({ s: Math.min(a.s, b.s), w: Math.min(a.w, b.w), n: Math.max(a.n, b.n), e: Math.max(a.e, b.e) });

/**
 * Few boxes that together cover the area. Far-apart parts (Alaska, Hawaii) get
 * their own box, so the space between them is not downloaded.
 */
export const coverBoxes = (rings, max) => joinBoxes(rings.filter((r) => !r.hole).map((r) => boundsOf(r.pts)), max);

/** Joins boxes that overlap or nearly touch, and any more until at most `max` are left. */
export function joinBoxes(list, max = 6) {
  const boxes = [...list];
  for (;;) {
    let best = null;
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const u = join(boxes[i], boxes[j]);
        const waste = boxSize(u) - boxSize(boxes[i]) - boxSize(boxes[j]);
        if (!best || waste < best.waste) best = { i, j, u, waste, size: boxSize(u) };
      }
    }
    if (!best || (boxes.length <= max && best.waste > best.size * 0.25)) return boxes;
    boxes.splice(best.j, 1);
    boxes[best.i] = best.u;
  }
}

export const KM_PER_DEG = 111.195;
/** Boxes made larger on every side. */
export const growBoxes = (boxes, km, max) => joinBoxes(boxes.map((b) => {
  const dy = km / KM_PER_DEG, dx = dy / Math.cos(Math.min(80, Math.max(Math.abs(b.s), Math.abs(b.n))) * Math.PI / 180);
  return { s: Math.max(-89, b.s - dy), w: Math.max(-180, b.w - dx), n: Math.min(89, b.n + dy), e: Math.min(180, b.e + dx) };
}), max);

/** Whether every box in `inner` lies within one box of `outer`. */
export const boxesCover = (outer, inner) => inner.every((i) =>
  outer.some((o) => i.s >= o.s - 1e-6 && i.w >= o.w - 1e-6 && i.n <= o.n + 1e-6 && i.e <= o.e + 1e-6));

/** Indices kept by Douglas-Peucker on a closed ring of planar [x, y] points. */
export function outlineIndices(xy, tol) {
  const n = xy.length;
  if (n <= 4) return xy.map((_, i) => i);
  let far = 0, best = -1;
  for (let i = 1; i < n; i++) {
    const d = (xy[i][0] - xy[0][0]) ** 2 + (xy[i][1] - xy[0][1]) ** 2;
    if (d > best) { best = d; far = i; }
  }
  const keep = new Set([0, far]), stack = [[0, far], [far, n]];
  while (stack.length) {
    const [i, j] = stack.pop();
    const [ax, ay] = xy[i], [bx, by] = xy[j % n];
    const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
    let most = tol, at = -1;
    for (let k = i + 1; k < j; k++) {
      const px = xy[k][0] - ax, py = xy[k][1] - ay;
      const f = len2 ? Math.max(0, Math.min(1, (px * dx + py * dy) / len2)) : 0;
      const d = Math.hypot(px - f * dx, py - f * dy);
      if (d > most) { most = d; at = k; }
    }
    if (at > 0) { keep.add(at); stack.push([i, at], [at, j]); }
  }
  return [...keep].sort((a, b) => a - b);
}

/** The ring thinned to at most `max` points. */
export function simplifyRing(pts, max) {
  const b = boundsOf(pts), k = Math.cos(((b.s + b.n) / 2) * RAD);
  const xy = pts.map(([lat, lng]) => [lng * k, lat]);
  let tol = Math.max(b.n - b.s, (b.e - b.w) * k) / 2000, idx = pts.map((_, i) => i);
  while (idx.length > max) { idx = outlineIndices(xy, tol); tol *= 1.5; }
  return idx.map((i) => pts[i]);
}

/**
 * Moves vertex `i` by `delta`. Vertices between it and the neighbouring handles
 * `prev` and `next` follow in proportion, so fine detail bends instead of tearing.
 */
export function bendRing(pts, prev, i, next, [dLat, dLng]) {
  const n = pts.length, out = pts.slice();
  const move = (k, f) => { out[k] = [round(pts[k][0] + dLat * f), round(pts[k][1] + dLng * f)]; };
  move(i, 1);
  for (const [end, step] of [[prev, -1], [next, 1]]) {
    const path = [i];
    for (let k = i; k !== end;) { k = (k + step + n) % n; path.push(k); }
    const run = [0];
    for (let p = 1; p < path.length; p++) {
      const a = pts[path[p - 1]], b = pts[path[p]];
      run.push(run[p - 1] + Math.hypot(a[0] - b[0], a[1] - b[1]));
    }
    const total = run.at(-1) || 1;
    for (let p = 1; p < path.length - 1; p++) move(path[p], 1 - run[p] / total);
  }
  return out;
}

/** Removes everything strictly between two vertices, leaving a straight edge. */
export function straighten(pts, prev, next) {
  return pts.filter((_, k) => (prev < next ? k <= prev || k >= next : k >= next && k <= prev));
}
