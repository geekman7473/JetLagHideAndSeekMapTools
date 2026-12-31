// Loads stations, lines and places from QLever, a public query service that holds all of
// OpenStreetMap. It answers for a whole country in seconds. Its copy of the map can
// be up to two weeks old. Answers are turned into the shape transit.js reads.
import { RAIL_ROUTES, BRT_NAMES } from './transit.js';
import { simplifyRing } from './area.js';
import { CATEGORIES } from './categories.js';

const SERVER = 'https://qlever.dev/api/osm-planet';
const PREFIXES = `PREFIX geo: <http://www.opengis.net/ont/geosparql#>
PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
PREFIX osm: <https://www.openstreetmap.org/>
PREFIX rel: <https://www.openstreetmap.org/relation/>
PREFIX key: <https://www.openstreetmap.org/wiki/Key:>
`;

/* ---------- Asking ---------- */

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
});

// Each visitor may use 30 seconds of the server's time per minute. Past that it says
// how long to wait, and every query here then waits. Two run at a time at most.
const WAITS = 8;
let resumeAt = 0, running = 0;
const queue = [];
const enter = () => (running < 2 ? (running++, null) : new Promise((go) => { queue.push(go); }));
const leave = () => { if (queue.length) queue.shift()(); else running--; };

/** Runs one query and returns its rows, each a list of plain strings. */
export async function ask(query, { signal, note = () => {} }) {
  await enter();
  try {
    for (let waits = 0, failures = 0; ;) {
      signal.throwIfAborted();
      if (resumeAt > Date.now()) {
        note(`The map server asked for a short pause. Continuing in ${Math.ceil((resumeAt - Date.now()) / 1000)} seconds…`);
        await sleep(resumeAt - Date.now(), signal);
      }
      try {
        const res = await fetch(SERVER, {
          method: 'POST', headers: { Accept: 'text/tab-separated-values' },
          body: new URLSearchParams({ query: PREFIXES + query }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]),
        });
        const text = await res.text();
        if (res.status === 429 && ++waits <= WAITS) {
          resumeAt = Math.max(resumeAt, Date.now() + (+(/retry in (\d+)/i.exec(text)?.[1] ?? 15) + 1) * 1000);
          continue;
        }
        if (!res.ok) throw new Error(`QLever answered ${res.status}: ${text.slice(0, 300)}`);
        // A failure half way through is written into the answer itself.
        if (text.includes('!!!!>># An error')) throw new Error('QLever stopped half way');
        return text.split('\n').slice(1).filter(Boolean).map((row) => row.split('\t').map(plain));
      } catch (err) {
        if (signal.aborted || ++failures === 2) throw err;
        await sleep(3000, signal);
      }
    }
  } finally { leave(); }
}

/** `<https://…/node/12>` to `node/12`, `<…/Key:name>` to `name`, `"text"` to `text`. */
export function plain(cell) {
  if (cell[0] === '<') return cell.slice(1, -1).replace(/^https?:\/\/www\.openstreetmap\.org\/(wiki\/Key:)?/, '');
  if (cell[0] !== '"') return cell;
  return cell.slice(1, cell.lastIndexOf('"')).replace(/\\(.)/g, (_, c) => ({ n: ' ', t: ' ', r: ' ' })[c] ?? c);
}

export const values = (name, list) => `VALUES ?${name} { ${list.join(' ')} }`;
export const words = (text) => text.split('|').map((w) => `"${w}"`);
export const things = (ids) => ids.map((id) => `<https://www.openstreetmap.org/${id}>`);
const keys = (names) => names.map((k) => `<https://www.openstreetmap.org/wiki/Key:${k}>`);
export const shape = (thing) => `?${thing} geo:hasGeometry/geo:asWKT ?w .`;

const ringText = (pts) => `((${[...pts, pts[0]].map(([lat, lng]) => `${lng.toFixed(4)} ${lat.toFixed(4)}`).join()}))`;
// One shape with many parts is answered in seconds; many shapes joined by "or" can take minutes.
const inside = (rings) => `FILTER(geof:sfIntersects(?w, "${rings.length === 1 ? `POLYGON${ringText(rings[0])}`
  : `MULTIPOLYGON(${rings.map(ringText).join()})`}"^^geo:wktLiteral))`;
export const inBoxes = (boxes) => inside(boxes.map((b) => [[b.s, b.w], [b.s, b.e], [b.n, b.e], [b.n, b.w]]));

/* ---------- Building map elements ---------- */

