// Makes sense of OpenStreetMap transit data, and holds the backup way to fetch it
// (the Overpass API). The main one is qlever.js.
import { distanceM } from './geo.js';
import { readable, isLatin, isJapanese, romanise, prepareFor } from './names.js';
import { simplifyRing } from './area.js';
import { slim } from './coords.js';

// The first server welcomes any project. The second asks apps to stay light, so
// it is only a backup.
const SERVERS = [
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass-api.de/api/interpreter',
];

/** Station types in display order. `on` is whether a new game starts with it. */
export const TYPES = {
  metro: { label: 'Metro / subway', colour: '#0b5cad', on: true },
  commuter: { label: 'Commuter and regional rail', colour: '#6a4c9c', on: true },
  intercity: { label: 'Intercity rail', colour: '#3b3f8f', on: true },
  train: { label: 'Other train stations', colour: '#6a6f78', on: true },
  light_rail: { label: 'Light rail', colour: '#0a7d6c', on: true },
  tram: { label: 'Tram / streetcar', colour: '#a8327d', on: true },
  monorail: { label: 'Monorail', colour: '#8a5a00', on: true },
  funicular: { label: 'Funicular', colour: '#6b5344', on: true },
  gondola: { label: 'Gondola / cable car', colour: '#94601a', on: true },
  ferry: { label: 'Ferry', colour: '#28799e', on: true },
  brt: { label: 'Bus rapid transit (BRT)', colour: '#c2410c', on: false },
  bus_station: { label: 'Bus stations', colour: '#5d6b2f', on: false },
  bus: { label: 'Bus stops', colour: '#5d6b2f', on: false },
};

/* ---------- Queries ---------- */

export const RAIL_ROUTES = 'subway|light_rail|train|tram|monorail|funicular|ferry';
// Few BRT routes are tagged as such, so well-known systems are matched by name. Each
// pattern was checked against every bus route on the map: many brands (Swift, MAX,
// Silver Line) are also the names of ordinary buses elsewhere. Plain syntax only,
// because two different servers read this too.
export const BRT_NAMES = [
  'brt|bus rapid transit|bus_rapid_transit|快速公交|bhns|^t zen',
  // Latin America, Asia, Africa, Europe
  'transmilenio|transjakarta|transcaribe|megab[uú]s|metrob[úü]s|macrob[uú]s|mexib[uú]s|rea vaya|myciti|janmarg|zu peshawar|^fastway$',
  // Canada
  'viva (blue|orange|purple|yellow|green|pink)|z[uü]m (bovaird|queen|main|steeles|airport)|^max (yellow|orange|purple|teal)',
  // Western USA
  'rapidride|swift (blue|green|orange|gold)|stream community line|the vine on|fx2.+division|^emx|emerald express',
  'ac transit tempo|sbx|rapid (lincoln|virginia) line|utah valley express|^ogx$|ogden express|velocirfta|art (green|red|silver) line|^brio |mesa brio',
  // Central and eastern USA
  '(prospect|main street|troost) max|metro transit ([0-9]+ )?([a-f]|red|gold) line|metro orange line|^connect 1$|pulse (dempster|milwaukee) line',
  'indygo.*(red|purple|blue) line|laker line|cmax|healthline|ctfastrak|[0-9][- ]sbs$|bus sl[1-5w] (in|out)bound|first coast flyer|lymmo',
].join('|');

const LIMIT = '[out:json][timeout:90][maxsize:268435456];';
const each = (boxes, filter) => boxes.map((b) =>
  `${filter}(${[b.s, b.w, b.n, b.e].map((x) => +x.toFixed(4)).join()});`).join('');

/** Stations and terminals, plus ferry and gondola tracks. Quick even for a country. */
export const stationsQuery = (boxes) => `${LIMIT}(` +
  each(boxes, 'nwr[railway~"^(station|halt|tram_stop)$"]') +
  each(boxes, 'nwr[public_transport=station]') +
  each(boxes, 'nwr[amenity~"^(ferry_terminal|bus_station)$"]') +
  each(boxes, 'nwr[aerialway=station]') + ');out tags center;(' +
  each(boxes, 'way[route=ferry]') + each(boxes, 'way[aerialway~"^(gondola|cable_car|mixed_lift)$"]') + ');out tags geom;';

