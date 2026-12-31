/* global L */
import { capFor, zoneStatus, toVec, distanceM, EARTH_M } from './geo.js';
import { RADAR, THERMOMETER, ZONE, QUESTIONS, SIDES, toMetres, fromMetres, formatDistance, formatHeight, fromUnit } from './rules.js';
import * as T from './transit.js';
import * as S from './sources.js';
import { insideTest, inRing, boundsOf, boxRing, areaKm2, coverBoxes, boxesCover } from './area.js';
import { searchPlaces, placeArea, levelArea } from './places.js';
import { AreaEditor } from './editor.js';
import { addBasemap } from './basemap.js';
import { InPlayLayer, isPlaced } from './layer.js';
import { loadState, saveState, loadTransit as loadSaved, saveTransit } from './store.js';
import { $, el } from './dom.js';
import * as C from './compare.js';
import { CATEGORIES } from './categories.js';
import { renderChooser, updateChooser, closeChooser, describe } from './chooser.js';
import { renderSolver } from './solver.js';

const { TYPES } = T;
const state = loadState({
  step: 'area',
  area: null,        // { name, kind, rings, original, levels, current }
  types: Object.fromEntries(Object.entries(TYPES).map(([k, t]) => [k, t.on])),
  disabled: [],      // stations left out of the game in step 2
  size: 'M', units: 'mi', zoneM: toMetres(0.25, 'mi'), showZones: false, showLines: true,
  questions: [], draft: null, view: null,
  ruledOut: [],      // stations ruled out by hand
  ruledOutAfter: {}, // station id -> the last question asked before that
  counts: {},        // house rules: category -> { place id: ticked } where that was changed
  levels: {},        // 1 to 4 -> the OpenStreetMap level chosen for that division
  outside: false,    // whether places beyond the border count
  minHigh: null,     // metres. Lower mountains do not count
  minSize: fromUnit('size', 50, 'mi'), // square metres. Smaller lakes and bays do not count
  solveAt: null,     // where questions were last ranked from
});
// Raise this when stations are sorted differently, so that saved ones load again.
const DATA_VERSION = 5;
let transit = null;  // { boxes, areaKey, regions, near, done: {...}, stations, busStops, lines, ways, brt, busCount }
let inArea = [];     // every loaded station inside the border
let stations = [];   // those of the enabled types: { ...station, vec, marker, status }
let me = null;       // latest GPS fix: { pos, accuracy }

const NAMES = { yes: 'Yes', no: 'No', hotter: 'Hotter', colder: 'Colder', closer: 'Closer', further: 'Further' };
const fmt = (m) => formatDistance(m, state.units);

/* ---------- Map ---------- */

const map = L.map('map', { zoomControl: false, worldCopyJump: true, maxZoom: 19, minZoom: 2 });
if (state.view) map.setView(state.view.center, state.view.zoom); else map.setView([39.5, -98.35], 4);
map.attributionControl.setPrefix(false);
for (const [name, z] of [['inplay', 350], ['lines', 360], ['area', 420], ['stations', 450], ['handles', 620]]) map.createPane(name).style.zIndex = z;
addBasemap(map);
let scale = null;
function renderScale() {
  scale?.remove();
  scale = L.control.scale({ position: 'bottomleft', imperial: state.units === 'mi', metric: state.units === 'km' }).addTo(map);
}
renderScale();

const inPlay = new InPlayLayer().addTo(map);
const lineRenderer = L.canvas({ pane: 'lines', padding: 0.3 });
const stationRenderer = L.canvas({ pane: 'stations', padding: 0.3, tolerance: 8 });
const lineLayer = L.layerGroup(), stationLayer = L.layerGroup().addTo(map), placeLayer = L.layerGroup().addTo(map), pinLayer = L.layerGroup().addTo(map);

const playing = () => state.step === 'play';
const wrap = (latlng) => { const p = latlng.wrap(); return [p.lat, p.lng]; };

map.on('click', (e) => { if (playing() && state.draft) placePin(wrap(e.latlng)); });
// Right-click on desktop, long-press on touch.
map.on('contextmenu', (e) => {
  if (!playing()) return;
  const pos = wrap(e.latlng);
  if (state.draft) { placePin(pos); return; }
  const act = (textContent, go) => el('button', { type: 'button', textContent, onclick: () => { map.closePopup(); go(); } });
  L.popup({ minWidth: 200 }).setLatLng(e.latlng).setContent(el('div', { className: 'station-card' }, el('div', { className: 'acts' },
    act('Solve from here', () => startSolve(pos)),
    ...Object.entries(QUESTIONS).map(([type, { name }]) => act(type === 'thermometer' ? 'Thermometer starts here' : `${name} from here`, () => startDraft(type, pos)))))).openOn(map);
});
map.on('moveend', () => {
  const c = map.getCenter();
  state.view = { center: [c.lat, c.lng], zoom: map.getZoom() };
  saveState(state);
});
map.on('zoomend', () => stations.forEach(styleStation));
new ResizeObserver(() => map.invalidateSize({ pan: false })).observe($('#map'));

/* ---------- What is still in play ---------- */

/** What a list of [question, answer] pairs demands: `caps` and `fields` of the hider's spot, `tests` of the station. */
function limitsOf(pairs) {
  const out = { caps: [], fields: [], tests: [] };
  for (const [q, answer] of pairs) {
    if (!answer) continue;
    if (C.isCompare(q)) {
      const { field, test } = C.solve(q), first = answer === QUESTIONS[q.type].answers[0];
      if (test) out.tests.push(first ? test : (s) => !test(s));
      if (field) out.fields.push(first ? field : { rough: field.rough, at: (v) => -field.at(v), range: (v, rad) => field.range(v, rad).map((x) => -x).reverse() });
    } else if (isPlaced(q)) {
      const cap = capFor(q, answer);
      if (cap) out.caps.push(cap);
    }
  }
  return out;
}
const answers = (questions) => questions.map((q) => [q, q.answer]);
const statusOf = (s, { caps, fields, tests }) => (tests.every((ok) => ok(s)) ? zoneStatus(s.vec, zoneRad(), caps, fields) : 'out');
/** Whether a question has all it needs to be answered. */
const ready = (q) => { if (!C.isCompare(q)) return isPlaced(q); const s = C.solve(q); return !!(s.field || s.test); };
/** Whether the open form is the ranking of questions rather than a question. */
const solving = (d) => d?.type === 'solve';
/** Place in the list of the saved question that is open, or -1. */
const openIndex = () => (state.draft?.id ? state.questions.findIndex((q) => q.id === state.draft.id) : -1);
/** Opening a saved question turns the map back to when it was asked, so later ones do not count. */
const earlier = () => { const i = openIndex(); return i < 0 ? state.questions : state.questions.slice(0, i); };
function ruledOutByHand() {
  const i = openIndex();
  return i < 0 ? state.ruledOut
    : state.ruledOut.filter((id) => state.questions.findIndex((q) => q.id === state.ruledOutAfter[id]) < i);
}
const zoneRad = () => state.zoneM / EARTH_M;