function element(id, tags = {}) {
  const [type, number] = id.split('/');
  return { type, id: +number, tags };
}
export function points(wkt) {
  return [...wkt.matchAll(/(-?[\d.]+(?:e-?\d+)?) (-?[\d.]+(?:e-?\d+)?)/gi)].map((m) => ({ lat: +m[2], lon: +m[1] }));
}

/** Collects `id, key, value` rows into a Map of tags by id. */
function tagsById(rows) {
  const all = new Map();
  for (const [id, k, v] of rows) {
    if (!all.has(id)) all.set(id, {});
    all.get(id)[k] = v;
  }
  return all;
}

const LATIN = ['zh-Latn', 'zh-Latn-pinyin', 'zh_pinyin', 'ja-Latn', 'ja_rm', 'ko-Latn', 'ko_rm'];
export const NAMES = ['name', 'name:en', 'int_name', ...LATIN.map((l) => `name:${l}`), 'network', 'network:en', 'operator', 'operator:en'];
export const STATION_KEYS = [...NAMES, 'railway', 'public_transport', 'amenity', 'aerialway', 'station', 'subway', 'light_rail',
  'monorail', 'funicular', 'tram', 'train', 'ferry', 'usage', 'disused', 'abandoned', 'razed', 'proposed', 'construction'];
export const ROUTE_KEYS = [...NAMES, 'type', 'route', 'ref', 'colour', 'service', 'passenger'];

/** Runs a query about many things in batches, to keep each request small. */
async function inBatches(ids, query, run) {
  const batches = [];
  for (let i = 0; i < ids.length; i += 8000) batches.push(ids.slice(i, i + 8000));
  return (await Promise.all(batches.map((some) => ask(query(values('s', things(some))), run)))).flat();
}
export const tagsOf = async (ids, wanted, run) =>
  tagsById(await inBatches(ids, (these) => `SELECT ?s ?k ?v WHERE { ${these} ${values('k', keys(wanted))} ?s ?k ?v }`, run));
const centresOf = async (ids, run) => new Map(
  (await inBatches(ids, (these) => `SELECT ?s (geof:centroid(?w) AS ?c) WHERE { ${these} ${shape('s')} }`, run)).map(([id, c]) => [id, points(c)[0]]));

/* ---------- What the app asks for ---------- */
// `run` is { signal, note }: how to cancel, and where to report a pause.

export async function stations(boxes, run) {
  const tracks = `{ ?s key:route "ferry" } UNION { ${values('v', words('gondola|cable_car|mixed_lift'))} ?s key:aerialway ?v }`;
  const [places, ways] = await Promise.all([
    ask(`SELECT DISTINCT ?s (geof:centroid(?w) AS ?c) WHERE { { ${values('v', words('station|halt|tram_stop'))} ?s key:railway ?v } UNION
      { ?s key:public_transport "station" } UNION { ${values('v', words('ferry_terminal|bus_station'))} ?s key:amenity ?v } UNION
      { ?s key:aerialway "station" } ${shape('s')} ${inBoxes(boxes)} }`, run),
    ask(`SELECT DISTINCT ?s ?w WHERE { ${tracks} ?s a osm:way . ${shape('s')} ${inBoxes(boxes)} }`, run),
  ]);
  const [tags, wayTags] = await Promise.all([
    tagsOf(places.map(([id]) => id), STATION_KEYS, run),
    tagsOf(ways.map(([id]) => id), ['name', 'name:en', 'colour', 'route', 'aerialway'], run),
  ]);
  return [
    ...places.map(([id, c]) => ({ ...element(id, tags.get(id)), ...points(c)[0] })),
    ...ways.map(([id, w]) => ({ ...element(id, wayTags.get(id)), geometry: points(w) })),
  ];
}

/** Routes, each followed by the stops it makes in the area. */
export async function routes(boxes, run) {
  const rows = await ask(`SELECT DISTINCT ?r ?n ?w WHERE { ${values('v', words(RAIL_ROUTES))} ?r key:route ?v .
    ?r rel:member ?m . ?m rel:member_id ?n . ?n a osm:node . ${shape('n')} ${inBoxes(boxes)} }`, run);
  const stops = new Map();
  for (const [r, n, w] of rows) {
    if (!r.startsWith('relation/')) continue;
    if (!stops.has(r)) stops.set(r, []);
    stops.get(r).push({ ...element(n), ...points(w)[0] });
  }
  const tags = await tagsOf([...stops.keys()], ROUTE_KEYS, run);
  return [...stops].flatMap(([id, members]) => [element(id, { ...tags.get(id), type: 'route' }), ...members]);
}

/**
 * Shapes of the tracks used by each of `groups`, [{ type, colour, routes: [id] }].
 * Returns [{ type, colour, ways: [id] }] and the ways themselves.
 */