/** Every route with its member list, then each stop once. Asking route by route is
 *  smaller to download but takes the server minutes for a country. */
export const routesQuery = (boxes) => `${LIMIT}(` +
  each(boxes, `relation[type=route][route~"^(${RAIL_ROUTES})$"]`) + ')->.r;.r out body qt;(' +
  each(boxes, 'node(r.r)') + ');out skel qt;';

/** Bus routes that use a busway or carry a BRT name, plus a count of bus stops. */
export const busQuery = (boxes, rings) => `${LIMIT}(` +
  each(boxes, 'way[highway~"^(busway|bus_guideway)$"]') + ')->.w;(rel(bw.w)[type=route][route~"^(bus|trolleybus)$"];' +
  each(boxes, `relation[type=route][route~"^(bus|trolleybus)$"][~"^(name|name:en|network|operator|ref|service)$"~"${BRT_NAMES}",i]`) +
  ')->.r;foreach.r->.x(.x out tags;(node(r.x);way(r.x:"platform"););out tags center;);.w out ids geom;(' +
  polygons(rings).map((p) => `node[highway=bus_stop](poly:"${p}");`).join('') + ');out count;';

const polygons = (rings) => rings.filter((r) => !r.hole)
  .sort((a, b) => b.pts.length - a.pts.length).slice(0, 5)
  .map((r) => simplifyRing(r.pts, 50).map((p) => p.map((x) => x.toFixed(4)).join(' ')).join(' '));

export const busStopsQuery = (boxes) =>
  '[out:csv(::id,::lat,::lon,name,"name:en";false;"\\t")][timeout:90][maxsize:268435456];(' +
  each(boxes, 'node[highway=bus_stop]') + ');out;';

/** Track geometry, sent once per way however many routes share it. */
export const linesQuery = (boxes, brtIds) => LIMIT +
  (brtIds.length ? `relation(id:${brtIds.join()});out body;` : '') + '(' +
  each(boxes, `relation[type=route][route~"^(${RAIL_ROUTES})$"]`) +
  (brtIds.length ? `relation(id:${brtIds.join()});` : '') +
  ')->.r;(' + each(boxes, 'way(r.r)') + ');out ids geom;';

/** Track geometry of a single line. `ids` are as in a station's `lines`. */
export function trackQuery(boxes, ids) {
  const routes = ids.filter((id) => id > 0), ways = ids.filter((id) => id < 0).map((id) => -id);
  return LIMIT + (routes.length ? `relation(id:${routes.join()})->.r;` : '') + '(' + (routes.length ? each(boxes, 'way(r.r)') : '') +
    (ways.length ? `way(id:${ways.join()});` : '') + ');out ids geom;';
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
});

const TRIES = 15; // about two and a half minutes
const down = new Set();

/** Runs a query, waiting out busy servers. `note` receives progress text. */
export async function overpass(query, signal, note = () => {}) {
  const body = new URLSearchParams({ data: query });
  let problem = '';
  for (let round = 1; round <= TRIES; round++) {
    if (down.size === SERVERS.length) down.clear();
    const up = SERVERS.filter((s) => !down.has(s)), url = up[(round - 1) % up.length];
    try {
      const res = await fetch(url, { method: 'POST', body, signal: AbortSignal.any([signal, AbortSignal.timeout(110_000)]) });
      if (res.ok) {
        const text = await res.text();
        if (!text.startsWith('{')) return text; // CSV
        const json = JSON.parse(text);
        if (!/error/i.test(json.remark ?? '')) return json.elements;
        throw Object.assign(new Error('this area is too big for the map server'), { final: true });
      }
      if (res.status === 400) throw Object.assign(new Error('the map server did not accept the request'), { final: true });
      problem = 'the free map servers are busy';
    } catch (err) {
      if (signal.aborted || err.final) throw err;
      problem = navigator.onLine === false ? 'you are offline' : 'the map servers could not be reached';
      down.add(url); // a dead server takes 20 s to give up, so do not ask it again
    }
    if (round < TRIES) {
      note(`The free map server is busy. Trying again (${round + 1} of ${TRIES})…`);
      // Its error message asks for ten seconds between requests.
      await sleep(up.length > 1 && round % 2 ? 1_500 : 10_000, signal);
    }
  }
  throw new Error(problem);
}

