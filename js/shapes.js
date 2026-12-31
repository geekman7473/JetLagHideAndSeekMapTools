// Finds how far a point is from many places, lines and outlines, quickly enough to
// redraw while a pin is dragged. Works in 3D on unit vectors, so it holds anywhere.
import { toVec, fromVec, distanceM, EARTH_M } from './geo.js';

const LEAF = 4, LONGEST = 5000 / EARTH_M; // longer pieces are split so they follow the ground
const TIE = 1e-9;

/** Pairs of neighbouring points, with long gaps divided. A lone point is paired with itself. */
function* pieces(pts) {
  if (pts.length === 1) { const v = toVec(pts[0]); yield [v, v]; return; }
  let a = toVec(pts[0]);
  for (let i = 1; i < pts.length; i++) {
    const p = pts[i - 1], q = pts[i], b = toVec(q);
    const steps = Math.ceil(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) / LONGEST);
    for (let k = 1; k < steps; k++) {
      const m = toVec([p[0] + ((q[0] - p[0]) * k) / steps, p[1] + ((q[1] - p[1]) * k) / steps]);
      yield [a, m];
      a = m;
    }
    if (steps) yield [a, b]; // steps is 0 for a repeated point
    a = b;
  }
}

const coasts = new WeakMap(); // one per coast, however many places share it
function wholeCoast(shore) {
  if (!coasts.has(shore)) coasts.set(shore, new Shapes(shore.map(({ id, parts }) => ({ id, parts, sea: true }))));
  return coasts.get(shore);
}

export class Shapes {
  /**
   * `items` are { parts, lines, closed, sea, shore }. `parts` are lists of [lat, lng]; a part
   * with one point is a place. `closed` items have an inside, found by the even-odd rule, and
   * may have `lines` besides, which do not affect it. A `sea` item is a coast drawn with land
   * on its left, as in OpenStreetMap. If a coast is shared out over several items, each has
   * the whole of it as `shore`, [{ id, parts }], with the `id` of the item it goes with.
   */
  constructor(items) {
    this.items = items;
    const ends = [], owner = [];
    items.forEach((item, i) => {
      for (const part of [...item.parts, ...(item.lines ?? [])]) for (const [a, b] of pieces(part)) { ends.push(a, b); owner.push(i); }
    });
    this.count = owner.length;
    this.order = Uint32Array.from(owner, (_, i) => i);
    this.owner = owner;
    this.ends = new Float64Array(owner.length * 6);
    ends.forEach((v, i) => this.ends.set(v, i * 3));
    this.boxes = [];
    this.kids = []; // [left, right], or [-1, first, last] for a leaf
    if (this.count) this._build(0, this.count);
    this.solid = items.map((item, i) => (item.closed ? i : -1)).filter((i) => i >= 0);
    // Which side of the coast a point is on, even where a river mouth is closer.
    const coast = items.filter((item) => item.sea), shore = items.find((item) => item.shore)?.shore;
    this.coast = shore ? wholeCoast(shore) : !coast.length ? null : coast.length === items.length ? this : new Shapes(coast);
    this.waters = shore && new Set(items.map((item) => item.id)); // the parts of the sea that count
    this.known = new WeakMap(); // distances already worked out for stations
  }

  _build(from, to) {
    const { ends, order } = this, at = this.kids.length, box = [2, 2, 2, -2, -2, -2];
    for (let k = from; k < to; k++) {
      for (let e = 0; e < 6; e++) {
        const x = ends[order[k] * 6 + e], d = e % 3;
        if (x < box[d]) box[d] = x;
        if (x > box[d + 3]) box[d + 3] = x;
      }
    }
    this.boxes.push(...box);
    this.kids.push(null);
    if (to - from <= LEAF) { this.kids[at] = [-1, from, to]; return at; }
    const axis = [0, 1, 2].reduce((m, d) => (box[d + 3] - box[d] > box[m + 3] - box[m] ? d : m), 0);
    // Split down the middle of the box, or down the middle of the list if that leaves a side empty.
    const twice = box[axis] + box[axis + 3];
    let mid = from;
    for (let k = from; k < to; k++) {
      const i = order[k];
      if (ends[i * 6 + axis] + ends[i * 6 + axis + 3] < twice) { order[k] = order[mid]; order[mid++] = i; }
    }
    if (mid === from || mid === to) mid = (from + to) >> 1;
    const left = this._build(from, mid);
    this.kids[at] = [left, this._build(mid, to)];
    return at;
  }