export async function lines(boxes, groups, run) {
  const pairs = groups.flatMap((g, i) => g.routes.map((id) => `(<https://www.openstreetmap.org/relation/${id}> ${i})`));
  if (!pairs.length) return { groups: [], elements: [] };
  const used = `VALUES (?r ?g) { ${pairs.join(' ')} } ?r rel:member ?m . ?m rel:member_id ?n . ?n a osm:way .`;
  const [members, ways] = await Promise.all([
    ask(`SELECT DISTINCT ?g ?n WHERE { ${used} }`, run),
    ask(`SELECT ?n ?w WHERE { { SELECT DISTINCT ?n WHERE { ${used} } } ${shape('n')} ${inBoxes(boxes)} }`, run),
  ]);
  const out = groups.map(({ type, colour }) => ({ type, colour, ways: [] }));
  for (const [g, n] of members) out[+g].ways.push(element(n).id);
  return { groups: out, elements: ways.map(([id, w]) => ({ ...element(id), geometry: points(w) })) };
}

/** The track of a single line: every way its routes run on. `ids` are as in a station's `lines`. */
export async function track(boxes, ids, run) {
  const routes = ids.filter((id) => id > 0).map((id) => `relation/${id}`), ways = ids.filter((id) => id < 0).map((id) => `way/${-id}`);
  const from = [
    routes.length && `{ SELECT DISTINCT ?n WHERE { ${values('r', things(routes))} ?r rel:member ?m . ?m rel:member_id ?n . ?n a osm:way .
      ?m rel:member_role ?role . FILTER(!STRSTARTS(?role, "platform") && !STRSTARTS(?role, "stop")) } }`,
    ways.length && `{ ${values('n', things(ways))} }`,
  ].filter(Boolean).join(' UNION ');
  const rows = await ask(`SELECT DISTINCT ?n ?w WHERE { ${from} ${shape('n')} ${inBoxes(boxes)} }`, run);
  return rows.map(([id, w]) => ({ ...element(id), geometry: points(w) }));
}

/** Bus routes that use a busway or carry a BRT name, the busways, and a count of bus stops. */
export async function bus(boxes, rings, run) {
  const buses = `${values('t', words('bus|trolleybus'))} ?r key:route ?t .`;
  const member = (what) => `?r rel:member ?m . ?m rel:member_id ?${what} .`;
  const busways = `${values('h', words('busway|bus_guideway'))} ?n key:highway ?h . ${shape('n')} ${inBoxes(boxes)}`;
  const outlines = rings.filter((r) => !r.hole).sort((a, b) => b.pts.length - a.pts.length).slice(0, 5).map((r) => simplifyRing(r.pts, 50));
  const [ways, onBusway, named, count] = await Promise.all([
    ask(`SELECT ?n ?w WHERE { ${busways} }`, run),
    ask(`SELECT ?r ?all (COUNT(?m) AS ?some) WHERE { { SELECT ?n WHERE { ${busways} } } ${member('n')} ${buses}
      ?r rel:member_count ?all } GROUP BY ?r ?all`, run),
    ask(`SELECT DISTINCT ?r WHERE { { SELECT DISTINCT ?r WHERE { ${buses}
      ${values('k', keys(['name', 'name:en', 'network', 'operator', 'ref', 'service']))} ?r ?k ?v . FILTER(REGEX(?v, "${BRT_NAMES}", "i")) } }
      ${member('n')} ?n a osm:node . ${shape('n')} ${inBoxes(boxes)} }`, run),
    ask(`SELECT (COUNT(?s) AS ?total) WHERE { ?s key:highway "bus_stop" . ${shape('s')} ${inside(outlines)} }`, run),
  ]);
  // Many ordinary routes touch a busway at a terminal. Reading all their stops would take
  // minutes, so drop those that cannot reach the share of stops that parseBus asks for.
  const likely = onBusway.filter(([, all, some]) => some >= 3 && some / all >= 0.06);
  const ids = [...new Set([...likely, ...named].map(([r]) => r))].filter((r) => r.startsWith('relation/'));
  const rest = [...ways.map(([id, w]) => ({ ...element(id), geometry: points(w) })), { type: 'count', tags: { total: count[0][0] } }];
  if (!ids.length) return rest;
  const [tags, members] = await Promise.all([
    tagsOf(ids, ROUTE_KEYS, run),
    ask(`SELECT ?r ?n ?role WHERE { ${values('r', things(ids))} ${member('n')} ?m rel:member_role ?role }`, run),
  ]);
  const stops = members.filter(([, n, role]) => n.startsWith('node/') || (n.startsWith('way/') && role.startsWith('platform')));
  const stopIds = [...new Set(stops.map(([, n]) => n))];
  const [stopTags, places] = await Promise.all([tagsOf(stopIds, NAMES, run), centresOf(stopIds, run)]);
  const share = new Map(onBusway.map(([r, all, some]) => [r, some / all]));
  const byRoute = new Map(ids.map((id) => [id, []]));
  for (const [r, n] of stops) if (places.has(n)) byRoute.get(r)?.push({ ...element(n, stopTags.get(n)), ...places.get(n) });
  return [...[...byRoute].flatMap(([id, members]) =>
    [{ ...element(id, { ...tags.get(id), type: 'route' }), share: share.get(id) }, ...members]), ...rest];
}