/* ---------- Reading the answers ---------- */

function typesFromTags(t) {
  const out = new Set();
  if (t.station === 'subway' || t.subway === 'yes') out.add('metro');
  for (const k of ['light_rail', 'monorail', 'funicular']) if (t.station === k || t[k] === 'yes') out.add(k);
  if (t.railway === 'tram_stop' || t.tram === 'yes') out.add('tram');
  if (t.amenity === 'ferry_terminal' || t.ferry === 'yes') out.add('ferry');
  if (t.amenity === 'bus_station') out.add('bus_station');
  if (t.aerialway === 'station') out.add('gondola');
  return out;
}

/** Which type of station a route makes of its stops, or null to ignore the route. */
export function routeType(t) {
  if (t.route === 'subway') return 'metro';
  if (t.route !== 'train') return t.route;
  const kind = `${t.service ?? ''} ${t.passenger ?? ''}`;
  if (/touris|heritage/.test(kind)) return null;
  // Amtrak corridor trains are tagged "regional", yet players think of them as Amtrak.
  if (/amtrak|via rail|brightline/i.test(`${t.network} ${t.operator}`)) return 'intercity';
  if (/long_distance|high_speed|night|national/.test(kind)) return 'intercity';
  if (/commuter|suburban|regional|urban|local|city/.test(kind)) return 'commuter';
  return 'train';
}

const CLOSED = ['disused', 'abandoned', 'razed', 'proposed', 'construction'];
const isClosed = (t) => CLOSED.some((k) => t[k] === 'yes') || t.station === 'miniature' || t.usage === 'tourism';

/** Spatial hash with cells of about 1 km; finds items up to 1 km away. */
class Grid {
  cells = new Map();
  static cell(lat, lng) {
    const row = Math.floor(lat * 100), k = Math.max(0.05, Math.cos((row / 100) * Math.PI / 180));
    return [row, Math.floor(lng * 100 * k)];
  }
  add(item) {
    const k = Grid.cell(...item.pos).join();
    if (!this.cells.has(k)) this.cells.set(k, []);
    this.cells.get(k).push(item);
  }
  *near(p, maxM) {
    for (const dy of [-1, 0, 1]) {
      const [row, col] = Grid.cell(p[0] + dy / 100, p[1]); // column width differs per row
      for (const dx of [-1, 0, 1]) {
        for (const item of this.cells.get(`${row},${col + dx}`) ?? []) {
          const d = distanceM(p, item.pos);
          if (d <= maxM) yield [item, d];
        }
      }
    }
  }
}

const at = (el) => { const c = el.center ?? el; return c.lat == null ? null : [c.lat, c.lon]; };
const lineLabel = (t) => t.ref?.split(/\s*;\s*/).join(' / ') || readable(t).split(':')[0] || 'Unnamed line';
const networkOf = (t) => (readable(t, 'network') || readable(t, 'operator')).split(';').map((s) => s.trim()).filter(Boolean);

const UNNAMED = 'Unnamed stop';
/** Mappers differ on capitals and accents, so ignore both when matching names. */
const matchKey = (name) => name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

function rawStation(el, types) {
  const t = el.tags ?? {}, name = readable(t);
  return {
    id: el.type[0] + el.id, pos: at(el), name, local: t.name && t.name !== name ? t.name : '', key: matchKey(t.name ?? ''),
    types, lines: new Map(), networks: new Set(networkOf(t)), nets: {},
    rank: t.railway === 'station' ? 0 : t.railway === 'halt' ? 1 : t.public_transport === 'station' ? 2 : 3,
  };
}

