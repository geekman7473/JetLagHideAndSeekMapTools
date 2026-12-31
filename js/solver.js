// The "Solve" list: every question the seekers could still ask from where they stand, except
// thermometers, ordered by how evenly its answers would split the area still in play.
import { el, $ } from './dom.js';
import { QUESTIONS, RADAR, SIDES, toMetres, formatDistance } from './rules.js';
import { CATEGORIES, categoriesFor } from './categories.js';
import * as C from './compare.js';
import { choose, describe } from './chooser.js';
import { samplePoints, splitOf, uneven, halfway } from './split.js';

const ROWS = 10, AT_ONCE = 3; // categories loading at the same time
const ANSWERS = { yes: 'Yes', no: 'No', closer: 'Closer', further: 'Further' };
// Quick ones first. Coasts and water can take the map server many seconds.
const ORDER = ['letters', 'line', 'height', 'points', 'division', 'landmass', 'street', 'highspeed', 'borders', 'coast', 'water'];

const presetOf = (m) => RADAR.findIndex((p) => ['mi', 'km'].some((u) => Math.abs(toMetres(p[u], u) - m) < 1));

/**
 * Questions not asked yet, as drafts. By the rulebook a repeat costs double, so those asked
 * are left out. Each radar distance is a question of its own, and "choose" is one more.
 */
export function available(state, center, chosenM = null) {
  const asked = (type) => state.questions.filter((q) => q.type === type), list = [];
  const radars = new Set(asked('radar').map((q) => presetOf(q.radiusM)));
  const radar = (radiusM, more) => list.push({ q: { type: 'radar', center, radiusM, answer: null }, order: -1, ...more });
  RADAR.forEach((p, i) => { if (!radars.has(i)) radar(toMetres(p[state.units], state.units)); });
  if (chosenM && !radars.has(-1) && presetOf(chosenM) < 0) radar(chosenM, { chosen: true });
  for (const type of ['matching', 'measuring']) {
    const done = new Set(asked(type).map((q) => q.category));
    for (const id of categoriesFor(type).flatMap(([, ids]) => ids)) {
      if (done.has(id)) continue;
      const q = { type, category: null, center, outside: state.outside, answer: null }, order = ORDER.indexOf(CATEGORIES[id].kind);
      choose(q, id, state);
      if (id === 'line') for (const line of C.linesNear(center)) list.push({ q: { ...q, line }, order });
      else list.push({ q, order });
    }
  }
  return list.sort((a, b) => a.order - b.order);
}

let run = null;   // { key, list, points, total, rows, working } for the pin and game at hand
let area = null;  // the points scattered over what is in play, kept while only the pin moves
let ctx = null;

/** `context` is made by app.js: the game as it stands, and what the list can do. */
export function renderSolver(d, context) {
  ctx = context;
  const { state, left, limits, zoneRad } = ctx;
  if (!d.center) { run = null; return [el('p', { className: 'note', textContent: 'Place the seekers on the map to rank the questions from there.' })]; }
  const game = JSON.stringify([state.questions, zoneRad, left.map((s) => s.id)]);
  if (area?.game !== game || area.left[0] !== left[0]) area = { game, left, points: samplePoints(left, limits, zoneRad) };
  const key = JSON.stringify([d.center, state.units, state.outside, state.counts, state.levels, state.minHigh, state.minSize]);
  if (run?.key !== key || run.area !== area) {
    const list = area.points.length ? available(state, d.center, halfway(area.points, d.center, state.units)) : [];
    run = { key, area, rows: ROWS, working: false, list: list.map((c) => ({ ...c, state: 'waiting' })) };
  }
  if (ctx.again) for (const c of run.list) if (c.state === 'failed') Object.assign(c, { state: 'waiting', again: true });
  work(run);
  return [el('div', { id: 'solver' }, ...view(run))];
}

/* ---------- Working through the list ---------- */

const showing = () => ctx.state.draft?.type === 'solve';
const pause = () => new Promise((go) => { setTimeout(go); });

/** Loads what the questions need, a few at a time. Goes on while a question from the list is open. */
function load(mine) {
  if (!showing() && !ctx.state.draft?.back) return;
  for (const c of mine.list) {
    if (c.state !== 'waiting') continue;
    if (!C.isCompare(c.q) || c.q.category === 'line') { c.state = 'ready'; continue; } // which stations it calls at is known
    C.settle(c.q, ctx.state);
    const { busy, error, note } = C.progress(c.q, true);
    c.note = note;
    if (error && !c.again) Object.assign(c, { state: 'failed', error });
    else if (!busy && !c.again) c.state = 'ready';
  }
  const waiting = mine.list.filter((c) => c.state === 'waiting'), busy = new Set(waiting.filter((c) => c.started).map((c) => c.q.category));
  for (const c of waiting) {
    if (!busy.has(c.q.category) && busy.size >= AT_ONCE) continue;
    busy.add(c.q.category);
    c.started = true;
    C.prepare(c.q, true, () => work(mine), c.again);
    c.again = false;
  }
}

async function work(mine) {
  if (mine !== run || mine.working) return;
  mine.working = true;
  await pause(); // the list is put on the page first
  for (let painted = 0; mine === run;) {
    load(mine);
    const next = showing() && mine.list.find((c) => c.state === 'ready');
    if (!next) break;
    judge(next, mine);
    if (performance.now() - painted > 250) { paint(mine); painted = performance.now(); }
    await pause();
  }
  mine.working = false;
  if (mine === run) paint(mine);
}

