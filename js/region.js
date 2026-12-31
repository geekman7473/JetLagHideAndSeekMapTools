// Outlines the part of the map where a question's answer would be "yes" or "closer".
//
// A field gives, for any point, how far it is inside (+) or outside (-) that part, and
// never changes faster than the distance moved. One look at the middle of a square can
// therefore rule out the whole square, and only squares near the edge are divided.
import { toVec } from './geo.js';

const RAD = Math.PI / 180;

/**
 * Rings of [lat, lng] around the places in `box` where `field.at` is 0 or more. Fill
 * them with the even-odd rule. Points on the edge of the box carry a third value.
 * A `rough` field may jump, so every square is looked at.
 */
export function regionOf(field, box, { depth = 10, most = 60_000 } = {}) {
  if (field.rough) depth = Math.min(depth, 9);
  const top = 1 << depth, side = top + 1, dLat = (box.n - box.s) / top, dLng = (box.e - box.w) / top;
  const widest = Math.cos(Math.min(...(box.s < 0 && box.n > 0 ? [0] : [Math.abs(box.s), Math.abs(box.n)])) * RAD);
  const across = Math.hypot(dLat, dLng * widest) * RAD; // diagonal of the smallest square
  field.grid?.(`${depth} ${Object.values(box)}`, side * side);
  const place = (y, x) => [box.s + y * dLat, box.w + x * dLng];

  const seen = field.rough ? new Float64Array(side * side).fill(NaN) : new Map();
  const get = field.rough ? (k) => (seen[k] === seen[k] ? seen[k] : undefined) : (k) => seen.get(k);
  const set = field.rough ? (k, v) => { seen[k] = v; } : (k, v) => { seen.set(k, v); };
  const value = (y, x) => {
    if (!y || !x || y === top || x === top) return -1e-12; // closes every ring at the box
    const k = y * side + x;
    let v = get(k);
    if (v === undefined) set(k, v = field.at(toVec(place(y, x)), k));
    return v;
  };

  let cells = [], size = field.rough ? 1 : Math.max(1, top >> 4);
  for (let y = 0; y < top; y += size) for (let x = 0; x < top; x += size) cells.push(y, x);
  while (size > 1) {
    const half = size / 2, reach = (across * size) / 2, next = [];
    for (let i = 0; i < cells.length; i += 2) {
      const y = cells[i], x = cells[i + 1], v = value(y + half, x + half);
      const rim = !y || !x || y + size === top || x + size === top;
      if (Math.abs(v) > reach && !(rim && v > 0)) continue; // the same answer throughout
      next.push(y, x, y, x + half, y + half, x, y + half, x + half);
    }
    if (next.length > most * 2) break; // fine enough for this much edge
    cells = next;
    size = half;
  }

  // Marching squares. Each piece runs with the inside on its left, so the end of one
  // piece is the start of exactly one other.
  const after = new Map(), points = new Map();
  const cross = (y0, x0, y1, x1, a, b) => {
    const key = (Math.min(y0, y1) * side + Math.min(x0, x1)) * 2 + (y0 === y1 ? 0 : 1);
    if (!points.has(key)) {
      const f = a / (a - b), p = place(y0 + (y1 - y0) * f, x0 + (x1 - x0) * f);
      if ((!y0 && !y1) || (!x0 && !x1) || a === -1e-12 || b === -1e-12) p.push(1);
      points.set(key, p);
    }
    return key;
  };
  // An edge that leaves a square goes on in the next one, even if that was passed over,
  // which can happen where a coast breaks off. Following it closes every ring.
  const known = new Set();
  const visit = (y, x) => {
    if (y < 0 || x < 0 || y >= top || x >= top || known.has(y * side + x)) return;
    known.add(y * side + x);
    cells.push(y, x);
  };
  const mixed = (y, x) => { const a = value(y, x) >= 0; return a !== value(y, x + 1) >= 0 || a !== value(y + 1, x) >= 0 || a !== value(y + 1, x + 1) >= 0; };
  const first = cells;
  cells = [];
  for (let i = 0; i < first.length; i += 2) {
    const [y, x] = [first[i], first[i + 1]];
    if (size > 1 || mixed(y, x)) visit(y, x);
  }
  for (let i = 0; i < cells.length; i += 2) {
    const y = cells[i], x = cells[i + 1], corners = [[y, x], [y, x + size], [y + size, x + size], [y + size, x]];
    const v = corners.map(([a, b]) => value(a, b)), exits = [], entries = [];
    for (let k = 0; k < 4; k++) {
      const m = (k + 1) % 4;
      if (v[k] >= 0 === v[m] >= 0) continue;
      const key = cross(...corners[k], ...corners[m], v[k], v[m]);
      if (v[k] >= 0) exits.push([k, key]); else entries.push([k, key]);
      visit(y + [-size, 0, size, 0][k], x + [0, size, 0, -size][k]);
    }
    if (!exits.length) continue;
    if (exits.length === 1) { after.set(exits[0][1], entries[0][1]); continue; }
    const joined = v[0] + v[1] + v[2] + v[3] >= 0; // opposite corners inside
    for (const [k, key] of exits) after.set(key, entries.find(([m]) => m === (k + (joined ? 1 : 3)) % 4)[1]);
  }

  const rings = [];
  while (after.size) {
    const [start] = after.keys(), ring = [];
    for (let k = start; after.has(k);) {
      ring.push(points.get(k));
      const to = after.get(k);
      after.delete(k);
      k = to;
    }
    if (ring.length > 2) rings.push(ring);
  }
  return rings;
}