/** Notes that a line calls at `station`. Its routes are kept so that its track can be found later. */
function addLine(station, label, colour, routes) {
  station.lines.set(label, { colour, routes: new Set([...(station.lines.get(label)?.routes ?? []), ...routes]) });
}

/** Notes that `station` serves `type`, run by the networks a route names. */
function credit(station, type, route, routeTags) {
  station.types.add(type);
  addLine(station, lineLabel(routeTags), routeTags.colour ?? '', [route]);
  const names = networkOf(routeTags);
  if (names.length) station.nets[type] = [...new Set([...(station.nets[type] ?? []), ...names])];
}

const byId = (a, b) => (a.id < b.id ? -1 : 1);

/** Folds repeat mappings of one stop (each platform, node + building) together. */
function merge(raw, grid, out) {
  // The order must not depend on who answered, so that a station keeps its id.
  for (const s of raw.sort((a, b) => a.rank - b.rank || byId(a, b))) {
    let twin = null;
    for (const [o] of grid.near(s.pos, 150)) if (o.key === s.key) { twin = o; break; }
    if (!twin) { grid.add(s); out.push(s); continue; }
    s.types.forEach((x) => twin.types.add(x));
    s.networks.forEach((x) => twin.networks.add(x));
    if (!twin.local && s.local) { twin.name = s.name; twin.local = s.local; }
  }
  return out;
}

const pack = (s) => ({
  id: s.id, pos: s.pos, name: s.name || UNNAMED, local: s.local, types: [...s.types],
  // `routes` are relation ids, or for ferries mapped without a relation, minus the way's id.
  lines: [...s.lines].map(([label, { colour, routes }]) => ({ label, colour, routes: [...routes] })), nets: s.nets, networks: [...s.networks],
});

/** Gives stations, lines and networks still in another script a readable spelling. */
export async function makeReadable(stations) {
  const japanese = stations.some((s) => isJapanese(s.name + s.local));
  if (!japanese) await prepareFor(stations.flatMap((s) => [s.name, ...s.networks, ...s.lines.map((l) => l.label), ...Object.values(s.nets).flat()]));
  const fix = (text) => (isLatin(text) ? text : romanise(text, japanese));
  const fixAll = (names) => {
    const latin = names.filter(isLatin); // often the same operator is listed in both scripts
    return latin.length ? latin : [...new Set(names.map(fix))];
  };
  return stations.map((s) => ({
    ...s, name: fix(s.name), local: s.local || (isLatin(s.name) ? '' : s.name),
    lines: s.lines.map((l) => ({ ...l, label: fix(l.label) })),
    networks: fixAll(s.networks), nets: Object.fromEntries(Object.entries(s.nets).map(([k, v]) => [k, fixAll(v)])),
  }));
}

/**
 * Yields routes with their members. Members either come as a list of ids, or in
 * `foreach` answers as the full elements that follow each route.
 */
function* routesIn(elements) {
  const nodes = new Map();
  if (elements.some((e) => e.members)) for (const e of elements) if (e.type === 'node') nodes.set(e.id, e);
  let route = null;
  for (const el of elements) {
    if (el.type === 'relation' && el.tags?.type === 'route') {
      if (route) yield route;
      route = null;
      const { id, tags } = el;
      if (el.members) {
        yield { id, tags, members: el.members.map((m) => (m.type === 'node' ? nodes.get(m.ref) : { type: m.type, id: m.ref })).filter(Boolean) };
      } else route = { id, tags, share: el.share, members: [] };
    } else if (route && !el.geometry && el.type !== 'count') route.members.push(el);
  }
  if (route) yield route;
}