function countWith(pairs, byHand = ruledOutByHand()) {
  const limits = limitsOf(pairs), out = new Set(byHand);
  return stations.reduce((n, s) => n + (!out.has(s.id) && statusOf(s, limits) !== 'out'), 0);
}

const zoneMargin = () => state.zoneM * 1.05 + 100;
/** Outlines of the Matching and Measuring questions that the map is to show. */
function regionsOf(questions) {
  const out = new Map(), byHand = new Set(ruledOutByHand());
  let left = stations.filter((s) => !byHand.has(s.id)); // those that fit the answers about stations so far
  for (const q of questions) {
    if (!q || !C.isCompare(q)) continue;
    if (C.aboutStations(q)) {
      const { test } = C.solve(q), land = C.landOf(q, zoneMargin());
      // Hiding zones, when shown, go by the station alone: they may reach into the other half.
      const halves = state.showZones ? C.zonesOf(q, left, state.zoneM, zoneMargin()) : land && [land, land];
      if (halves) out.set(q, [...halves, land]);
      if (test && q.answer) left = left.filter((s) => test(s) === (q.answer === 'yes'));
    } else {
      const rings = C.outlineOf(q, zoneMargin(), dragging && q === state.draft);
      if (rings) out.set(q, [rings, rings]);
    }
  }
  return out;
}

let dragging = false; // a pin is being dragged, so draw quickly rather than finely
let queued = false;
/** Recomputes and repaints everything that depends on the game, once per frame. */
function refresh() {
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => {
    queued = false;
    if (playing()) for (const q of state.questions) if (C.isCompare(q)) C.prepare(q, false, () => news(q));
    const before0 = playing() ? answers(earlier()) : [], limits = limitsOf(before0), d = playing() ? state.draft : null;
    const after = d?.answer && ready(d) ? limitsOf([...before0, [d, d.answer]]) : null;
    // For questions about the station itself, color the stations by answer too.
    const sides = d && !d.answer && C.isCompare(d) ? C.solve(d).test : null;
    const out = new Set(playing() ? ruledOutByHand() : state.disabled);
    let left = 0, before = 0;
    for (const s of stations) {
      const was = out.has(s.id) ? 'out' : statusOf(s, limits);
      const status = was === 'out' || !after ? was : statusOf(s, after), side = sides && status !== 'out' ? (sides(s) ? 0 : 1) : null;
      const cut = status !== was && status === 'out' ? state.draft.type : null; // ruled out by the open question
      if (was !== 'out') before++;
      if (status !== 'out') left++;
      if (status !== s.status || cut !== s.cut || side !== s.side) { Object.assign(s, { status, cut, side }); styleStation(s); }
    }
    inPlay.setData({
      questions: playing() ? earlier() : [], draft: solving(d) ? null : d, zoneM: state.zoneM, regions: playing() ? regionsOf([...earlier(), d]) : new Map(),
      zones: state.showZones && stations.length ? stations.filter((s) => s.status !== 'out' || s.cut).map((s) => s.pos) : null,
      area: state.area?.rings ?? null, border: state.step !== 'area',
    });
    const at = playing() ? openIndex() : -1;
    // The tab keeps showing how the game stands now, even while looking back.
    renderSteps(at < 0 ? left : countWith(answers(state.questions.map((q, i) => (i === at ? state.draft : q))), state.ruledOut));
    if (playing()) {
      $('#count').replaceChildren(el('b', { textContent: left.toLocaleString() }), ` of ${stations.length.toLocaleString()} stations ` +
        (at < 0 ? 'in play' : `${after ? 'after' : 'before'} question ${at + 1}`));
      renderImpact(at, before, before - left);
      const none = stations.length > 0 && !left;
      $('#warning').hidden = !none;
      $('#warning').textContent = none ? 'No station fits every answer. Check the pins and answers below.' : '';
      updatePreview();
    }
    saveState(state);
  });
}

/** Says what the open question did when it was asked. */
function renderImpact(at, before, cut) {
  const note = $('#impact');
  if (!note) return;
  const { type, answer } = state.draft, later = state.questions.length - at - 1;
  note.textContent = (answer
    ? `Ruled out ${cut.toLocaleString()} of the ${before.toLocaleString()} stations left at the time, shown in ${{ radar: 'purple', thermometer: 'red', matching: 'pink', measuring: 'olive green' }[type]}.`
    : `${before.toLocaleString()} stations were left when this was asked.`) +
    (later ? ` ${later === 1 ? 'The later question is' : `The ${later} later questions are`} hidden while this is open.` : '');
}

/** Something a saved question was waiting for has loaded or failed. */
function news(q) {
  if (state.draft?.id === q.id) return; // the open form hears of it too
  renderLog();
  if (state.draft?.id) $('#log').children[openIndex()]?.append(composer);
  refresh();
}

function styleStation(s) {
  const z = map.getZoom(), base = z < 8 ? 2 : z < 10 ? 3 : z < 12 ? 4 : z < 14 ? 5.5 : 7.5;
  const out = s.status === 'out';
  // While choosing stations, dots match the colours in the list. In play, white
  // means the whole zone is possible and yellow only part of it.
  const type = Object.keys(TYPES).find((t) => state.types[t] && s.types.includes(t));
  const fill = !playing() ? TYPES[type]?.colour : s.side != null ? SIDES[s.side] : s.status === 'partial' ? '#ffd43b' : '#fff';
  s.marker.setRadius(out && !s.cut ? Math.max(2.5, base * 0.65) : base);
  s.marker.setStyle(s.cut ? { color: '#fff', weight: z < 10 ? 1 : 1.5, fillColor: QUESTIONS[s.cut].colour, fillOpacity: 1 } : out
    ? { color: '#fff', weight: 1, fillColor: '#5a6676', fillOpacity: 0.8 }
    : { color: playing() ? '#1a2433' : '#fff', weight: z < 10 ? 1 : z < 12 ? 1.5 : 2.5, fillColor: fill, fillOpacity: 1 });
}