function judge(c, { area: { points, left } }) {
  try {
    const [first, second] = QUESTIONS[c.q.type].answers, s = C.isCompare(c.q) && C.solve(c.q);
    if (s && !s.field && !s.test) { c.state = 'none'; return; }
    c.split = splitOf(points, ctx.limitsOf(c.q, first));
    c.keeps = [first, second].map((a) => ctx.keeps(c.q, a, left));
    c.state = 'done';
  } catch (err) {
    console.warn(err);
    Object.assign(c, { state: 'failed', error: 'something went wrong' });
  }
}

/* ---------- Showing it ---------- */

const labelOf = (q) => (q.type === 'radar' ? 'Radar' : CATEGORIES[q.category].label);
/** Categories by name. Matching and Measuring share their places, so one mention is enough. */
const listed = (list) => [...new Set(list.map(({ q }) => labelOf(q).toLowerCase()))].join(', ');

function paint(mine) {
  const box = $('#solver');
  if (!box || !showing()) return;
  const focus = box.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  box.replaceChildren(...view(mine));
  if (focus) [...box.querySelectorAll('[data-key]')].find((b) => b.dataset.key === focus)?.focus({ preventScroll: true });
}

function view(mine) {
  const { list } = mine, of = (state) => list.filter((c) => c.state === state), open = of('waiting').length + of('ready').length;
  if (!list.length) return [el('p', { className: 'note', textContent: 'Nothing is left to split: no station fits every answer.' })];
  const ranked = of('done').sort((a, b) => uneven(a.split) - uneven(b.split) || Math.max(...a.keeps) - Math.max(...b.keeps));
  const none = of('none'), failed = of('failed'), loading = of('waiting').filter((c) => c.started);
  const note = loading.find((c) => c.note)?.note || (loading.length ? `Loading ${listed(loading)}…` : '');
  const asked = new Set(ctx.state.questions.filter((q) => q.type !== 'thermometer').map((q) => `${q.type} ${q.category ?? presetOf(q.radiusM)}`)).size;
  const rest = ranked.length - mine.rows;
  return [
    open ? el('p', { className: 'note busy', role: 'status' }, `Checked ${list.length - open} of ${list.length}. ${note}`) : null,
    el('p', { className: 'note' }, 'How much of the hiding zones still in play each answer would leave, most even split first. Tap one to see it on the map.'),
    el('ol', { id: 'ranking' }, ...ranked.slice(0, mine.rows).map(row)),
    rest > 0 && el('button', { type: 'button', className: 'quiet', textContent: `Show all ${ranked.length}`, onclick: () => { mine.rows = Infinity; paint(mine); } }),
    none.length > 0 && el('p', { className: 'note' }, el('b', { textContent: 'The answer would be “null”, as the play area has none: ' }), `${listed(none)}.`),
    failed.length > 0 && el('p', { className: 'note bad' }, el('span', {}, el('b', { textContent: 'Not checked: ' }), [...new Set(failed.map((c) => c.error))].map((why) => `${listed(failed.filter((c) => c.error === why))} (${why})`).join('; ') + '.'),
      el('button', { type: 'button', textContent: 'Try again', onclick: () => ctx.renderDraft({ again: true }) })),
    asked > 0 && el('p', { className: 'note' }, `${asked === 1 ? 'The question you already asked is' : `The ${asked} questions you already asked are`} left out, because repeating one costs double.`),
  ].filter(Boolean);
}

/** A share as text. A sliver too small to be hit by any point still shows as something if a station is left. */
const percent = (v, left, rest) => (v < 0.005 && left ? 'under 1%' : v > 0.995 && rest ? 'over 99%' : `${Math.round(v * 100)}%`);

function row({ q, chosen, split, keeps }, i) {
  const { units } = ctx.state, radar = q.type === 'radar', names = QUESTIONS[q.type].answers.map((a) => ANSWERS[a]);
  const [name, about] = radar ? [`Radar, ${formatDistance(q.radiusM, units)}`, chosen ? 'Your one free choice of distance' : 'Are you within this distance of me?']
    : [labelOf(q), `${QUESTIONS[q.type].name}: ${q.category === 'line' ? `${q.line.label.length < 5 ? 'line ' : ''}${q.line.label}, if you are riding it` : describe(q, units)}`];
  const part = (k) => { const x = el('i'); x.style.cssText = `flex: ${split[k]} 0 0; background: ${SIDES[k]}`; return x; };
  const end = (k) => el('span', {}, `${names[k]} leaves `, el('b', { textContent: percent(split[k], keeps[k], keeps[1 - k]) }), el('small', { textContent: `${keeps[k].toLocaleString()} station${keeps[k] === 1 ? '' : 's'}` }));
  const button = el('button', { type: 'button', onclick: () => ctx.open(q) }, el('span', { className: 'n', textContent: i + 1 }),
    el('span', { className: 'what' }, el('b', { textContent: name }), el('small', { textContent: about })),
    el('span', { className: 'bar', 'aria-hidden': true }, ...[0, 1].filter((k) => split[k] > 0).map(part)), el('span', { className: 'ends' }, end(0), end(1)));
  button.dataset.key = `${q.type} ${q.category ?? q.radiusM} ${q.line?.label ?? ''}`;
  return el('li', { className: q.type }, button);
}