/** One `id, lat, lon, name, English name` row per stop. */
export async function busStops(boxes, run) {
  const rows = await ask(`SELECT ?s ?w ?name ?en WHERE { ?s key:highway "bus_stop" . ?s a osm:node . ${shape('s')} ${inBoxes(boxes)}
    OPTIONAL { ?s key:name ?name } OPTIONAL { ?s <https://www.openstreetmap.org/wiki/Key:name:en> ?en } }`, run);
  return rows.map(([id, w, name = '', en = '']) => {
    const [p] = points(w);
    return [element(id).id, p.lat, p.lon, name, en].join('\t');
  }).join('\n');
}

/* ---------- Places that questions ask about ---------- */

export const NAME_KEYS = ['name', 'name:en', 'int_name', 'name:zh-Latn', 'name:zh-Latn-pinyin', 'name:ja-Latn', 'name:ko-Latn'];

/** Splits `POLYGON((lng lat, …))` and the like into { closed, parts: [[[lat, lng]]] }. */
export function readShape(wkt) {
  return {
    closed: /POLYGON/.test(wkt.slice(0, 20)),
    parts: [...wkt.matchAll(/\(([^()]+)\)/g)].map(([, text]) => text.split(',').map((pair) => {
      const [lng, lat] = pair.trim().split(' ');
      return [+lat, +lng];
    })),
  };
}

const filters = (find) => find.map(([k, v], i) =>
  `{ ${values(`v${i}`, words(v))} ?s <https://www.openstreetmap.org/wiki/Key:${k}> ?v${i} }`).join(' UNION ');
const spot = (wkt) => { const { lat, lon } = points(wkt)[0]; return [lat, lon]; };

