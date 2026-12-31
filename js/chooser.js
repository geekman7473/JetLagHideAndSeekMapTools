// The part of the question form for Matching and Measuring: what to compare, the list of
// places with a tick each, and those places on the map.
/* global L */
import { el, $ } from './dom.js';
import { QUESTIONS, formatDistance, formatHeight, formatIn, unitOf, toUnit, fromUnit } from './rules.js';
import { CATEGORIES, categoriesFor } from './categories.js';
import * as C from './compare.js';

const ROWS = 8, MORE = 50;
let view = { key: '', text: '', rows: ROWS };
let current = []; // every place offered, ticked or not
let shown = new Map(); // place id -> { row, input, layer, place }

/**
 * `ctx` is { state, layer, renderer, changed, refresh, retry, toast, placePin }: `changed`
 * redraws the whole form, `refresh` only what follows from the ticks.
 */
export function renderChooser(d, ctx) {
  const { state } = ctx, cat = CATEGORIES[d.category], fmt = (m) => formatDistance(m, state.units);
  const key = `${d.id ?? ''} ${d.category}`;
  if (view.key !== key) view = { key, text: '', rows: ROWS };
  const asked = new Set(state.questions.filter((q) => q.type === d.type && q.id !== d.id).map((q) => q.category));
  const select = el('select', { 'aria-label': 'What to compare', onchange: () => { choose(d, select.value, state); ctx.changed(); } },
    el('option', { value: '', textContent: d.type === 'matching' ? 'Is your nearest … the same as mine?' : 'Are you closer to or further from …?', disabled: true }),
    ...categoriesFor(d.type).map(([label, ids]) => Object.assign(el('optgroup', {}, ...ids.map((id) =>
      el('option', { value: id, textContent: CATEGORIES[id].label + (asked.has(id) ? ' (already asked)' : '') }))), { label })));
  select.value = d.category ?? '';
  shown = new Map();
  current = [];
  if (!cat) return [select];

  const chip = (label, small, on, pick) => el('button', { type: 'button', 'aria-pressed': on, onclick: () => { pick(); ctx.changed(); } }, label, small && ' ', small && el('small', { textContent: small }));
  const out = [select], { busy, note, error } = C.progress(d, true), kind = cat.kind;
  if (cat.care) out.push(el('p', { className: 'note care', textContent: cat.care }));
  if (cat.least) out.push(limitField(d, ctx, cat.least, fmt));

  if (kind === 'division' || (kind === 'borders' && cat.nth)) {
    const levels = C.levelChoices(d);
    if (levels.length) {
      out.push(el('div', { className: 'chips', role: 'group', 'aria-label': 'Which division' }, ...levels.map((l) => chip(
        l.name ?? (l.count > 1 ? `${l.names[0]} and ${l.count - 1} more` : l.names[0]), `level ${l.level}`, l.level === (d.within?.level ?? d.level),
        () => { d.level = l.level; state.levels = { ...state.levels, [cat.nth]: l.level }; }))));
    }
  }
  if (kind === 'line' && d.center) {
    out.push(el('div', { className: 'chips', role: 'group', 'aria-label': 'Your line' }, ...C.linesNear(d.center).map((l) => {
      const b = chip(l.label, '', d.line?.label === l.label && d.line?.colour === l.colour, () => { d.line = l; d.counts = {}; });
      const dot = el('i');
      if (l.colour) dot.style.background = l.colour;
      b.prepend(dot);
      return b;
    })));
  }
  if (kind === 'letters' || kind === 'height') {
    const high = kind === 'height';
    const input = el('input', { type: 'number', inputMode: 'numeric', id: 'own', step: 1, min: high ? '' : 1, oninput: () => {
      const v = input.value === '' ? null : Number(input.value);
      if (high) d.altitude = v == null ? null : fromUnit('high', v, state.units); else d.letters = v;
      ctx.refresh();
    } });
    const own = high ? d.altitude : d.letters;
    if (own != null) input.value = Math.round(high ? toUnit('high', own, state.units) : own);
    out.push(el('label', { className: 'field' }, high ? 'Your altitude, if your phone says otherwise' : 'Characters, if your map writes it differently',
      el('span', {}, input, high ? ` ${unitOf('high', state.units)}` : '')));
  }

  out.push(el('p', { className: 'note', id: 'near', role: 'status' }));
  if (error) out.push(el('p', { className: 'note bad' }, kind === 'line' ? `Could not load this line's track, so the map goes by the closest stop instead: ${error}.` : `Could not load the places: ${error}.`, el('button', { type: 'button', textContent: 'Try again', onclick: ctx.retry })));
  else if (busy) out.push(el('p', { className: 'note busy' }, note || (kind === 'line' ? 'Loading the track…' : 'Finding places…')));

  const places = current = offered(d, state.units);
  if (places.length || C.leftOut(d)) out.push(list(d, ctx, places, fmt));
  if (['points', 'highspeed', 'coast', 'water', 'borders'].includes(kind)) {
    const box = el('input', { type: 'checkbox', checked: !!d.outside, onchange: () => {
      d.outside = box.checked;
      if (!d.id) state.outside = box.checked;
      ctx.changed();
    } });
    out.push(el('label', { className: 'switch' }, box, el('i'), el('span', {}, 'Count places outside the play area ', el('small', { textContent: 'The rulebook does not' }))));
  }
  drawPlaces(d, ctx, places);
  return out;
}