/** `routes` may still be missing; stations are then sorted by their own tags alone. */
export function parseStations(head, routes = []) {
  const ways = head.filter((e) => e.geometry);
  const lifts = ways.filter((e) => e.tags?.aerialway), boats = ways.filter((e) => e.tags?.route === 'ferry');

  const raw = [];
  for (const el of head) {
    const t = el.tags ?? {};
    if (el.geometry || !at(el) || isClosed(t)) continue;
    const types = typesFromTags(t);
    // Chairlifts and drag lifts have stations too; keep only gondolas and cable cars.
    if (types.has('gondola') && !lifts.some((w) => [w.geometry[0], w.geometry.at(-1)]
      .some((p) => distanceM(at(el), [p.lat, p.lon]) < 80))) types.delete('gondola');
    if (types.size || ['station', 'halt'].includes(t.railway)) raw.push(rawStation(el, types));
  }
  const grid = new Grid(), stations = merge(raw, grid, []);

  const served = new Set(); // ferry terminals that a scheduled route calls at
  const attach = (pos, type, reach) => {
    let best = null, bestScore = Infinity;
    for (const [s, d] of grid.near(pos, reach)) {
      const rail = type === 'commuter' || type === 'intercity' || type === 'train';
      const fits = s.types.has(type) || (rail && s.rank < 2 && !s.types.has('metro') && !s.types.has('tram'));
      if ((type === 'ferry') !== s.types.has('ferry') && !fits) continue;
      const score = d + (fits ? 0 : 200);
      if (score < bestScore) { best = s; bestScore = score; }
    }
    return bestScore <= reach ? best : null;
  };
  for (const { id, tags, members } of routesIn(routes)) {
    const type = routeType(tags);
    if (!type) continue;
    for (const m of members) {
      if (m.type !== 'node') continue;
      const s = attach(at(m), type, 300);
      if (!s) continue;
      credit(s, type, id, tags);
      if (type === 'ferry') served.add(s);
    }
  }
  for (const w of boats) {
    for (const p of [w.geometry[0], w.geometry.at(-1)]) {
      const s = attach([p.lat, p.lon], 'ferry', 400);
      if (s) { served.add(s); addLine(s, readable(w.tags) || 'Ferry', w.tags.colour ?? '', [-w.id]); }
    }
  }
  for (const s of stations) {
    // Docks with no route are tour boats, marinas and the like.
    if (s.types.has('ferry') && !served.has(s)) { s.types.delete('ferry'); if (!s.types.size) s.drop = s.rank > 1; }
    if (s.types.has('commuter') || s.types.has('intercity')) s.types.delete('train'); // already described better
    if (!s.types.size) s.types.add('train');
  }
  return {
    stations: stations.filter((s) => !s.drop).map(pack),
    lines: [...lifts, ...boats].map((w) => ({
      type: w.tags.aerialway ? 'gondola' : 'ferry', colour: w.tags.colour ?? '', parts: [thin(w.geometry)],
    })),
  };
}

const NAMED_BRT = new RegExp(BRT_NAMES, 'i');

export function parseBus(elements) {
  const ways = elements.filter((e) => e.type === 'way' && e.geometry);
  const segments = new Grid();
  for (const w of ways) {
    for (let i = 1; i < w.geometry.length; i++) {
      const a = w.geometry[i - 1], b = w.geometry[i];
      // Long straight pieces are sampled so the 1 km grid always finds them.
      const n = Math.ceil(distanceM([a.lat, a.lon], [b.lat, b.lon]) / 40) || 1;
      for (let k = 0; k <= n; k++) segments.add({ pos: [a.lat + ((b.lat - a.lat) * k) / n, a.lon + ((b.lon - a.lon) * k) / n] });
    }
  }
  const memo = new Map();
  const onBusway = (el) => {
    const id = el.type + el.id;
    if (!memo.has(id)) memo.set(id, !segments.near(at(el), 45).next().done);
    return memo.get(id);
  };

  const found = new Map(), lines = new Map();
  for (const { id, tags, members, share } of routesIn(elements)) {
    const stops = members.filter(at);
    const named = ['name', 'name:en', 'network', 'operator', 'ref', 'service'].some((k) => NAMED_BRT.test(tags[k] ?? ''));
    const own = stops.filter(onBusway);
    // A route that merely crosses a busway is not BRT: a good part must run on it.
    // Some busway routes have only a few stops mapped; their tracks then settle it.
    const enough = share > 0.3 ? 3 : 5;
    if (!named && !(own.length >= enough && own.length >= stops.length * 0.4)) continue;
    const colour = tags.colour ?? '';
    if (!lines.has(colour)) lines.set(colour, { type: 'brt', colour, routes: [], ways: [] });
    lines.get(colour).routes.push(id);
    for (const el of named ? stops : own) {
      const key = el.type + el.id;
      if (!found.has(key)) found.set(key, rawStation(el, new Set(['brt'])));
      credit(found.get(key), 'brt', id, tags);
    }
  }
  const count = elements.find((e) => e.type === 'count');
  return { stops: [...found.values()], lines: [...lines.values()], busCount: +(count?.tags.total ?? 0) };
}