/* ---------- Steps ---------- */

const loaded = () => !!transit?.done.stations;

function goTo(step) {
  if (step !== 'area' && !state.area) step = 'area';
  if (step === 'play' && !loaded()) step = 'stations';
  const leavingArea = state.step === 'area' && step !== 'area';
  state.step = step;
  document.body.dataset.step = step;
  map.closePopup();
  $('#toast').hidden = true;
  setCollapsed(false);
  $('#panel-body').scrollTop = 0;
  if (step === 'area') { load?.abort(); renderArea(); } else editor.close();
  if (leavingArea) loadTransit(true);
  showTransit();
  renderDraft();
}

function renderSteps(left) {
  const label = (step, text) => { $(`[data-goto=${step}] span`).textContent = text; };
  label('stations', loaded() && state.step !== 'area' && !playing() ? `Stations (${left.toLocaleString()})` : 'Stations');
  label('play', playing() ? `${left.toLocaleString()} left` : 'Play');
  $('[data-goto=stations]').disabled = !state.area;
  $('[data-goto=play]').disabled = !loaded() || !stations.length;
  document.querySelectorAll('[data-goto]').forEach((b) => {
    if (b.dataset.goto === state.step) b.setAttribute('aria-current', 'step'); else b.removeAttribute('aria-current');
  });
  $('#start').disabled = !loaded() || !left;
  $('#start').textContent = loaded() && left ? `Start with ${left.toLocaleString()} station${left === 1 ? '' : 's'}` : 'Start game';
}
document.querySelectorAll('[data-goto]').forEach((b) => { b.onclick = () => goTo(b.dataset.goto); });
$('#area-done').onclick = () => goTo('stations');
$('#start').onclick = () => goTo('play');

/* ---------- Step 1: the play area ---------- */

const editor = new AreaEditor(map, (rings) => {
  state.area.rings = rings;
  renderAreaTools();
  refresh();
});

function setArea(area, levels) {
  state.area = { name: area.name, kind: area.kind, current: area.id, exact: area.exact, at: area.at, rings: area.rings, original: area.rings, levels };
  state.disabled = [];
  renderArea();
  map.invalidateSize({ pan: false }); // the panel may just have grown
  fitArea();
  refresh();
}

function fitArea() {
  // Far-off islands would zoom the map out too much, so frame the part with the
  // place's own centre in it. (Tokyo's largest part is a stretch of open sea.)
  const { at, rings } = state.area, parts = rings.filter((r) => !r.hole);
  const main = (at && parts.find((r) => inRing(r.pts, at))) ?? parts.sort((a, b) => areaKm2([b]) - areaKm2([a]))[0];
  const b = boundsOf(main.pts);
  map.fitBounds([[b.s, b.w], [b.n, b.e]], { padding: [24, 24] });
}

const areaText = (rings) => {
  const v = areaKm2(rings) / (state.units === 'mi' ? 2.589988 : 1);
  return `${v < 10 ? v.toFixed(1) : Math.round(v).toLocaleString()} sq ${state.units}`;
};

function renderArea() {
  const a = state.area;
  if (a) editor.open(a.rings);
  $('#box').hidden = !!a;
  renderAreaTools();
}

function renderAreaTools() {
  const a = state.area;
  $('#area-tools').hidden = !a;
  $('#area-done').disabled = !a?.rings.length;
  $('#area-title').textContent = a ? a.name : 'Where are you playing?';
  $('#find-text').placeholder = a ? 'Search for another place' : 'City, county, state or country';
  if (!a) return;
  areaSay(`${a.kind}, ${areaText(a.rings)}.${a.exact === false ? ' No official border was found, so here is a box to adjust.' : ''}`);
  $('#huge').hidden = spanKm(coverBoxes(a.rings)) <= SAFE_KM;
  const parts = a.rings.filter((r) => !r.hole).length, gaps = a.rings.length - parts;
  $('#parts').hidden = parts < 2 && !gaps;
  $('#parts').textContent = parts > 1 ? `This place has ${parts} separate parts. Tap one on the map to remove it or keep only that part.`
    : `There ${gaps === 1 ? 'is a gap' : `are ${gaps} gaps`} inside the border. Tap a gap to include it.`;
  $('#undo').disabled = !editor.past.length;
  $('#original').disabled = a.rings === a.original;
  $('#levels').hidden = a.levels.length < 2;
  $('#levels').replaceChildren(...a.levels.map((l) => el('button', {
    type: 'button', 'aria-pressed': l.name === a.name && l.kind === a.kind, title: l.kind, onclick: () => pickLevel(l),
  }, l.name, ' ', el('small', { textContent: l.kind.toLowerCase() }))));
}

function areaSay(text, bad = false) {
  $('#area-status').textContent = text;
  $('#area-status').classList.toggle('short', bad);
}

let finding = null;
/** Runs one place lookup at a time; a newer one cancels the older. */
async function find(message, work) {
  finding?.abort();
  const mine = finding = new AbortController();
  if (message) areaSay(message);
  try {
    return await work(mine.signal);
  } catch (err) {
    if (mine.signal.aborted) return undefined;
    console.warn(err);
    areaSay('Could not reach the place search. Check your connection and try again.', true);
    return undefined;
  }
}

async function pickPlace(place) {
  hideSuggestions();
  $('#find-text').value = '';
  $('#find-text').blur();
  const area = await find(`Getting the border of ${place.name}…`, (signal) => placeArea(place, signal));
  if (area) setArea(area, area.levels);
}

async function pickLevel(level) {
  const { levels } = state.area;
  if (level.name === state.area.name && level.kind === state.area.kind) return;
  const area = await find(`Getting the border of ${level.name}…`, (signal) =>
    (level.zoom ? levelArea(level, signal) : placeArea({ ...level, extent: null }, signal)));
  if (area) setArea({ ...area, name: level.name, kind: level.kind }, levels);
}

const suggestions = $('#suggestions');
let results = [], typing;
function hideSuggestions() { suggestions.hidden = true; results = []; clearTimeout(typing); }

async function suggest(text) {
  const found = await find('', (signal) => searchPlaces(text, signal));
  if (!found) { hideSuggestions(); return; }
  results = found;
  suggestions.hidden = false;
  suggestions.replaceChildren(...(found.length ? found.map((p) => el('li', {}, el('button', { type: 'button', onclick: () => pickPlace(p) },
    el('span', { textContent: p.name }), el('small', { textContent: [p.kind, p.detail].filter(Boolean).join(' in ') }))))
    : [el('li', {}, el('p', { textContent: `Nothing found for “${text}”.` }))]));
}