  _toBox(n, v) {
    const b = this.boxes;
    let sum = 0;
    for (let d = 0; d < 3; d++) {
      const gap = Math.max(b[n * 6 + d] - v[d], v[d] - b[n * 6 + d + 3], 0);
      sum += gap * gap;
    }
    return sum;
  }

  /** Closest piece to `v`, if within `best`: { d2, piece, t, side }. `side` is negative on the right of the piece. */
  _closest(v, best = Infinity) {
    let piece = -1, t = 0, side = 0;
    if (!this.count) return { d2: best, piece, t, side };
    const { ends, order, kids } = this, stack = [0];
    while (stack.length) {
      const n = stack.pop();
      if (this._toBox(n, v) > best * (1 + TIE)) continue;
      const kid = kids[n];
      if (kid[0] >= 0) {
        const near = this._toBox(kid[0], v) <= this._toBox(kid[1], v) ? 0 : 1;
        stack.push(kid[1 - near], kid[near]);
        continue;
      }
      for (let k = kid[1]; k < kid[2]; k++) {
        const i = order[k], o = i * 6, ax = ends[o], ay = ends[o + 1], az = ends[o + 2];
        const dx = ends[o + 3] - ax, dy = ends[o + 4] - ay, dz = ends[o + 5] - az;
        const px = v[0] - ax, py = v[1] - ay, pz = v[2] - az;
        const len2 = dx * dx + dy * dy + dz * dz;
        const f = len2 ? Math.max(0, Math.min(1, (px * dx + py * dy + pz * dz) / len2)) : 0;
        const d2 = (px - f * dx) ** 2 + (py - f * dy) ** 2 + (pz - f * dz) ** 2;
        if (d2 > best * (1 + TIE)) continue;
        // How far off the piece's own line. Where two pieces share a corner, the one
        // further off its line tells correctly which side the point is on.
        const off = len2 ? ((ay * dz - az * dy) * v[0] + (az * dx - ax * dz) * v[1] + (ax * dy - ay * dx) * v[2]) / Math.sqrt(len2) : 0;
        if (d2 < best * (1 - TIE) || Math.abs(off) > Math.abs(side)) { piece = i; t = f; side = off; }
        if (d2 < best) best = d2;
      }
    }
    return { d2: best, piece, t, side };
  }

  /** Closest item to a [lat, lng]: { item, index, at, distance in metres }, or null. */
  nearest(pos) {
    const v = toVec(pos), { d2, piece, t } = this._closest(v);
    if (piece < 0) return null;
    const e = this.ends.subarray(piece * 6, piece * 6 + 6);
    const index = this.owner[piece], within = this._around(pos).find((i) => this.contains(i, pos));
    if (within != null) return { item: this.items[within], index: within, at: pos, m: 0 };
    return { item: this.items[index], index, at: fromVec([0, 1, 2].map((d) => e[d] + (e[d + 3] - e[d]) * t)), m: arc(d2) * EARTH_M };
  }

  /** Whether a line or point is within an angle of `v`. Far quicker than measuring when most are not. */
  within(v, rad) { return this._closest(v, (2 * Math.sin(rad / 2)) ** 2).piece >= 0; }

  /** Angle from `v` to the closest outline, whichever side of it `v` is on. */
  toEdge(v) { return arc(this._closest(v).d2); }

  /** Angle from `v` to the closest item; below 0 inside an outline or at sea. */
  reach(v) {
    const d = this.toEdge(v);
    return (this.coast && this._atSea(v)) || (this.solid.length && this.insideAny(fromVec(v))) ? -d : d;
  }

  _atSea(v) {
    const { coast, waters } = this, { side, piece } = coast._closest(v);
    return side < 0 && (!waters || waters.has(coast.items[coast.owner[piece]].id));
  }

  /** `reach`, remembered for stations, whose vectors are marked with `keep`. */
  reachKnown(v) {
    if (!v.keep) return this.reach(v);
    let d = this.known.get(v);
    if (d == null) this.known.set(v, d = this.reach(v));
    return d;
  }

