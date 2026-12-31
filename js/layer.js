// Canvas layer that shades everything the answers rule out.
//
// Shapes are painted opaque on a scratch canvas and composited once, so
// overlapping questions merge without any polygon clipping.
/* global L */
import { EARTH_M, circleOutline, bisector } from './geo.js';
import { QUESTIONS, SIDES, opposite } from './rules.js';

const INK = '#1a2433', HOT = '#d1412b', COLD = '#1f63c6', ZONE = '#ffd43b';
const RULED_OUT = 0.56, NEWLY_OUT = 0.5;
const DRAWN_AT = 12; // zoom level that the paths of a region are written for

const outlines = new WeakMap(); // question object -> its boundary as [lat, lng]
function outlineOf(q) {
  const key = JSON.stringify([q.center, q.radiusM, q.a, q.b]);
  let hit = outlines.get(q);
  if (hit?.key !== key) {
    const points = q.type === 'radar'
      // Enough segments to stay within half a metre of the true circle.
      ? circleOutline(q.center, q.radiusM, Math.min(1500, Math.max(64, Math.ceil(Math.PI * Math.sqrt(q.radiusM)))))
      : bisector(q.a, q.b);
    hit = { key, points };
    outlines.set(q, hit);
  }
  return hit.points;
}

export const isPlaced = (q) =>
  q.type === 'radar' ? !!q.center && q.radiusM > 0 : !!q.a && !!q.b && (q.a[0] !== q.b[0] || q.a[1] !== q.b[1]);

const drawings = new WeakMap(); // rings from regionOf -> paths ready to fill
/** Paths for the inside and outside of a region, and its edge, relative to `origin`. */
function drawingOf(rings) {
  let hit = drawings.get(rings);
  if (hit) return hit;
  const spot = ([lat, lng]) => L.CRS.EPSG3857.latLngToPoint(L.latLng(lat, lng), DRAWN_AT);
  const origin = rings[0]?.[0] ?? [0, 0], o = spot(origin), far = 1e7;
  const inside = new Path2D(), outside = new Path2D(), edge = new Path2D();
  outside.rect(-far, -far, 2 * far, 2 * far);
  for (const ring of rings) {
    const pts = ring.map((p) => { const { x, y } = spot(p); return [x - o.x, y - o.y, p[2]]; });
    for (const path of [inside, outside]) {
      pts.forEach(([x, y], i) => (i ? path.lineTo(x, y) : path.moveTo(x, y)));
      path.closePath();
    }
    // The box the region was worked out in is not a real edge.
    [...pts, pts[0]].forEach(([x, y, rim], i, all) => (i && !(rim && all[i - 1][2]) ? edge.lineTo(x, y) : edge.moveTo(x, y)));
  }
  drawings.set(rings, hit = { origin, inside, outside, edge });
  return hit;
}