$('#find-text').oninput = (e) => {
  clearTimeout(typing);
  const text = e.target.value.trim();
  if (text.length < 2) { hideSuggestions(); return; }
  typing = setTimeout(() => suggest(text), 300);
};
$('#find').onsubmit = async (e) => {
  e.preventDefault();
  clearTimeout(typing);
  const text = $('#find-text').value.trim();
  if (!text) return;
  if (!results.length) await suggest(text);
  if (results.length) pickPlace(results[0]);
};
$('#find').onkeydown = (e) => {
  if (e.key === 'Escape') hideSuggestions();
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  e.preventDefault();
  const stops = [$('#find-text'), ...suggestions.querySelectorAll('button')];
  stops[Math.max(0, Math.min(stops.length - 1, stops.indexOf(document.activeElement) + (e.key === 'ArrowDown' ? 1 : -1)))].focus();
};
$('#undo').onclick = () => editor.undo();
$('#original').onclick = () => editor.commit(state.area.original);
$('#box').onclick = () => {
  const b = map.getBounds().pad(-0.15);
  if (map.getZoom() < 5) { areaSay('Zoom in to your game area first.', true); return; }
  const rings = [boxRing({ s: b.getSouth(), w: b.getWest(), n: b.getNorth(), e: b.getEast() })];
  setArea({ id: 'box', name: 'Custom area', kind: 'Box', rings, exact: true }, []);
};

/* ---------- Step 2: loading ---------- */

const spanKm = (boxes) => Math.max(...boxes.map((b) => distanceM([b.s, b.w], [b.n, b.e]))) / 1000;
// Every track or bus stop in a large country is too much to download and draw.
const LINES_MAX_KM = 700, BUS_MAX_KM = 500, SAFE_KM = 2500;
const fits = (km, most) => km <= most || !!transit?.regions; // the limits are the live servers', not those of the prepared files

let load = null;      // AbortController of the running load
let progress = null;  // { text } while loading
let trouble = null;   // { text } after a failure

const sameFiles = (a, b) => JSON.stringify((a ?? []).map((r) => [r.id, r.date])) === JSON.stringify((b ?? []).map((r) => [r.id, r.date]));

/** Loads what is still missing. `fresh` is for a play area just settled: it may need other map files, or newer ones. */
async function loadTransit(fresh = false) {
  load?.abort();
  const mine = load = new AbortController(), { signal } = mine;
  const { rings } = state.area, boxes = coverBoxes(rings), areaKey = JSON.stringify(rings);
  let regions = transit?.regions ?? null, near = transit?.near ?? null;
  if (fresh || !transit) {
    progress = { text: 'Looking for map files…' };
    renderLoad();
    // Offline, go on with the files there are.
    try {
      regions = await S.choose(rings);
      near = await S.around(rings, regions);
    } catch (err) {
      console.warn(err);
      if (transit?.areaKey !== areaKey) regions = near = null;
    }
    if (signal.aborted) return;
  }
  if (!transit || !boxesCover(transit.boxes, boxes) || !sameFiles(transit.regions, regions)) {
    transit = { version: DATA_VERSION, boxes, regions, done: {}, stations: [], busStops: [], lines: [], ways: [], brt: [], busCount: 0 };
  } else if (transit.areaKey !== areaKey) transit.done.bus = false; // the stop count depends on the border
  S.use(regions, near);
  transit.areaKey = areaKey;
  transit.near = near;
  if (fresh && transit.done.stations) saveTransit(transit);
  const km = spanKm(transit.boxes), { done } = transit, data = transit;
  const part = async (name, text, work) => {
    if (done[name]) return;
    progress = { text };
    renderLoad();
    await work({ signal, note: (note) => { progress = { text: note }; renderLoad(); } });
    signal.throwIfAborted();
    done[name] = true;
    saveTransit(data);
    showTransit();
  };
  trouble = null;
  let doing = 'stations';
  try {
    const files = regions && `Downloading the map of ${regions.map((r) => r.name).join(', ')} (${S.megabytes(regions).toFixed(1)} MB)…`;
    await part('stations', files ?? `Finding stations in ${state.area.name}…`, async (run) => {
      data.base = await S.stations(data.boxes, run);
      const found = T.parseStations(data.base);
      Object.assign(data, { ...found, stations: await T.makeReadable(found.stations) });
    });
    doing = 'routes, so some stations may be listed under the wrong type';
    await part('routes', 'Sorting stations by the routes that serve them…', async (run) => {
      const routes = await S.routes(data.boxes, run);
      const found = T.parseStations(data.base, routes);
      Object.assign(data, { ...found, stations: await T.makeReadable(found.stations), ways: T.lineWays(routes) });
      delete data.base; // only needed to sort the stations again
      done.bus = false; // BRT stops were not part of this
    });
    doing = 'bus rapid transit and bus stops';
    if (fits(km, BUS_MAX_KM)) {
      await part('bus', 'Looking for bus rapid transit and bus stops…', async (run) => {
        const { stops, lines, busCount } = T.parseBus(await S.bus(data.boxes, rings, run));
        Object.assign(data, { stations: await T.makeReadable(T.addBrt(data.stations, stops)), brt: lines, busCount });
      });
    }
    if (state.types.bus && !done.busStops) { doing = 'bus stops'; await loadBusStops(part, data); }
    doing = 'transit lines';
    if (fits(km, LINES_MAX_KM)) {
      await part('lines', 'Drawing transit lines…', async (run) => {
        data.lines = [...data.lines.filter((l) => l.type === 'gondola' || l.type === 'ferry'),
          ...await S.lines(data.boxes, [...data.ways, ...data.brt], run)];
      });
    }
    if (regions) await S.fetchAll({ signal }); // so that questions work without a connection
  } catch (err) {
    if (signal.aborted) return;
    console.warn(err);
    trouble = { text: `Could not load ${doing}: ${err.message}.` };
  }
  if (load !== mine) return;
  load = null; progress = null; renderLoad(); showTransit();
  if (regions) S.fetchNear(); // for places just outside the play area; nothing waits for it
}

const loadBusStops = (part, data) => part('busStops', `Loading ${data.busCount.toLocaleString()} bus stops…`, async (run) => {
  data.busStops = await T.makeReadable(T.parseBusStops(await S.busStops(data.boxes, run)));
});

