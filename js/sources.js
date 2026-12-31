// Where map data comes from: the prepared files if they hold the play area (files.js), else
// QLever, and for stations and lines the Overpass servers if that fails. All give the same
// kind of answer, so the rest of the app need not know which it was.
//
// `run` is { signal, note, beyond }. `beyond` asks for an answer that is complete outside the
// play area too. That can take the files of regions near by, or the live servers.
import * as F from './files.js';
import * as Q from './qlever.js';
import * as T from './transit.js';

export { choose, around, use, megabytes, fetchAll, fetchNear, inUse as prepared } from './files.js';

let skipUntil = 0; // after a failure, go straight to the backup for a while

async function either(run, first, backup) {
  if (Date.now() < skipUntil) return backup();
  try {
    return await first();
  } catch (err) {
    if (run.signal.aborted) throw err;
    console.warn('Trying the backup map server.', err);
    skipUntil = Date.now() + 120_000;
    run.note('The main map server is not answering. Trying the backup…');
    return backup();
  }
}
const overpass = (query, run) => T.overpass(query, run.signal, run.note);

/* ---------- Stations and lines ---------- */

export const stations = async (boxes, run) => (await F.reader('transit', boxes, run))?.stations(boxes) ?? either(run,
  () => Q.stations(boxes, run), () => overpass(T.stationsQuery(boxes), run));

export const routes = async (boxes, run) => (await F.reader('transit', boxes, run))?.routes(boxes) ?? either(run,
  () => Q.routes(boxes, run), () => overpass(T.routesQuery(boxes), run));

export const bus = async (boxes, rings, run) => (await F.reader('bus', boxes, run))?.bus(boxes, rings) ?? either(run,
  () => Q.bus(boxes, rings, run), () => overpass(T.busQuery(boxes, rings), run));

export const busStops = async (boxes, run) => (await F.reader('bus', boxes, run))?.busStops(boxes) ?? either(run,
  () => Q.busStops(boxes, run), () => overpass(T.busStopsQuery(boxes), run));

const tracks = (boxes, run) => Promise.all(['transit', 'bus'].map((part) => F.reader(part, boxes, run)));

/** `groups` comes from lineWays, plus one group for the BRT routes. */
export async function lines(boxes, groups, run) {
  const [rail, bus] = await tracks(boxes, run);
  if (rail && bus) {
    return groups.map(({ type, colour, routes }) => ({ type, colour, parts: (type === 'brt' ? bus : rail).parts(boxes, routes) })).filter((l) => l.parts.length);
  }
  return either(run, async () => {
    const { groups: used, elements } = await Q.lines(boxes, groups, run);
    return T.parseLines(elements, used);
  }, async () => {
    const brt = groups.filter((g) => g.type === 'brt').flatMap((g) => g.routes), rail = groups.filter((g) => g.type !== 'brt');
    // QLever does not list each route's tracks up front, so ask for the routes again.
    const known = rail.some((g) => g.ways.length) ? rail : T.lineWays(await overpass(T.routesQuery(boxes), run));
    return T.parseLines(await overpass(T.linesQuery(boxes, brt), run), known);
  });
}

/** The track of a single line as pieces of [lat, lng]. `ids` are as in a station's `lines`. */
export async function track(boxes, ids, run) {
  const [rail, bus] = await tracks(boxes, run);
  if (rail && bus) return [...rail.parts(boxes, ids), ...bus.parts(boxes, ids), ...rail.ferries(boxes, ids)];
  return (await either(run, () => Q.track(boxes, ids, run), () => overpass(T.trackQuery(boxes, ids), run)))
    .filter((e) => e.geometry?.length > 1).map((e) => T.thin(e.geometry));
}

/* ---------- Places that questions ask about ---------- */
// See qlever.js for what each gives.

const places = async (boxes, run, stored, live) => { const files = await F.reader('places', boxes, run); return (files && stored(files)) ?? live(); };

export const spots = (id, boxes, run) => places(boxes, run, (f) => f.spots(id, boxes), () => Q.spots(id, boxes, run));
export const halls = (boxes, run) => places(boxes, run, (f) => f.halls(boxes), () => Q.halls(boxes, run));
export const highspeed = (boxes, run) => places(boxes, run, (f) => f.lines('highspeed', boxes), () => Q.highspeed(boxes, run));
export const coast = (boxes, run) => places(boxes, run, (f) => f.lines('coast', boxes), () => Q.coast(boxes, run));
export const water = (boxes, least, most, run) => places(boxes, run, (f) => f.water(boxes, least), () => Q.water(boxes, least, most, run));
export const islands = (boxes, run) => places(boxes, run, (f) => f.outlines('islands', boxes), () => Q.islands(boxes, run));
export const shores = (names, boxes, run) => places(boxes, run, (f) => f.shores(names, boxes), () => Q.shores(names, boxes, run));
export const divisions = (boxes, run, level) => places(boxes, run, (f) => f.divisions(boxes, level), () => Q.divisions(boxes, run, level));
export const divisionsAt = (pos, run) => places([], run, (f) => f.divisionsAt(pos), () => Q.divisionsAt(pos, run));
export const outline = (id, run) => places([], run, (f) => f.outline(id), () => Q.outline(id, run));
export const borders = (level, boxes, run) => places(boxes, run, (f) => f.borders(level, boxes), () => Q.borders(level, boxes, run));
export { streets, street } from './qlever.js'; // too much to prepare, for one rare question