/** The places to tick, with their height or size in the player's units. */
const offered = (d, units) => C.offered(d).map((p) => {
  const { high, size } = p.place;
  const about = high != null ? `${formatIn('high', high, units)} high` : size != null && Number.isFinite(size) ? formatIn('size', size, units) : '';
  return about ? { ...p, detail: [about, p.detail].filter(Boolean).join(', ') } : p;
});

/** The least height or size that counts. Like a tick, a choice made in a new question holds for the next. */
function limitField(d, ctx, { of, field, ask }, fmt) {
  const { state } = ctx, now = d[field] ? toUnit(of, d[field], state.units) : 0;
  const set = () => {
    const v = Number(input.value);
    d[field] = v > 0 ? fromUnit(of, v, state.units) : null;
    if (!d.id) state[field] = d[field];
  };
  const input = el('input', { type: 'number', inputMode: 'decimal', id: 'least', min: 0, step: 'any', placeholder: 'Any',
    value: now ? Number(now.toFixed(now < 10 ? 1 : 0)) : '',
    oninput: () => {
      if (d.outside) return;
      set();
      ctx.layer.clearLayers();
      shown = new Map();
      current = offered(d, state.units);
      $('#places')?.replaceWith(list(d, ctx, current, fmt));
      drawPlaces(d, ctx, current);
      ctx.refresh();
    },
    // With places outside the border, more may have to load first: wait for the whole number.
    onchange: () => { if (d.outside) { set(); ctx.changed(); } } });
  return el('label', { className: 'field' }, ask, el('span', {}, input, ` ${unitOf(of, state.units)}`));
}

/** Sets the category of an open question and forgets what belonged to the old one. */
export function choose(d, category, state) {
  for (const k of ['level', 'within', 'street', 'line', 'letters', 'altitude', 'counts', 'minHigh', 'minSize']) delete d[k];
  d.category = category;
  if (state.counts[category]) d.counts = { ...state.counts[category] };
}