function renderLoad() {
  const box = $('#load-status'), empty = loaded() && !load && !inArea.length, km = transit ? spanKm(transit.boxes) : 0;
  const limits = !loaded() || fits(km, BUS_MAX_KM) ? '' : km <= LINES_MAX_KM ? 'BRT and bus stops are only offered for smaller areas.'
    : 'BRT, bus stops and line drawings are only offered for smaller areas.';
  box.replaceChildren(...[
    progress && el('p', { className: 'busy' }, progress.text),
    trouble && el('p', { className: 'bad' }, trouble.text, el('button', { type: 'button', textContent: 'Try again', onclick: () => loadTransit() })),
    limits && el('p', { textContent: limits }),
    empty && el('p', { textContent: 'No stations were found in this area. Go back and make it larger.' }),
  ].filter(Boolean));
}

/* ---------- Step 2: choosing station types ---------- */

function renderTypes() {
  const tally = {}, nets = {};
  for (const s of inArea) {
    for (const t of s.types) {
      tally[t] = (tally[t] ?? 0) + 1;
      nets[t] ??= new Map();
      // Routes say which network serves each type; a station's own tag does not.
      const names = s.nets[t] ?? (s.types.length === 1 ? s.networks : []);
      for (const n of names) nets[t].set(n, (nets[t].get(n) ?? 0) + 1);
    }
  }
  if (transit && !transit.done.busStops && transit.busCount) tally.bus = transit.busCount;
  const focus = document.activeElement?.dataset?.type;
  $('#types').replaceChildren(...Object.entries(TYPES).filter(([k]) => tally[k]).map(([k, t]) => {
    const names = [...(nets[k] ?? [])].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([n]) => n).join(', ');
    const input = el('input', { type: 'checkbox', checked: !!state.types[k], onchange: () => {
      state.types[k] = input.checked;
      if (k === 'bus' && input.checked && !transit.done.busStops && !load) loadTransit();
      showTransit();
    } });
    input.dataset.type = k;
    const swatch = el('span', { className: 'swatch' });
    swatch.style.background = t.colour;
    const rough = k === 'bus' && !transit.done.busStops;
    return el('label', { className: 'switch' }, input, el('i'), swatch,
      el('span', { className: 'name' }, t.label, names && el('small', { textContent: names, title: names })),
      el('output', { textContent: `${rough ? 'about ' : ''}${tally[k].toLocaleString()}` }));
  }));
  if (focus) $(`[data-type=${focus}]`)?.focus();

  const off = stations.filter((s) => state.disabled.includes(s.id)).length, tip = $('#manual');
  tip.replaceChildren();
  if (!stations.length) return;
  tip.append(off ? `${off} station${off === 1 ? '' : 's'} turned off by hand. ` : 'Tap any station on the map to turn it off.');
  if (off) tip.append(el('button', { type: 'button', className: 'link', textContent: 'Turn all back on', onclick: () => { state.disabled = []; renderTypes(); refresh(); } }));
}

function toggleStation(s) {
  const off = state.disabled.includes(s.id);
  state.disabled = off ? state.disabled.filter((id) => id !== s.id) : [...state.disabled, s.id];
  renderTypes();
  refresh();
  toast(`${s.name} turned ${off ? 'on' : 'off'}`, () => toggleStation(s));
}

/* ---------- Stations and lines on the map ---------- */

function showTransit() {
  stationLayer.clearLayers(); lineLayer.clearLayers();
  stations = [];
  const hidden = state.step === 'area' || !state.area || !transit;
  if (hidden) inArea = [];
  else {
    const inside = insideTest(state.area.rings);
    inArea = [...transit.stations, ...transit.busStops].filter((s) => inside(s.pos));
    const byColour = new Map(); // one shape per colour keeps panning fast
    for (const l of transit.lines) {
      if (!state.types[l.type]) continue;
      const colour = l.colour && CSS.supports('color', l.colour) ? l.colour : TYPES[l.type].colour;
      if (!byColour.has(colour)) byColour.set(colour, []);
      for (const p of l.parts) byColour.get(colour).push(p);
    }
    for (const [colour, parts] of byColour) {
      L.polyline(parts, { renderer: lineRenderer, color: colour, weight: 3, opacity: 0.85, interactive: false }).addTo(lineLayer);
    }
    const off = new Set(state.disabled);
    for (const raw of inArea) {
      if (!raw.types.some((t) => state.types[t]) || (playing() && off.has(raw.id))) continue;
      const s = { ...raw, vec: Object.assign(toVec(raw.pos), { keep: true }), status: null, cut: null, side: null };
      s.marker = L.circleMarker(s.pos, { renderer: stationRenderer, bubblingMouseEvents: false })
        .bindTooltip(() => el('span', { textContent: s.name }), { direction: 'top', offset: [0, -6] })
        .on('click', () => {
          if (!playing()) toggleStation(s);
          else if (state.draft) placePin(s.pos);
          else openStation(s);
        })
        .addTo(stationLayer);
      stations.push(s);
    }
  }
  C.setGame(state.area?.rings ?? null, stations, hidden ? [] : transit.lines.filter((l) => state.types[l.type]).flatMap((l) => l.parts),
    [...(transit?.regions ?? []), ...(transit?.near?.regions ?? [])].filter((r) => r.date).map((r) => r.id + r.date).join());
  if (state.showLines) lineLayer.addTo(map); else lineLayer.remove();
  if (state.step === 'stations') { renderTypes(); renderLoad(); }
  refresh();
}

function openStation(s) {
  const manual = state.ruledOut.includes(s.id);
  const status = manual ? 'You ruled this station out.'
    : { full: 'In play.', partial: 'In play, but only part of its zone.', out: 'Ruled out by your questions.' }[s.status];
  const card = el('div', { className: 'station-card' },
    el('h3', { textContent: s.name }),
    s.local && el('p', { textContent: s.local }), // for matching signs on the street
    el('p', {}, el('small', { textContent: `${s.types.map((t) => TYPES[t].label).join(', ')}. ${status}` })),
    s.lines.length > 0 && el('p', { className: 'lines' }, ...s.lines.slice(0, 14).map(({ label, colour }) => {
      const dot = el('i');
      if (colour) dot.style.background = colour;
      return el('span', {}, dot, label);
    }), s.lines.length > 14 && `and ${s.lines.length - 14} more`),
    el('div', { className: 'acts' },
      el('button', { type: 'button', textContent: 'Radar from here', onclick: () => { map.closePopup(); startDraft('radar', s.pos); } }),
      el('button', { type: 'button', textContent: manual ? 'Put back in play' : 'Rule out by hand', onclick: () => {
        map.closePopup();
        state.ruledOut = manual ? state.ruledOut.filter((id) => id !== s.id) : [...state.ruledOut, s.id];
        state.ruledOutAfter = { ...state.ruledOutAfter, [s.id]: state.questions.at(-1)?.id };
        refresh();
      } })));
  L.popup({ minWidth: 200, maxWidth: 260 }).setLatLng(s.pos).setContent(card).openOn(map);
}

