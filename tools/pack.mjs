// Turns one region's OpenStreetMap data into the three files the app reads (see js/files.js).
import { CATEGORIES } from '../js/categories.js';
import { RAIL_ROUTES, BRT_NAMES } from '../js/transit.js';
import { NAMES, NAME_KEYS, STATION_KEYS, ROUTE_KEYS } from '../js/qlever.js';
import { pack, packNumbers, slim, joinRings } from '../js/coords.js';

export const FORMAT = 1; // raise this, and FORMAT in js/files.js, when the files are laid out differently

const TRACK_M = 5, SHORE_M = 10, WATER_M = 20; // how far lines may be off. Lakes and rivers take the most space by far.
const OCEAN = 2e10; // square metres. Bays larger than this are seas.
const LIFTS = 'gondola|cable_car|mixed_lift';

const points = Object.entries(CATEGORIES).filter(([, c]) => c.kind === 'points');

const is = (list) => { const set = new Set(list.split('|')); return (v) => set.has(v); };
const isRail = is(RAIL_ROUTES), isLift = is(LIFTS), isBusway = is('busway|bus_guideway'), isFlow = is('river|canal');
const only = (tags, keys) => Object.fromEntries(keys.filter((k) => tags[k]).map((k) => [k, tags[k]]));
const isTrack = (role) => !/^(platform|stop)/.test(role);
const hasName = (t) => !!(t.name || t['name:en']);

/**
 * What packRegion reads, as [n(odes), w(ays) or r(elations), key, values, what else must be so]. The members of a
 * relation come along with it.
 */
const WANTED = [
  ...points.flatMap(([, c]) => c.find.map(([k, v]) => ['nwr', k, v, (t) => hasName(t) && (!c.need || t[c.need])])),
  ['nwr', 'railway', 'station|halt|tram_stop'], ['nwr', 'public_transport', 'station'], ['nwr', 'amenity', 'ferry_terminal|bus_station'],
  ['nwr', 'aerialway', 'station'], ['w', 'aerialway', LIFTS], ['w', 'route', 'ferry'], ['r', 'route', RAIL_ROUTES],
  ['n', 'highway', 'bus_stop'], ['w', 'highway', 'busway|bus_guideway'], ['nwr', 'aeroway', 'terminal|gate'],
  ['w', 'highspeed', 'yes', (t) => t.railway === 'rail'], ['w', 'natural', 'coastline'], ['wr', 'waterway', 'river|canal', (t) => t.name],
  ['wr', 'natural', 'water|bay|strait', (t) => t.name], ['wr', 'place', 'island|islet', (t) => t.name],
  ['r', 'boundary', 'administrative', (t) => +t.admin_level > 0 && t.name],
].map(([types, key, values, also]) => ({ types, key, values, test: is(values), also }));
const BUS = 'bus|trolleybus', bus = is(BUS);

/** Whether packRegion has a use for something with these tags. */
export const wanted = (type, tags) => WANTED.some((w) => w.types.includes(type) && w.test(tags[w.key]) && (!w.also || !!w.also(tags)));
export const isBus = (tags) => bus(tags.route);
export const isBuswayTag = (tags) => isBusway(tags.highway);
/** Key -> set of values, for passing over most things quickly: anything wanted has one of these. */
export const LOOKS = new Map();
for (const { key, values } of [...WANTED, { key: 'route', values: BUS }]) LOOKS.set(key, new Set([...(LOOKS.get(key) ?? []), ...values.split('|')]));

const USED = new Set([...LOOKS.keys(), ...STATION_KEYS, ...ROUTE_KEYS, ...NAME_KEYS, ...points.flatMap(([, c]) => [...(c.keys ?? []), ...(c.need ? [c.need] : [])]),
  'type', 'admin_level', 'maritime', 'maxspeed', 'water', 'tunnel']);
/** The tags without those that nothing here reads. */
export const usedTags = (tags) => { const out = {}; for (const k in tags) if (USED.has(k)) out[k] = tags[k]; return out; };

const rapid = new RegExp(BRT_NAMES, 'i');
/** The share of a bus route's members that is busway, or null if it cannot be rapid transit. */
export function rapidShare(tags, members, busways) {
  // The rest cannot reach the share of stops that parseBus in js/transit.js asks for.
  const may = (busways >= 3 && busways / members >= 0.06) || ['name', 'name:en', 'network', 'operator', 'ref', 'service'].some((k) => rapid.test(tags[k] ?? ''));
  return may ? busways / members : null;
}