/** The places of a category, one point each: [{ id, pos, tags }]. */
export async function spots(id, boxes, run) {
  const cat = CATEGORIES[id];
  const rows = await ask(`SELECT DISTINCT ?s (geof:centroid(?w) AS ?c) WHERE { ${filters(cat.find)}
        ${cat.need ? `?s <https://www.openstreetmap.org/wiki/Key:${cat.need}> ?needed .` : ''} ${shape('s')} ${inBoxes(boxes)} }`, run);
  const tags = await tagsOf(rows.map(([id]) => id), [...NAME_KEYS, ...(cat.keys ?? []), ...cat.find.map(([k]) => k)], run);
  return rows.map(([id, c]) => ({ id, pos: spot(c), tags: tags.get(id) ?? {} }));
}
/** Where airports have terminals or gates. */
export const halls = async (boxes, run) => (await ask(`SELECT DISTINCT ?s (geof:centroid(?w) AS ?c) WHERE { ${filters([['aeroway', 'terminal|gate']])} ${shape('s')} ${inBoxes(boxes)} }`, run))
  .map(([, c]) => spot(c));

const AREA = '<https://osm2rdf.cs.uni-freiburg.de/rdf#area>'; // in square metres
/** Things with their shape and tags, and if `sized` their `size` in square metres, or null for lines. */
async function shapes(where, boxes, keys, run, sized = false) {
  const rows = new Map((await ask(`SELECT DISTINCT ?s ?w ${sized ? '?m ' : ''}WHERE { ${where} ${shape('s')} ${sized ? `OPTIONAL { ?s ${AREA} ?m } ` : ''}${inBoxes(boxes)} }`, run))
    .map(([id, w, m]) => [id, { w, size: m ? +m : null }]));
  const tags = await tagsOf([...rows.keys()], [...NAME_KEYS, ...keys], run);
  return [...rows].map(([id, { w, size }]) => ({ id, size, tags: tags.get(id) ?? {}, point: w.startsWith('POINT'), ...readShape(w) }));
}
export const highspeed = (boxes, run) => shapes('?s key:highspeed "yes" . ?s key:railway "rail" .', boxes, ['maxspeed'], run);
export const coast = (boxes, run) => shapes('?s key:natural "coastline" .', boxes, [], run);
/** Named water: lakes and bays larger than `least`, bays smaller than `most`, rivers and canals. */
export const water = (boxes, least, most, run) => shapes(`{ ?s key:natural "water" ${least ? `. ?s ${AREA} ?a . FILTER(?a > ${least})` : ''} }
      UNION { ${values('k', words('bay|strait'))} ?s key:natural ?k . ?s ${AREA} ?a . FILTER(?a > ${least} && ?a < ${most}) }
      UNION { ${values('v', words('river|canal'))} ?s key:waterway ?v ${least ? '. ?s a osm:way' : ''} } ?s key:name ?named .`, boxes, ['natural', 'water', 'waterway', 'tunnel'], run, true);
export const islands = async (boxes, run) =>
  (await shapes(`${values('v', words('island|islet'))} ?s key:place ?v . ?s key:name ?named .`, boxes, [], run)).filter((x) => !x.point);
/** Shores of the lakes with these names: [{ name, parts }]. */
export const shores = async (names, boxes, run) => (await ask(`SELECT DISTINCT ?n ?name ?w WHERE { ${values('name', names.map((l) => `"${l}"`))}
    ?r key:name ?name . ?r key:natural "water" . ?r a osm:relation . ?r rel:member ?m . ?m rel:member_id ?n . ?n a osm:way . ${shape('n')} ${inBoxes(boxes)} }`, run))
  .map(([, name, w]) => ({ name, parts: readShape(w).parts }));

/** Administrative areas that reach into some boxes: [{ id, level, name }], of one level or all. */
export const divisions = async (boxes, run, level) => (await ask(`SELECT DISTINCT ?r ?l ?name ?en WHERE { ${level ? values('l', [level]) : ''}
  ?r key:boundary "administrative" . ?r a osm:relation . ?r key:admin_level ?l . ${shape('r')} ${inBoxes(boxes)} ?r key:name ?name .
  OPTIONAL { ?r <https://www.openstreetmap.org/wiki/Key:name:en> ?en } }`, run))
  .map(([id, l, name, en]) => ({ id, level: +l, name: en || name })).filter((a) => a.level);
/** The divisions a point lies in. */
export function divisionsAt([lat, lng], run) {
  // Coordinates are sent with 4 decimals, so this is the smallest box there is (10 m).
  const [s, w] = [lat, lng].map((v) => Math.floor(v * 1e4) / 1e4);
  return divisions([{ s, w, n: s + 1e-4, e: w + 1e-4 }], run);
}
/** The rings of one division. */
export async function outline(id, run) {
  const [row] = await ask(`SELECT ?w WHERE { ${values('s', things([id]))} ${shape('s')} }`, run);
  if (!row) throw new Error('that division has no outline');
  return readShape(row[0]).parts;
}
/** Borders of one level: `ways`, [{ id, parts, sea }], and `sides`, the divisions each one belongs to. */
export async function borders(level, boxes, run) {
  const divisions = `?r key:boundary "administrative" . ?r a osm:relation . ?r key:admin_level ${level} .`;
  const member = '?r rel:member ?m . ?m rel:member_id ?n . ?n a osm:way .';
  const near = `{ SELECT DISTINCT ?r WHERE { ${divisions} ${shape('r')} ${inBoxes(boxes)} } }`;
  const [ways, links] = await Promise.all([
    ask(`SELECT ?n ?w ?sea WHERE { { SELECT DISTINCT ?n WHERE { ${near} ${member} } } ${shape('n')} ${inBoxes(boxes)}
        OPTIONAL { ?n key:maritime ?sea } }`, run),
    ask(`SELECT DISTINCT ?n ?r WHERE { ${near} ${member} }`, run),
  ]);
  const sides = new Map();
  for (const [n, r] of links) sides.set(n, [...(sides.get(n) ?? []), r]);
  return { ways: ways.map(([id, w, sea]) => ({ id, parts: readShape(w).parts, sea: sea === 'yes' })), sides };
}

const road = '?s key:highway ?h . ?s a osm:way .';
/** Named streets. */
export const streets = (boxes, run) => shapes(`${road} ?s key:name ?named .`, boxes, [], run);
/** The pieces of every street with one name. */
export async function street(name, boxes, run) {
  const text = `"${name.replace(/["\\]/g, '\\$&')}"`;
  return (await ask(`SELECT DISTINCT ?s ?w WHERE { ?s key:name ${text} . ${road} ${shape('s')} ${inBoxes(boxes)} }`, run)).map(([, w]) => readShape(w).parts[0]);
}