/* ---------- Asking a question ---------- */

function startDraft(type, pos) {
  const preset = (type === 'radar' ? RADAR[2] : THERMOMETER[0])[state.units];
  state.draft = C.isCompare({ type }) ? { type, category: null, center: null, outside: state.outside, answer: null, slot: 'center' } : type === 'radar'
    ? { type, center: null, radiusM: toMetres(preset, state.units), answer: null, slot: 'center' }
    : { type, a: null, b: null, minM: toMetres(preset, state.units), answer: null, slot: 'a' };
  setCollapsed(false);
  if (pos) placePin(pos); else renderDraft();
  $('#panel-body').scrollTop = 0;
}

/** Opens the ranking of the questions still to be asked. It is a draft too, so that its pin works the same way. */
function startSolve(pos) {
  state.draft = { type: 'solve', center: pos ?? me?.pos ?? state.solveAt, slot: 'center' };
  setCollapsed(false);
  renderDraft();
  $('#panel-body').scrollTop = 0;
}

function editQuestion(q) {
  state.draft = { ...q, slot: q.type === 'thermometer' ? 'b' : 'center' };
  setCollapsed(false);
  renderDraft();
  // Scroll no more than needed to show that the row opened, so it can be tapped again.
  composer.firstElementChild.scrollIntoView({ block: 'nearest' });
  $('#log').children[openIndex()].querySelector('.open').focus({ preventScroll: true });
  const box = q.type === 'radar' ? L.latLng(q.center).toBounds(q.radiusM * 2)
    : L.latLngBounds(q.type === 'thermometer' ? [q.a, q.b] : [q.center, C.solve(q).near?.at ?? q.center]);
  if (!map.getBounds().contains(box)) map.fitBounds(box, { padding: [40, 40], maxZoom: Math.max(12, map.getZoom()) });
}

/** Closes the open question from its row in the list. Changes can be brought back. */
function deselect(q, i) {
  const { slot, ...now } = state.draft, before = state.draft;
  state.draft = null;
  renderDraft();
  $('#log').children[i].querySelector('.open').focus({ preventScroll: true });
  if (JSON.stringify(now) !== JSON.stringify(q)) toast('Changes not saved', () => { state.draft = before; renderDraft(); });
}

function placePin(pos) {
  const d = state.draft;
  d[d.slot] = pos;
  if (d.category === 'letters') delete d.letters;
  if (d.category === 'sealevel') delete d.altitude;
  if (d.slot === 'a' && !d.b) d.slot = 'b';
  renderDraft();
}

function finishDraft(answer) {
  const { slot, back, ...q } = state.draft;
  q.answer = answer;
  if (q.outside === false) delete q.outside;
  const at = state.questions.findIndex((x) => x.id === q.id);
  if (at >= 0) state.questions[at] = q;
  else state.questions.push({ ...q, id: `${Date.now().toString(36)}${state.questions.length}` });
  state.draft = null;
  renderDraft();
}

const composer = $('#composer');
/** `again` retries places that failed to load. */
function renderDraft({ again = false } = {}) {
  const d = playing() ? state.draft : null, box = composer, at = openIndex(), compare = !!d && C.isCompare(d);
  if (compare) {
    C.settle(d, state);
    C.prepare(d, true, () => { if (state.draft === d) renderDraft(); }, again);
  }
  $('#ask').hidden = !!d && at < 0;
  box.hidden = !d;
  map.getContainer().classList.toggle('placing', playing() && !!d);
  closeChooser();
  placeLayer.clearLayers();
  renderPins();
  renderLog();
  // A saved question opens under its own row, so the row stays put for closing it.
  if (at < 0) $('#ask').after(box); else $('#log').children[at].append(box);
  renderHint();
  refresh();
  if (!d) { box.replaceChildren(); return; }

  const slot = (key, cls, label) => el('div', { className: 'slot' },
    el('button', { type: 'button', 'aria-pressed': d.slot === key, onclick: () => { d.slot = key; renderDraft(); } },
      el('span', { className: `dot ${cls}` }), el('span', {}, label, el('br'),
        el('small', { textContent: d[key] ? 'Placed. Drag to adjust.' : 'Not placed yet' }))),
    el('button', { type: 'button', textContent: 'Use GPS', onclick: () => useGps(key) }));
  const quit = (textContent, to = null) => el('button', { type: 'button', className: 'quiet', textContent, onclick: () => { state.draft = to; renderDraft(); } });
  if (solving(d)) {
    state.solveAt = d.center;
    box.replaceChildren(el('header', {}, el('h2', { textContent: 'Best questions to ask next' }), quit('Close')),
      slot('center', d.type, 'Seekers'), ...renderSolver(d, solverContext(again)));
    return;
  }

  const radar = d.type === 'radar', field = radar ? 'radiusM' : 'minM';
  const presets = (radar ? RADAR : THERMOMETER.filter((p) => p.sizes.includes(state.size)))
    .map((p) => toMetres(p[state.units], state.units));
  const isPreset = presets.some((m) => Math.abs(m - d[field]) < 0.5);
  const setDistance = (m) => { d[field] = m; };

  const chips = !compare && el('div', { className: 'chips' }, ...presets.map((m) => el('button', {
    type: 'button', textContent: fmt(m), 'aria-pressed': Math.abs(m - d[field]) < 0.5,
    onclick: () => { setDistance(m); renderDraft(); },
  })));
  if (radar) {
    const input = el('input', {
      type: 'number', min: 0, step: 'any', inputMode: 'decimal', placeholder: 'Choose',
      value: isPreset || !d.radiusM ? '' : Number(fromMetres(d.radiusM, state.units).toFixed(3)),
      'aria-label': `Other distance in ${state.units}`,
      oninput: () => {
        setDistance(toMetres(Math.max(0, Number(input.value) || 0), state.units));
        chips.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', 'false'));
        refresh();
      },
    });
    chips.append(el('label', {}, input, state.units));
  }

  box.replaceChildren(
    el('header', {}, at < 0 ? el('h2', { textContent: compare ? `${QUESTIONS[d.type].name} question` : `New ${d.type}` }) : el('p', { className: 'note', id: 'impact' }),
      d.back ? quit('Back to list', { type: 'solve', center: d.center, slot: 'center' }) : quit('Cancel')),
    ...(d.type === 'thermometer' ? [slot('a', 'start', 'Start'), slot('b', 'end', 'End')] : [slot('center', d.type, 'Seekers')]),
    ...(compare ? renderChooser(d, chooserContext) : [chips, el('p', { className: 'note', id: 'travel', hidden: radar })]),
    el('div', { className: `answers${compare ? ' sides' : ''}` }, ...QUESTIONS[d.type].answers.map((a) => el('button', {
      type: 'button', className: a, disabled: true, 'aria-pressed': d.answer === a, onclick: () => finishDraft(a),
    }, NAMES[a], el('small')))),
    el('button', { type: 'button', className: 'quiet', id: 'later', disabled: true, textContent: 'Save without an answer', onclick: () => finishDraft(null) }),
  );
}