function list(d, ctx, places, fmt) {
  const words = view.text.toLowerCase(), found = places.filter((p) => `${p.name} ${p.detail}`.toLowerCase().includes(words));
  const box = el('div', { id: 'places' }), redo = () => { box.replaceWith(list(d, ctx, places, fmt)); paint(d); };
  const search = el('input', { type: 'search', placeholder: `Search ${places.length.toLocaleString()} places`, 'aria-label': 'Search places', value: view.text, oninput: () => {
    view.text = search.value;
    view.rows = ROWS;
    redo();
    $('#places input[type=search]').focus();
  } });
  const all = (on) => el('button', { type: 'button', className: 'link', textContent: `${on ? 'Tick' : 'Untick'} ${words ? 'these' : 'all'}`,
    onclick: () => { tick(d, ctx, found, on); redo(); } });
  for (const s of shown.values()) { s.row = null; s.input = null; }
  box.append(
    el('div', { className: 'top' }, el('b', { id: 'tally' }), all(true), all(false)),
    ...(places.length > ROWS ? [search] : []),
    ...found.slice(0, view.rows).map((p) => {
      const input = el('input', { type: 'checkbox', checked: p.on, onchange: () => tick(d, ctx, [p], input.checked) });
      const row = el('label', { title: p.name }, input, el('span', {}, p.name,
        p.detail && el('small', { textContent: p.detail })), el('output', { textContent: p.m == null ? '' : fmt(p.m) }));
      shown.set(p.id, { ...shown.get(p.id), row, input, place: p });
      return row;
    }));
  if (!found.length) box.append(el('p', { className: 'note', textContent: words ? 'No place matches.' : CATEGORIES[d.category].least?.none ?? '' }));
  if (found.length > view.rows) {
    box.append(el('button', { type: 'button', className: 'quiet', textContent: `Show ${Math.min(MORE, found.length - view.rows)} more of ${found.length.toLocaleString()}`,
      onclick: () => { view.rows += MORE; redo(); } }));
  }
  return box;
}

/** Ticks or unticks places. A choice made in a new question becomes the house rule for the next. */
function tick(d, ctx, places, on) {
  const counts = { ...d.counts };
  for (const p of places) {
    p.on = on;
    if (on === !p.doubt) delete counts[p.id]; else counts[p.id] = on;
  }
  if (Object.keys(counts).length) d.counts = counts; else delete d.counts;
  if (!d.id && !['line', 'letters'].includes(d.category)) ctx.state.counts = { ...ctx.state.counts, [d.category]: counts };
  if (d.category === 'street') ctx.changed(); else { paint(d); ctx.refresh(); }
}

/* ---------- On the map ---------- */

function styleOf(d, place, closest) {
  const colour = QUESTIONS[d.type].colour, line = place.place.parts && place.place.parts.some((p) => p.length > 1);
  if (line) {
    return { stroke: true, fill: false, color: place.on ? colour : '#5a6676', weight: closest ? 4.5 : place.on ? 2.5 : 2, opacity: place.on ? 0.9 : 0.8, dashArray: place.on ? null : '3 6' };
  }
  return { color: place.on ? '#fff' : '#5a6676', weight: place.on ? 1.5 : 2, fillColor: place.on ? colour : '#fff', fillOpacity: place.on ? 1 : 0.7, dashArray: place.on ? null : '2 3', radius: closest ? 9 : place.on ? 6 : 5 };
}

function drawPlaces(d, ctx, places) {
  if (C.aboutStations(d)) return; // the stations themselves are on the map already
  for (const p of places) {
    const options = { renderer: ctx.renderer, bubblingMouseEvents: false, ...styleOf(d, p, false) }, parts = [...p.place.parts, ...(p.place.lines ?? [])];
    const layer = parts.some((x) => x.length > 1) ? L.polyline(parts, options) : L.circleMarker(p.place.pos, options);
    layer.bindTooltip(() => el('span', { textContent: `${p.name}${p.on ? '' : ' (does not count)'}` }), { direction: 'top', sticky: true, offset: [0, -6] })
      .on('click', (e) => {
        if (!d.center) { // the tap itself, not the middle of the dot, which `e.latlng` would give
          const at = ctx.map.mouseEventToLatLng(e.originalEvent).wrap();
          ctx.placePin([at.lat, at.lng]);
          return;
        }
        const on = !p.on, set = (to) => { tick(d, ctx, [p], to); const s = shown.get(p.id); if (s?.input) s.input.checked = to; };
        set(on);
        ctx.toast(`${p.name} ${on ? 'counts' : 'no longer counts'}`, () => set(!on));
      })
      .addTo(ctx.layer);
    shown.set(p.id, { ...shown.get(p.id), layer, place: p });
  }
}