  contains(i, [lat, lng]) {
    this.rows ??= new Map();
    let r = this.rows.get(i);
    if (!r) this.rows.set(i, r = rowsOf(this.items[i].parts));
    if (lat < r.s || lat > r.n || lng < r.w || lng > r.e) return false;
    let inside = false;
    for (const [ay, ax, by, bx] of r.rows[Math.min(r.rows.length - 1, Math.floor((lat - r.s) / r.tall))]) {
      if ((ay > lat) !== (by > lat) && lng < ((bx - ax) * (lat - ay)) / (by - ay) + ax) inside = !inside;
    }
    return inside;
  }

  insideAny(pos) { return this._around(pos).some((i) => this.contains(i, pos)); }

  /** Outlines that might contain a point. */
  _around(pos) {
    if (!this.solid.length) return [];
    if (!this.grid) this._grid();
    const { s, w, dy, dx, cells } = this.grid;
    return cells.get(Math.floor((pos[0] - s) / dy) * 1000 + Math.floor((pos[1] - w) / dx)) ?? [];
  }

  /** Sorts outlines into 50 by 50 cells, so that only those nearby are tested. */
  _grid() {
    const boxes = this.solid.map((i) => limits(this.items[i].parts));
    const s = Math.min(...boxes.map((b) => b.s)), w = Math.min(...boxes.map((b) => b.w));
    const dy = Math.max(1e-6, Math.max(...boxes.map((b) => b.n)) - s) / 50, dx = Math.max(1e-6, Math.max(...boxes.map((b) => b.e)) - w) / 50;
    const cells = new Map();
    boxes.forEach((b, k) => {
      for (let y = Math.floor((b.s - s) / dy); y <= Math.floor((b.n - s) / dy); y++) {
        for (let x = Math.floor((b.w - w) / dx); x <= Math.floor((b.e - w) / dx); x++) {
          const key = y * 1000 + x;
          if (!cells.has(key)) cells.set(key, []);
          cells.get(key).push(this.solid[k]);
        }
      }
    });
    this.grid = { s, w, dy, dx, cells };
  }
}

/** Cuts `lines` (lists of points) where `test` changes. Returns the pieces that pass, and the rest. */
export function cut(lines, test) {
  const passed = [], rest = [], mix = (a, b, f) => [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
  for (const pts of lines) {
    let piece = [], was = null, last = null;
    const end = () => { if (piece.length) (was ? passed : rest).push(piece); };
    pts.forEach((to, i) => {
      const from = pts[i - 1], n = i ? Math.ceil(distanceM(from, to) / 150) || 1 : 1;
      for (let k = 1; k <= n; k++) {
        const p = k === n ? to : mix(from, to, k / n), is = test(p);
        if (last && is !== was) {
          let a = last, b = p;
          for (let j = 0; j < 8; j++) { const mid = mix(a, b, 0.5); if (test(mid) === was) a = mid; else b = mid; }
          piece.push(a);
          end();
          piece = [b];
        }
        piece.push(p);
        was = is;
        last = p;
      }
    });
    end();
  }
  return [passed, rest];
}

const arc = (d2) => (d2 === Infinity ? Math.PI : 2 * Math.asin(Math.min(1, Math.sqrt(d2) / 2)));

export function limits(parts) {
  let s = 90, w = 180, n = -90, e = -180;
  for (const part of parts) {
    for (const [lat, lng] of part) {
      if (lat < s) s = lat;
      if (lat > n) n = lat;
      if (lng < w) w = lng;
      if (lng > e) e = lng;
    }
  }
  return { s, w, n, e };
}

/** Edges sorted into rows by latitude, so a containment test reads only a few. */
function rowsOf(parts) {
  const b = limits(parts), total = parts.reduce((n, p) => n + p.length, 0);
  const rows = Array.from({ length: Math.max(1, Math.min(2000, total >> 3)) }, () => []);
  const tall = Math.max(1e-9, (b.n - b.s) / rows.length), row = (lat) => Math.min(rows.length - 1, Math.floor((lat - b.s) / tall));
  for (const part of parts) {
    for (let i = 0, j = part.length - 1; i < part.length; j = i++) {
      const [ay, ax] = part[j], [by, bx] = part[i];
      if (ay === by) continue;
      for (let r = row(Math.min(ay, by)); r <= row(Math.max(ay, by)); r++) rows[r].push([ay, ax, by, bx]);
    }
  }
  return { ...b, tall, rows };
}