const chooserContext = {
  state, map, layer: placeLayer, renderer: stationRenderer, refresh, placePin, toast,
  changed: () => renderDraft(), retry: () => renderDraft({ again: true }),
};

/** What the ranking needs to know about the game as it stands. */
function solverContext(again) {
  const base = answers(state.questions), limits = limitsOf(base), out = new Set(state.ruledOut);
  return {
    state, limits, zoneRad: zoneRad(), again, renderDraft, toast,
    left: stations.filter((s) => !out.has(s.id) && statusOf(s, limits) !== 'out'),
    limitsOf: (q, answer) => limitsOf([[q, answer]]),
    /** How many of `left` an answer would keep. */
    keeps: (q, answer, left) => { const all = limitsOf([...base, [q, answer]]); return left.reduce((n, s) => n + (statusOf(s, all) !== 'out'), 0); },
    open: (q) => { state.draft = { ...q, slot: 'center', back: true }; renderDraft(); $('#panel-body').scrollTop = 0; },
  };
}

/** Live parts of the composer; runs on every pin drag, so it only edits text. */
function updatePreview() {
  const d = state.draft;
  if (!d || solving(d)) return;
  const compare = C.isCompare(d), can = compare ? updateChooser(d, chooserContext, dragging) && ready(d) : ready(d), base = answers(earlier());
  for (const a of QUESTIONS[d.type].answers) {
    const btn = $(`#composer .answers .${a}`);
    if (!btn) return;
    btn.disabled = !can;
    btn.querySelector('small').textContent = can && transit ? `keeps ${countWith([...base, [d, a]]).toLocaleString()}` : '';
  }
  $('#later').disabled = compare ? !d.center || !d.category : !can;
  if (d.type !== 'thermometer') return;
  const note = $('#travel'), end = d.b ?? me?.pos;
  note.classList.remove('short');
  if (!d.a) note.textContent = 'Place the start pin where the seekers began.';
  else if (!end) note.textContent = 'Now place the end pin.';
  else {
    const gone = distanceM(d.a, end), togo = d.minM - gone;
    note.textContent = `${d.b ? 'Pins are' : 'You are'} ${fmt(gone)} ${d.b ? 'apart' : 'from the start'}. ` +
      (togo > 0 ? `${fmt(togo)} short of ${fmt(d.minM)}.` : `That covers ${fmt(d.minM)}.`);
    note.classList.toggle('short', !!d.b && togo > 0);
  }
}

function renderHint() {
  const d = playing() && state.draft, hint = $('#hint');
  const text = d && !d[d.slot] && { center: 'Tap the map where the seekers are', a: 'Tap where the seekers started', b: 'Tap where the seekers stopped' }[d.slot];
  hint.hidden = !text;
  hint.textContent = text || '';
}

function renderPins() {
  pinLayer.clearLayers();
  if (!playing()) return;
  const d = state.draft; // other questions show only the area they rule out
  if (!d) return;
  const pin = (slot, cls, text, title) => {
    if (!d[slot]) return;
    const m = L.marker(d[slot], {
      draggable: true, title, alt: title, zIndexOffset: 1000,
      icon: L.divIcon({
        className: `pin ${cls}`, iconSize: [38, 38], iconAnchor: [19, 38 * 1.2],
        html: el('b', {}, el('span', { textContent: text })),
      }),
    }).addTo(pinLayer);
    m.on('drag', () => { dragging = true; d[slot] = wrap(m.getLatLng()); refresh(); })
      .on('dragend', () => { dragging = false; if (C.isCompare(d)) placePin(d.center); else renderDraft(); });
  };
  pin('center', d.type, d.type === 'radar' ? 'R' : 'S', 'Seekers');
  pin('a', 'start', 'A', 'Start');
  pin('b', 'end', 'B', 'End');
}

function renderLog() {
  const at = openIndex();
  const items = state.questions.map((q, i) => {
    const what = C.isCompare(q) ? describe(q, state.units) : fmt(q.type === 'radar' ? q.radiusM : distanceM(q.a, q.b));
    return el('li', { className: `${q.type}${at >= 0 && i > at ? ' later' : ''}`, 'aria-current': i === at },
      el('button', { type: 'button', className: 'open', title: i === at ? 'Close' : 'Show on the map and edit', 'aria-expanded': i === at,
        onclick: () => (i === at ? deselect(q, i) : editQuestion(q)) },
        el('span', { className: 'n', textContent: i + 1 }),
        el('span', {}, C.isCompare(q) ? CATEGORIES[q.category].label : QUESTIONS[q.type].name, el('br'),
          el('small', { textContent: `${C.isCompare(q) ? `${QUESTIONS[q.type].name}: ` : ''}${what}${q.answer ? '' : C.isCompare(q) && C.solve(q).none ? ', so null' : ', no answer yet'}` }))),
      el('div', { className: 'pick' }, ...QUESTIONS[q.type].answers.map((a) => el('button', {
        type: 'button', textContent: NAMES[a], disabled: C.isCompare(q) && !!C.solve(q).none, 'aria-pressed': q.answer === a,
        onclick: () => {
          q.answer = q.answer === a ? null : a;
          if (state.draft?.id === q.id) state.draft.answer = q.answer; // it is open for editing
          renderDraft();
        },
      }))),
      el('button', { type: 'button', className: 'del', textContent: '×', 'aria-label': `Delete question ${i + 1}`, onclick: () => {
        const before = state.questions;
        state.questions = before.filter((x) => x !== q);
        if (state.draft?.id === q.id) state.draft = null;
        renderDraft();
        toast('Question deleted', () => { state.questions = before; renderDraft(); });
      } }));
  });
  $('#log').replaceChildren(...(items.length ? items : [el('li', { className: 'empty', textContent: 'None yet. Ask one above, or press and hold the map.' })]));
}