export const InPlayLayer = L.Renderer.extend({
  options: { padding: 0.5, pane: 'inplay' },
  // `questions` shade the map; `draft` is the open one, drawn with its lines and effect.
  // `regions` holds two sets of rings for each Matching and Measuring question: the part of
  // the map its first answer leaves, and the part its second answer rules out. They are the
  // same for most questions. A third set, if any, is what to draw while the question is open.
  _data: { questions: [], draft: null, regions: new Map(), zones: null, zoneM: 0, area: null },

  setData(data) {
    this._data = data;
    if (this._map) this._update();
  },

  _initContainer() {
    this._container = document.createElement('canvas');
    this._scratch = document.createElement('canvas');
    this._ctx = this._container.getContext('2d');
  },
  _destroyContainer() {
    this._container.remove();
    delete this._container;
  },
  _updatePaths() {},

  _update() {
    if (this._map._animatingZoom && this._bounds) return;
    L.Renderer.prototype._update.call(this);
    const size = this._bounds.getSize(), c = this._container;
    this._dpr = Math.min(2, window.devicePixelRatio || 1);
    L.DomUtil.setPosition(c, this._bounds.min);
    for (const cv of [c, this._scratch]) {
      cv.width = size.x * this._dpr;
      cv.height = size.y * this._dpr;
    }
    c.style.width = `${size.x}px`;
    c.style.height = `${size.y}px`;
    this._draw(size);
  },

  _px([lat, lng]) {
    // latLngToLayerPoint rounds to whole pixels, which makes curves jitter.
    return this._map.project([lat, lng]).subtract(this._map.getPixelOrigin()).subtract(this._bounds.min);
  },

  /** Clears the scratch canvas, lets `paint` draw on it, then stamps it on the map. */
  _stamp(alpha, paint) {
    const s = this._scratch.getContext('2d');
    s.setTransform(1, 0, 0, 1, 0, 0);
    s.globalCompositeOperation = 'source-over';
    s.clearRect(0, 0, this._scratch.width, this._scratch.height);
    s.setTransform(this._dpr, 0, 0, this._dpr, 0, 0);
    paint(s);
    this._ctx.save();
    this._ctx.setTransform(1, 0, 0, 1, 0, 0);
    this._ctx.globalAlpha = alpha;
    this._ctx.drawImage(this._scratch, 0, 0);
    this._ctx.restore();
  },

  _tracePolyline(ctx, points) {
    points.forEach((p, i) => { const { x, y } = this._px(p); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
  },

  _drawable(q) { return !!q && (this._data.regions.has(q) || (!('category' in q) && isPlaced(q))); },

  /** Runs `paint` with the canvas set up for the paths of a region; `i` is the answer's place. */
  _inRegion(ctx, q, i, paint) {
    const drawing = drawingOf(this._data.regions.get(q)[i]), { x, y } = this._px(drawing.origin), scale = 2 ** (this._map.getZoom() - DRAWN_AT);
    ctx.save();
    ctx.transform(scale, 0, 0, scale, x, y);
    paint(drawing, scale);
    ctx.restore();
  },

  /** Fills the side of the question where the hider is NOT, given `answer`, or with `kept` the rest. */
  _fillExcluded(ctx, q, answer, size, kept = false) {
    if (this._data.regions.has(q)) {
      const i = QUESTIONS[q.type].answers.indexOf(answer);
      this._inRegion(ctx, q, i, (d) => ctx.fill((i === 0) !== kept ? d.outside : d.inside, 'evenodd'));
      return;
    }
    this._traceExcluded(ctx, q, kept ? opposite({ ...q, answer }) : answer, size);
    ctx.fill('evenodd');
  },
  _traceExcluded(ctx, q, answer, size) {
    ctx.beginPath();
    if (q.type === 'radar') {
      if (answer === 'yes') ctx.rect(0, 0, size.x, size.y);
      this._tracePolyline(ctx, outlineOf(q));
      ctx.closePath();
      return;
    }
    const pts = outlineOf(q).map((p) => this._px(p));
    const a = this._px(q.a), b = this._px(q.b);
    // "Hotter" excludes the start side, so push the far edge past the start.
    const sign = answer === 'hotter' ? 1 : -1;
    const len = Math.hypot(a.x - b.x, a.y - b.y) || 1;
    const far = 1e6 / len;
    const push = { x: (a.x - b.x) * sign * far, y: (a.y - b.y) * sign * far };
    pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
    ctx.lineTo(pts.at(-1).x + push.x, pts.at(-1).y + push.y);
    ctx.lineTo(pts[0].x + push.x, pts[0].y + push.y);
    ctx.closePath();
  },

  /** Path covering everything beyond the play area. */
  _traceOutside(ctx, size) {
    ctx.beginPath();
    ctx.rect(0, 0, size.x, size.y);
    for (const { pts } of this._data.area) { this._tracePolyline(ctx, pts); ctx.closePath(); }
  },

  /** Where each zone in view lands on the canvas. */
  _placeZones(size) {
    const { zones, zoneM } = this._data, world = 256 * 2 ** this._map.getZoom(), out = [];
    for (const pos of zones) {
      const { x, y } = this._px(pos);
      const r = (zoneM / (2 * Math.PI * EARTH_M * Math.cos(pos[0] * Math.PI / 180))) * world;
      if (x + r > -2 && y + r > -2 && x - r < size.x + 2 && y - r < size.y + 2) out.push({ x, y, r });
    }
    return out;
  },

  _fillZones(ctx, places, grow) {
    // One path with thousands of overlapping circles takes seconds to fill; small
    // batches cover the same pixels far sooner.
    for (let i = 0; i < places.length; i += 100) {
      ctx.beginPath();
      for (const { x, y, r } of places.slice(i, i + 100)) {
        if (r + grow <= 0) continue; // zoomed so far out that nothing is left
        ctx.moveTo(x + r + grow, y);
        ctx.arc(x, y, r + grow, 0, 2 * Math.PI);
      }
      ctx.fill();
    }
  },

  _draw(size) {
    const { questions, draft, zones, area } = this._data;
    const answered = questions.filter((q) => q.answer && this._drawable(q));
    const places = zones ? this._placeZones(size) : [];
    const exclude = (ctx) => {
      for (const q of answered) this._fillExcluded(ctx, q, q.answer, size);
    };

    this._stamp(RULED_OUT, (s) => {
      s.fillStyle = INK;
      if (zones) {
        // The hider must be in some zone, so the rest of the map is ruled out too.
        s.fillRect(0, 0, size.x, size.y);
        s.globalCompositeOperation = 'destination-out';
        this._fillZones(s, places, 0); // a zone may reach past the border
        s.globalCompositeOperation = 'source-over';
      } else if (area) {
        this._traceOutside(s, size);
        s.fill('evenodd');
      }
      exclude(s);
    });
    // What the open question itself ruled out, in its own colour.
    const opened = draft?.answer && this._drawable(draft) ? draft : null;
    if (opened) {
      this._stamp(NEWLY_OUT, (s) => {
        s.fillStyle = QUESTIONS[opened.type].colour;
        if (zones) this._fillZones(s, places, 0); else s.fillRect(0, 0, size.x, size.y);
        s.globalCompositeOperation = 'destination-out';
        if (!zones && area) { this._traceOutside(s, size); s.fill('evenodd'); }
        this._fillExcluded(s, opened, opened.answer, size, true);
        exclude(s);
      });
    }
    if (places.length) {
      this._stamp(0.3, (s) => {
        s.fillStyle = ZONE;
        this._fillZones(s, places, 0);
        s.globalCompositeOperation = 'destination-out';
        exclude(s);
        if (opened) this._fillExcluded(s, opened, opened.answer, size);
      });
      // Outline of the merged zones: a slightly larger union minus the union.
      this._stamp(0.95, (s) => {
        s.fillStyle = '#5c4300';
        this._fillZones(s, places, 0.75);
        s.globalCompositeOperation = 'destination-out';
        this._fillZones(s, places, -0.75);
        exclude(s);
      });
    }

    if (area && this._data.border) this._border(area);
    // Lines are drawn only for the open question; the others leave just their shade.
    if (this._data.regions.has(draft)) this._split(draft, !draft.answer, size);
    else if (this._drawable(draft)) this._outline(draft, !draft.answer, size);
  },

  _border(area) {
    const ctx = this._ctx;
    ctx.save();
    ctx.setTransform(this._dpr, 0, 0, this._dpr, 0, 0);
    ctx.beginPath();
    for (const { pts } of area) { this._tracePolyline(ctx, pts); ctx.closePath(); }
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 4; ctx.stroke();
    ctx.strokeStyle = '#c2410c'; ctx.lineWidth = 2; ctx.stroke();
    ctx.restore();
  },

  /** Edge of a region, with both halves tinted until there is an answer. */
  _split(q, undecided, size) {
    const shown = this._data.regions.get(q)[2] ? 2 : Math.max(0, QUESTIONS[q.type].answers.indexOf(q.answer));
    if (undecided) {
      this._stamp(0.3, (s) => {
        SIDES.forEach((colour, i) => { s.fillStyle = colour; this._inRegion(s, q, shown, (d) => s.fill(i ? d.outside : d.inside, 'evenodd')); });
        if (!this._data.area) return;
        s.globalCompositeOperation = 'destination-out';
        this._traceOutside(s, size);
        s.fill('evenodd');
      });
    }
    const ctx = this._ctx;
    ctx.save();
    ctx.setTransform(this._dpr, 0, 0, this._dpr, 0, 0);
    if (this._data.area) {
      ctx.beginPath();
      for (const { pts } of this._data.area) { this._tracePolyline(ctx, pts); ctx.closePath(); }
      ctx.clip('evenodd');
    }
    this._inRegion(ctx, q, shown, ({ edge }, scale) => {
      ctx.lineJoin = 'round';
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 5 / scale; ctx.stroke(edge);
      if (undecided) ctx.setLineDash([9 / scale, 6 / scale]);
      ctx.strokeStyle = QUESTIONS[q.type].colour; ctx.lineWidth = 2.5 / scale; ctx.stroke(edge);
    });
    ctx.restore();
  },

  _outline(q, undecided, size) {
    const ctx = this._ctx;
    ctx.save();
    ctx.setTransform(this._dpr, 0, 0, this._dpr, 0, 0);
    if (undecided) {
      // Tint both possible outcomes so the split is visible before answering.
      ctx.globalAlpha = 0.16;
      if (q.type === 'radar') {
        ctx.fillStyle = QUESTIONS.radar.colour;
        this._traceExcluded(ctx, q, 'no', size);
        ctx.fill('evenodd');
      } else {
        for (const [answer, colour] of [['colder', HOT], ['hotter', COLD]]) {
          ctx.fillStyle = colour;
          this._traceExcluded(ctx, q, answer, size);
          ctx.fill();
        }
      }
      ctx.globalAlpha = 1;
    }
    const stroke = (points, colour, width, dash) => {
      ctx.beginPath();
      this._tracePolyline(ctx, points);
      if (q.type === 'radar') ctx.closePath();
      ctx.setLineDash([]);
      ctx.strokeStyle = '#fff'; ctx.lineWidth = width + 2.5; ctx.stroke();
      ctx.setLineDash(dash);
      ctx.strokeStyle = colour; ctx.lineWidth = width; ctx.stroke();
    };
    stroke(outlineOf(q), q.type === 'radar' ? QUESTIONS.radar.colour : INK, 2.5, undecided ? [9, 6] : []);
    if (q.type === 'thermometer') stroke([q.a, q.b], INK, 1.5, [2, 4]);
    ctx.restore();
  },
});