/** Neighbours in the list end up near each other on the map, which makes the steps between them small. */
const byPlace = (a, b) => Math.floor(a.pos[0] * 10) - Math.floor(b.pos[0] * 10) || a.pos[1] - b.pos[1];
const table = (list, tags) => {
  const sorted = [...list].sort(byPlace);
  return { ids: sorted.map((x) => x.key), at: pack(sorted.map((x) => x.pos)), tags: sorted.map((x) => tags(x.tags)) };
};

/** Collects lines or points that several things share, each stored once. */
class Pool {
  index = new Map();
  list = [];
  add(key, make) {
    if (!this.index.has(key)) { const item = make(); this.index.set(key, item == null ? -1 : this.list.push(item) - 1); }
    return this.index.get(key);
  }
  addAll(keys, make) { return packNumbers([...new Set(keys)].map((k) => this.add(k, () => make(k))).filter((i) => i >= 0)); }
}

/** Bus routes count only with a `share`, see rapidShare. */
export function packRegion(osm) {
  const elements = [...osm.all.entries()].map(([key, e]) => ({ key, ...e, e }));
  const line = (key, m) => { const pts = osm.line(key)?.pts; return pts?.length > 1 ? pack(slim(pts, m)) : null; };
  const placed = (list) => list.map((x) => ({ ...x, pos: x.pos ?? osm.shape(x.e)?.center })).filter((x) => x.pos);
  const pick = (test) => elements.filter((x) => test(x.tags, x));

  /* Stations, lines and ferries */
  const stops = new Pool(), tracks = new Pool();
  const trackIn = (pool, r) => pool.addAll(r.members.filter((m) => m.key[0] === 'w' && isTrack(m.role)).map((m) => m.key), (k) => line(k, TRACK_M));
  const transit = {
    stations: table(placed(pick((t) => /^(station|halt|tram_stop)$/.test(t.railway) || t.public_transport === 'station' ||
      /^(ferry_terminal|bus_station)$/.test(t.amenity) || t.aerialway === 'station')), (t) => only(t, STATION_KEYS)),
    boats: pick((t, x) => x.type === 'w' && (t.route === 'ferry' || isLift(t.aerialway)))
      .map((x) => [x.id, only(x.tags, ['name', 'name:en', 'colour', 'route', 'aerialway']), line(x.key, TRACK_M)]).filter(([, , l]) => l),
    routes: pick((t, x) => x.type === 'r' && isRail(t.route)).map((r) => [r.id, only(r.tags, ROUTE_KEYS),
      stops.addAll(r.members.filter((m) => m.key[0] === 'n').map((m) => m.key), (k) => osm.get(k)?.pos), trackIn(tracks, r)]).filter(([, , s, t]) => s || t),
    stops: pack(stops.list), tracks: tracks.list,
  };

  /* Buses */
  const halts = new Pool(), lanes = new Pool();
  const routes = pick((t, x) => x.type === 'r' && x.share != null).map((r) => [r.id, only(r.tags, ROUTE_KEYS), +r.share.toFixed(3),
    halts.addAll(r.members.filter((m) => m.key[0] === 'n' || (m.key[0] === 'w' && m.role.startsWith('platform'))).map((m) => m.key), (key) => {
      const e = osm.get(key), pos = e && (e.pos ?? osm.shape(e)?.center);
      return pos ? { key, pos, tags: e.tags } : null;
    }), trackIn(lanes, r)]);
  const signs = placed(pick((t, x) => x.type === 'n' && t.highway === 'bus_stop')).sort(byPlace);
  const buses = {
    stops: { ids: packNumbers(signs.map((x) => x.id)), at: pack(signs.map((x) => x.pos)), names: signs.map((x) => x.tags.name ?? ''),
      english: Object.fromEntries(signs.map((x, i) => [i, x.tags['name:en']]).filter(([, n]) => n)) },
    routes, halts: { ids: halts.list.map((x) => x.key), at: pack(halts.list.map((x) => x.pos)), tags: halts.list.map((x) => only(x.tags, NAMES)) },
    tracks: lanes.list, busways: pick((t, x) => x.type === 'w' && isBusway(t.highway)).map((x) => line(x.key, TRACK_M)).filter(Boolean),
  };

  /* Places that questions ask about */
  const spots = {};
  for (const [id, c] of points) {
    const tests = c.find.map(([k, v]) => [k, is(v)]), keys = [...NAME_KEYS, ...(c.keys ?? []), ...c.find.map(([k]) => k)];
    spots[id] = table(placed(pick((t) => hasName(t) && (!c.need || t[c.need]) && tests.some(([k, test]) => test(t[k])))), (t) => only(t, keys));
  }
  const grouped = (list, keys, m = SHORE_M) => { // lines with the same tags together
    const out = new Map();
    for (const x of list) {
      const tags = only(x.tags, keys), key = JSON.stringify(tags), l = line(x.key, m);
      if (l) { if (!out.has(key)) out.set(key, [tags, []]); out.get(key)[1].push(l); }
    }
    return [...out.values()];
  };
  // Small ponds and narrow canals would shrink to nothing at WATER_M, so they stay finer.
  const ring = (pts, m) => { const p = slim(pts, m); return p.length > 3 || m <= SHORE_M ? p : slim(pts, SHORE_M); };
  const outlines = (list, keys, m = SHORE_M, most = Infinity) => list.map((x) => [x, osm.shape(x.e)])
    .filter(([, s]) => s?.closed && !s.open && s.size < most)
    .map(([x, s]) => [x.key, only(x.tags, keys), Math.round(s.size), s.parts.map((p) => ring(p, m)).filter((p) => p.length > 3).map(pack)]).filter(([, , , p]) => p.length);
  const wet = [...NAME_KEYS, 'natural', 'water', 'waterway', 'tunnel'];
  // Part of a river can have a name of its own, like the Fremont Cut in Seattle's ship canal. It is then listed under
  // both. If no part has the river's name, that name is only another language's.
  const partsOfRivers = pick((t, x) => x.type === 'r' && isFlow(t.waterway) && t.name).flatMap((r) => {
    const ways = r.members.filter((m) => m.key[0] === 'w' && osm.get(m.key)?.tags.waterway), named = (m) => osm.get(m.key).tags.name === r.tags.name;
    return ways.some(named) ? ways.filter((m) => !named(m)).map((m) => ({ key: m.key, tags: r.tags })) : [];
  });
  const borders = new Pool(), sea = new Set();
  const divisions = pick((t, x) => x.type === 'r' && t.boundary === 'administrative' && +t.admin_level > 0 && t.name).map((r) => {
    const ways = r.members.filter((m) => m.key[0] === 'w'), lines = osm.linesIn(r.e);
    const whole = lines.length > 0 && ways.every((m) => osm.get(m.key)) && !joinRings(lines).open;
    const list = borders.addAll(ways.map((m) => m.key), (k) => { const l = line(k, TRACK_M); if (l && osm.get(k).tags.maritime === 'yes') sea.add(k); return l; });
    return [r.id, +r.tags.admin_level, r.tags.name, r.tags['name:en'] ?? '', whole ? 1 : 0, list];
  }).filter(([, , , , , list]) => list);
  const places = {
    spots, halls: pack([...new Map(placed(pick((t) => /^(terminal|gate)$/.test(t.aeroway))).map((x) => [x.pos.map((v) => v.toFixed(2)).join(), x.pos])).values()]),
    lines: {
      highspeed: grouped(pick((t, x) => x.type === 'w' && t.highspeed === 'yes' && t.railway === 'rail'), [...NAME_KEYS, 'maxspeed']),
      coast: grouped(pick((t, x) => x.type === 'w' && t.natural === 'coastline'), NAME_KEYS),
      water: grouped([...pick((t, x) => x.type === 'w' && isFlow(t.waterway) && t.name), ...partsOfRivers], wet, WATER_M),
    },
    outlines: {
      water: [...outlines(pick((t) => t.natural === 'water' && t.name), wet, WATER_M), ...outlines(pick((t) => /^(bay|strait)$/.test(t.natural) && t.name), wet, WATER_M, OCEAN)],
      islands: outlines(pick((t) => /^(island|islet)$/.test(t.place) && t.name), NAME_KEYS),
    },
    divisions, borders: borders.list, sea: packNumbers([...sea].map((k) => borders.index.get(k)).sort((a, b) => a - b)),
  };
  return { transit: { format: FORMAT, ...transit }, bus: { format: FORMAT, ...buses }, places: { format: FORMAT, ...places } };
}