/** Adds BRT stops to stations already loaded, reusing a station where one exists. */
export function addBrt(stations, stops) {
  const grid = new Grid(), all = stations.map((s) => ({
    ...s, types: new Set(s.types), networks: new Set(s.networks), lines: new Map(s.lines.map(({ label, ...l }) => [label, l])),
    key: matchKey(s.local || (s.name === UNNAMED ? '' : s.name)), rank: 0,
  }));
  all.forEach((s) => grid.add(s));
  const join = (s, into) => {
    into.types.add('brt');
    into.nets = { ...into.nets, brt: [...new Set([...(into.nets.brt ?? []), ...(s.nets.brt ?? [])])] };
    s.lines.forEach(({ colour, routes }, label) => addLine(into, label, colour, routes));
  };
  // Named stops first: an unnamed platform nearby is then part of that stop.
  for (const s of stops.sort((a, b) => !a.key - !b.key || byId(a, b))) {
    let best = null, bestD = Infinity;
    for (const [o, d] of grid.near(s.pos, 150)) {
      const same = o.key === s.key || (!s.key && d < 90 && (o.types.has('brt') || o.types.has('bus_station'))) ||
        (o.types.has('bus_station') && d < 60);
      if (same && d < bestD) { best = o; bestD = d; }
    }
    if (best) join(s, best);
    else { grid.add(s); all.push(s); }
  }
  return all.map(pack);
}

export function parseBusStops(csv) {
  const raw = csv.split('\n').filter(Boolean).map((row) => {
    const [id, lat, lon, name, en] = row.split('\t');
    return rawStation({ type: 'node', id, lat: +lat, lon: +lon, tags: { name: name || undefined, 'name:en': en || undefined } }, new Set(['bus']));
  });
  // Named stops on both sides of a street are one stop; unnamed ones stay apart.
  const named = raw.filter((s) => s.key), rest = raw.filter((s) => !s.key);
  return [...merge(named, new Grid(), []), ...rest].map(pack);
}

/** Which routes and tracks make up each line colour: [{ type, colour, routes: [id], ways: [id] }]. */
export function lineWays(routes, fixedType) {
  const lines = new Map();
  for (const { id, tags, members } of routesIn(routes)) {
    const type = fixedType ?? routeType(tags);
    if (!type) continue;
    const key = `${type}|${tags.colour ?? ''}`;
    if (!lines.has(key)) lines.set(key, { type, colour: tags.colour ?? '', routes: [], ways: new Set() });
    lines.get(key).routes.push(id);
    for (const m of members) if (m.type === 'way') lines.get(key).ways.add(m.id);
  }
  return [...lines.values()].map((l) => ({ ...l, ways: [...l.ways] }));
}

/** Joins the tracks from `lineWays` with the shapes a lines query returned. */
export function parseLines(elements, railWays) {
  const shapes = new Map();
  for (const e of elements) if (e.type === 'way' && e.geometry) shapes.set(e.id, thin(e.geometry));
  // The only routes a lines query spells out are the BRT ones.
  return [...railWays, ...lineWays(elements, 'brt')]
    .map(({ type, colour, ways }) => ({ type, colour, parts: ways.filter((w) => shapes.has(w)).map((w) => shapes.get(w)) }))
    .filter((l) => l.parts.length);
}

/** Drops points that sit within about 5 m of a straight line. */
export const thin = (geometry) => slim(geometry.filter(Boolean).map((p) => [p.lat, p.lon]), 5).map((p) => p.map((x) => +x.toFixed(5)));