let closestId = null;
/** Marks the closest place in the list and on the map, and what is ticked. */
function paint(d) {
  const { near } = C.solve(d);
  closestId = near?.place?.id ?? null;
  let on = 0;
  for (const [id, s] of shown) {
    s.row?.classList.toggle('closest', id === closestId);
    if (s.input) s.input.checked = s.place.on;
    if (s.layer) {
      const style = styleOf(d, s.place, id === closestId), sig = JSON.stringify(style);
      if (s.sig !== sig) { s.sig = sig; if (style.radius) s.layer.setRadius(style.radius); s.layer.setStyle(style); }
    }
  }
  const places = current;
  for (const p of places) if (p.on) on++;
  const tally = $('#tally'), low = C.leftOut(d);
  if (tally) {
    tally.textContent = d.category === 'line' ? `Stops at ${on.toLocaleString()} of ${places.length.toLocaleString()}`
      : `${on.toLocaleString()} of ${places.length.toLocaleString()} count${low ? `, ${low.toLocaleString()} left out` : ''}`;
  }
}

let link = null;
/** Live parts, run on every move of the pin. Returns whether the question can be answered. */
export function updateChooser(d, ctx, dragging) {
  const s = C.solve(d), { near } = s, note = $('#near'), cat = CATEGORIES[d.category], units = ctx.state.units;
  link?.remove();
  link = null;
  if (!cat || !note) return false;
  if (!dragging || (near?.place?.id ?? null) !== closestId) paint(d);
  const at = (m) => (m < 1 ? '' : `, ${formatDistance(m, units)} away`);
  const text = !d.center ? 'Place the seekers on the map to compare.'
    : s.none ? `No ${cat.one} counts${d.outside ? '' : ' inside the play area'}, so by the rulebook the answer is “null”. Save it without an answer.`
      : s.height != null ? `The seekers are ${formatHeight(s.height, units)} above sea level.`
        : cat.kind === 'letters' && near ? `Closest station: ${near.name}, which has ${s.size} characters.`
          : cat.kind === 'line' ? (C.linesNear(d.center).length ? (d.line ? `Your line: ${d.line.label}.` : 'Choose the line you are on.') : 'No line is known for the stations nearby.')
            : cat.kind === 'division' ? (near ? `You are in ${near.name}.` : C.progress(d, true).busy ? '' : 'This place has no such division, so by the rulebook the answer is “null”.')
              : cat.kind === 'landmass' && near ? `You are on ${near.name}.`
                : near ? `Closest: ${near.name}${near.m < 1 ? ', right where you are' : at(near.m)}.` : '';
  note.textContent = text;
  note.hidden = !text;
  if (near && near.m >= 1) {
    // The pin stands above its spot, so unless the place is well above it the label goes below.
    const up = ctx.map.latLngToLayerPoint(d.center).y - ctx.map.latLngToLayerPoint(near.at).y > 90;
    const label = el('span', {}, near.name, el('br'), el('b', { textContent: formatDistance(near.m, units) }));
    link = L.layerGroup([
      L.polyline([d.center, near.at], { pane: 'area', color: '#fff', weight: 5, interactive: false }),
      L.polyline([d.center, near.at], { pane: 'area', color: '#1a2433', weight: 2, dashArray: '2 5', interactive: false }),
      L.tooltip({ permanent: true, direction: up ? 'top' : 'bottom', className: 'near', offset: [0, up ? -8 : 8] }).setLatLng(near.at).setContent(label),
    ]).addTo(ctx.map);
  }
  return !!(near || s.height != null) && (cat.kind !== 'line' || !!d.line);
}
export function closeChooser() { link?.remove(); link = null; shown = new Map(); }

/** One line for the list of questions: the category, and what was closest. */
export function describe(q, units) {
  const cat = CATEGORIES[q.category], s = C.solve(q), { near } = s;
  if (!cat) return '';
  if (s.none) return `no ${cat.one} counts`;
  if (s.height != null) return formatHeight(s.height, units);
  if (cat.kind === 'letters' && s.size) return `${near.name}, ${s.size} characters`;
  if (cat.kind === 'line') return (q.line?.label ?? '') + (C.progress(q, false).error ? ', but its track could not be loaded' : '');
  if (near) return near.m >= 1 && cat.kind !== 'street' ? `${near.name}, ${formatDistance(near.m, units)}` : near.name;
  const { busy, error } = C.progress(q, false);
  return error ? 'could not load its places' : busy ? 'loading its places…' : '';
}
