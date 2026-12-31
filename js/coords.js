// Lines as short text, for the prepared map files (Google's "encoded polyline" format:
// each point is the step from the one before, in units of 0.00001 degrees, about 1 m).
import { EARTH_M } from './geo.js';

const number = (n) => {
  let v = n < 0 ? -2 * n - 1 : 2 * n, out = '';
  for (; v >= 32; v = Math.floor(v / 32)) out += String.fromCharCode((v % 32) + 95);
  return out + String.fromCharCode(v + 63);
};

/** [[lat, lng], …] as text. */
export function pack(pts) {
  let out = '', y = 0, x = 0;
  for (const [lat, lng] of pts) {
    const v = Math.round(lat * 1e5), u = Math.round(lng * 1e5);
    out += number(v - y) + number(u - x);
    y = v;
    x = u;
  }
  return out;
}

export function unpack(text) {
  const out = [];
  let at = 0, y = 0, x = 0;
  const next = () => {
    let v = 0, unit = 1, c;
    do { c = text.charCodeAt(at++) - 63; v += (c % 32) * unit; unit *= 32; } while (c >= 32);
    return v % 2 ? -(v + 1) / 2 : v / 2;
  };
  while (at < text.length) out.push([(y += next()) / 1e5, (x += next()) / 1e5]);
  return out;
}

/** Drops points that sit within `m` metres of a straight line. Ends stay, so lines still meet. */
export function slim(pts, m) {
  const keep = new Uint8Array(pts.length), stack = [[0, pts.length - 1]];
  keep[0] = keep[pts.length - 1] = 1;
  const kx = Math.cos(pts[0][0] * Math.PI / 180), tol = (m / EARTH_M) * (180 / Math.PI);
  while (stack.length) {
    const [i, j] = stack.pop();
    const ax = pts[i][1] * kx, ay = pts[i][0], dx = pts[j][1] * kx - ax, dy = pts[j][0] - ay, len2 = dx * dx + dy * dy;
    let far = tol, k0 = -1;
    for (let k = i + 1; k < j; k++) {
      const px = pts[k][1] * kx - ax, py = pts[k][0] - ay;
      const f = len2 ? Math.max(0, Math.min(1, (px * dx + py * dy) / len2)) : 0;
      const d = Math.hypot(px - f * dx, py - f * dy);
      if (d > far) { far = d; k0 = k; }
    }
    if (k0 > 0) { keep[k0] = 1; stack.push([i, k0], [k0, j]); }
  }
  return pts.filter((_, i) => keep[i]);
}

/** A list of whole numbers as text, by the step from each to the next. */
export const packNumbers = (list) => { let last = 0; return list.map((n) => { const step = n - last; last = n; return number(step); }).join(''); };
export function unpackNumbers(text) {
  const out = [];
  let at = 0, last = 0;
  while (at < text.length) {
    let v = 0, unit = 1, c;
    do { c = text.charCodeAt(at++) - 63; v += (c % 32) * unit; unit *= 32; } while (c >= 32);
    out.push(last += v % 2 ? -(v + 1) / 2 : v / 2);
  }
  return out;
}

/** Joins lines, { pts, first, last }, end to end into closed rings. `first` and `last` name the ends.
 *  `open` counts the chains that do not close. */
export function joinRings(lines) {
  const at = new Map(), used = new Set(), rings = [];
  let open = 0;
  for (const l of lines) for (const end of [l.first, l.last]) { if (!at.has(end)) at.set(end, []); at.get(end).push(l); }
  for (const start of lines) {
    if (used.has(start) || start.pts.length < 2) continue;
    used.add(start);
    const ring = [...start.pts];
    let end = start.last;
    while (end !== start.first) {
      const next = at.get(end).find((l) => !used.has(l));
      if (!next) break;
      used.add(next);
      const forward = next.first === end;
      ring.push(...(forward ? next.pts : [...next.pts].reverse()).slice(1));
      end = forward ? next.last : next.first;
    }
    if (end === start.first && ring.length > 3) rings.push(ring); else open++;
  }
  return { rings, open };
}