/* ---------- GPS ---------- */

let watchId = null, meLayer = null;
const Locate = L.Control.extend({
  onAdd() {
    const btn = el('button', { type: 'button', title: 'Show my location', 'aria-label': 'Show my location', onclick: toggleWatch });
    btn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="6"/><path d="M12 1v5M12 18v5M1 12h5M18 12h5"/></svg>';
    const box = el('div', { className: 'leaflet-bar locate' }, btn);
    L.DomEvent.disableClickPropagation(box);
    this.button = btn;
    return box;
  },
});
const locate = new Locate({ position: 'topright' }).addTo(map);
L.control.zoom({ position: 'topright' }).addTo(map);

const gpsError = (err) => toast(err?.code === 1 ? 'Location is blocked for this site'
  : window.isSecureContext ? 'Could not get your location' : 'Location needs an https address');

function gotFix(p) {
  me = { pos: [p.coords.latitude, p.coords.longitude], accuracy: p.coords.accuracy };
  meLayer ??= L.layerGroup([
    L.circle(me.pos, { radius: 1, color: '#1f63c6', weight: 1, fillOpacity: 0.1, interactive: false }),
    L.marker(me.pos, { icon: L.divIcon({ className: 'me', iconSize: [18, 18] }), interactive: false, keyboard: false }),
  ]).addTo(map);
  const [ring, dot] = meLayer.getLayers();
  ring.setLatLng(me.pos).setRadius(me.accuracy);
  dot.setLatLng(me.pos);
  updatePreview();
}

function toggleWatch() {
  if (watchId != null) {
    navigator.geolocation.clearWatch(watchId);
    watchId = null; me = null; meLayer?.remove(); meLayer = null;
    updatePreview();
  } else if (navigator.geolocation) {
    let first = true;
    watchId = navigator.geolocation.watchPosition((p) => {
      gotFix(p);
      if (first) { first = false; map.setView(me.pos, Math.max(map.getZoom(), 14)); }
    }, (err) => {
      if (err.code === 1 && watchId != null) toggleWatch();
      gpsError(err);
    }, { enableHighAccuracy: true, maximumAge: 5000 });
  } else gpsError();
  locate.button.classList.toggle('on', watchId != null);
}

function useGps(slot) {
  if (!navigator.geolocation) { gpsError(); return; }
  const draft = state.draft;
  navigator.geolocation.getCurrentPosition((p) => {
    if (state.draft !== draft) return; // cancelled or saved while waiting
    draft.slot = slot;
    placePin([p.coords.latitude, p.coords.longitude]);
    map.panTo(draft[slot]);
    toast(`Pin placed, accurate to ${p.coords.accuracy < 1000 ? formatHeight(p.coords.accuracy, state.units) : fmt(p.coords.accuracy)}`);
  }, gpsError, { enableHighAccuracy: true, timeout: 20000, maximumAge: 5000 });
}

/* ---------- Panel ---------- */

function setCollapsed(on) {
  $('#panel-body').hidden = on;
  $('#collapse').setAttribute('aria-expanded', !on);
}
$('#collapse').onclick = () => setCollapsed(!$('#panel-body').hidden);

let toastTimer;
function toast(text, undo) {
  const box = $('#toast');
  box.querySelector('span').textContent = text;
  const btn = box.querySelector('button');
  btn.hidden = !undo;
  btn.onclick = () => { box.hidden = true; undo?.(); };
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { box.hidden = true; }, undo ? 7000 : 4000);
}

function renderSetup() {
  document.querySelectorAll('[name=size]').forEach((r) => { r.checked = r.value === state.size; });
  $('#imperial').checked = state.units === 'mi';
  $('#zone').value = Number(fromMetres(state.zoneM, state.units).toFixed(3));
  $('#zone-unit').textContent = state.units;
  $('#zone-size').textContent = `${fmt(state.zoneM)} radius`;
  document.querySelectorAll('[data-option]').forEach((c) => { c.checked = state[c.dataset.option]; });
}

const usualZone = () => toMetres(ZONE[state.size][state.units], state.units);
$('#size').onchange = (e) => {
  state.size = e.target.value;
  state.zoneM = usualZone();
  renderSetup();
  renderDraft();
};
$('#imperial').onchange = (e) => {
  const usual = Math.abs(state.zoneM - usualZone()) < 0.5; // a size typed by hand stays as it is
  state.units = e.target.checked ? 'mi' : 'km';
  if (usual) state.zoneM = usualZone();
  renderSetup();
  renderScale();
  renderAreaTools();
  renderDraft();
};
$('#zone').onchange = (e) => {
  const v = Number(e.target.value);
  if (v > 0 && v <= 10) state.zoneM = toMetres(v, state.units);
  renderSetup();
  refresh();
};
document.querySelectorAll('[data-option]').forEach((c) => {
  c.onchange = () => {
    state[c.dataset.option] = c.checked;
    renderSetup();
    if (state.showLines) lineLayer.addTo(map); else lineLayer.remove();
    refresh();
  };
});
$('#reset').onclick = () => {
  const { questions, draft, ruledOut } = state;
  Object.assign(state, { questions: [], draft: null, ruledOut: [] });
  renderDraft();
  toast('Questions cleared', () => { Object.assign(state, { questions, draft, ruledOut }); renderDraft(); });
};
$('#new-game').onclick = () => {
  const before = { ...state };
  Object.assign(state, { questions: [], draft: null, ruledOut: [], disabled: [], area: null, counts: {}, levels: {}, solveAt: null });
  goTo('area');
  toast('Started a new game', () => { Object.assign(state, before); goTo(before.step); });
};
document.querySelectorAll('[data-ask]').forEach((b) => { b.onclick = () => startDraft(b.dataset.ask); });
$('#solve').onclick = () => startSolve();

/* ---------- Start ---------- */

renderSetup();
transit = (await loadSaved()) ?? null;
if (transit?.version !== DATA_VERSION) transit = null;
if (transit && state.area && transit.areaKey !== JSON.stringify(state.area.rings)) transit = null;
{
  const { step } = state;
  goTo(step);
  // Finish whatever an earlier visit did not get to load.
  if (state.step !== 'area') loadTransit();
}
