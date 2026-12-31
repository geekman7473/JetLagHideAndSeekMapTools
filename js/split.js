// Measures how a question would divide the part of the map still in play.
//
// What is in play is the hiding zones that are left, less whatever the answers so far rule
// out of them. Points are scattered over it evenly, so that the share of points that fit an
// answer is the share of the area it leaves. Overlapping zones count once.
import { angle, marginOf, toVec, distanceM, EARTH_M } from './geo.js';
import { toMetres, fromMetres } from './rules.js';

const DEG = 180 / Math.PI;

/** One point in each square of a grid with a side of `step` radians, wherever it falls in a zone. */
function scatter(stations, zoneRad, step) {
  const points = new Map(), high = step * DEG, reach = zoneRad * DEG;
  for (const s of stations) {
    const [lat, lng] = s.pos;
    for (let y = Math.floor((lat - reach) / high); y <= Math.floor((lat + reach) / high); y++) {
      const wide = high / Math.cos(Math.min(1.5, Math.abs((y + 0.5) * step))), side = reach / Math.cos(Math.min(1.5, Math.abs(lat / DEG)));
      for (let x = Math.floor((lng - side) / wide); x <= Math.floor((lng + side) / wide); x++) {
        const key = `${y} ${x}`;
        let p = points.get(key);
        if (!p) {
          // Off the middle by a fixed but irregular amount, so that a street grid cannot line up with it.
          let h = Math.imul(y, 0x9e3779b1) ^ Math.imul(x, 0x85ebca6b);
          h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
          h ^= h >>> 12;
          const pos = [(y + (h & 0xffff) / 0x10000) * high, (x + (h >>> 16) / 0x10000) * wide];
          points.set(key, p = { pos, vec: Object.assign(toVec(pos), { keep: true }), stations: [] });
        }
        if (angle(p.vec, s.vec) <= zoneRad) p.stations.push(s);
      }
    }
  }
  return [...points.values()].filter((p) => p.stations.length);
}

/**
 * About `most` points spread evenly over what is in play, each with the stations whose zones
 * it lies in: [{ pos, vec, stations }]. `stations` are those left, `limits` the answers so far.
 */
export function samplePoints(stations, { caps, fields }, zoneRad, most = 3000) {
  if (!stations.length) return [];
  const margin = marginOf(caps, fields, 0);
  let step = zoneRad * Math.sqrt((Math.PI * stations.length) / most);
  for (let round = 1; ; round++) {
    const all = scatter(stations, zoneRad, step), points = all.filter((p) => margin(p.vec) >= 0);
    // Overlaps and earlier answers can leave far fewer than hoped: look again, more finely.
    const finer = Math.min(most / Math.max(points.length, 1), 60_000 / Math.max(all.length, 1));
    if (points.length > most / 2 || finer < 1.5 || round === 4) return points;
    step /= Math.sqrt(finer);
  }
}

/**
 * The shares of the area that a question's two answers leave, from 0 to 1. `limits` is what
 * the first answer demands. For a question about the station the shares can add up to more
 * than 1, because a spot in two zones may stay in play either way.
 */
export function splitOf(points, { caps, fields, tests }) {
  const margin = marginOf(caps, fields, 0);
  let first = 0, second = 0;
  for (const p of points) {
    if (tests.length) {
      const fits = p.stations.filter((s) => tests.every((ok) => ok(s))).length;
      if (fits) first++;
      if (fits < p.stations.length) second++;
    } else if (margin(p.vec) >= 0) first++; else second++;
  }
  return [first / points.length, second / points.length];
}
/** How far a split is from even: 0 when each answer leaves half, 0.5 when one leaves everything. */
export const uneven = ([first, second]) => Math.max(first, second) - 0.5;

/** The radar distance, in metres, that leaves as much inside as outside. It is rounded as the app shows it. */
export function halfway(points, center, units) {
  const all = points.map((p) => distanceM(center, p.pos)).sort((a, b) => a - b), v = fromMetres(all[all.length >> 1], units);
  return toMetres(Math.max(0.01, Number(v.toFixed(v < 10 ? 2 : 1))), units);
}
