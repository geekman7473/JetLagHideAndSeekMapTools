// Drag handles for reshaping the play area.
//
// Boundaries can have thousands of points. Handles appear only on the corners
// that matter at the current zoom, so zooming in reveals finer ones.
/* global L */
import { boundsOf, inRing, outlineIndices, bendRing, straighten } from './area.js';

const CORNER_GAP = 30, MAX_HANDLES = 110;

export class AreaEditor {
  rings = null;
  past = [];

  constructor(map, onChange) {
    this.map = map;
    this.onChange = onChange; // called with (rings, finished)
    this.outline = L.polygon([], { pane: 'area', renderer: L.svg({ pane: 'area', padding: 0.5 }), fill: false, color: '#c2410c', weight: 3, interactive: false });
    this.handles = L.layerGroup();
    this.redraw = () => { if (!this.dragging) this.drawHandles(); };
    this.pick = (e) => this.openPartMenu(e.latlng);
  }

  open(rings) {
    this.close();
    this.rings = rings;
    this.past = [];
    this.outline.addTo(this.map);
    this.handles.addTo(this.map);
    this.map.on('moveend zoomend', this.redraw).on('click', this.pick);
    this.draw();
  }

  close() {
    this.rings = null;
    this.outline.remove();
    this.handles.clearLayers().remove();
    this.map.off('moveend zoomend', this.redraw).off('click', this.pick);
  }

  commit(rings) {
    this.past = [...this.past.slice(-40), this.rings];
    this.rings = rings;
    this.draw();
    this.onChange(rings, true);
  }

  undo() {
    if (!this.past.length) return;
    this.rings = this.past.pop();
    this.draw();
    this.onChange(this.rings, true);
  }

  draw() {
    this.outline.setLatLngs(this.rings.map((r) => r.pts));
    this.drawHandles();
  }

  drawHandles() {
    this.handles.clearLayers();
    if (!this.rings) return;
    const view = this.map.getBounds().pad(0.05), px = (p) => this.map.project(p);
    const plan = (scale) => this.rings.flatMap((ring, r) => {
      const b = boundsOf(ring.pts);
      if (!view.intersects([[b.s, b.w], [b.n, b.e]])) return [];
      const a = px([b.s, b.w]), c = px([b.n, b.e]);
      if (Math.max(c.x - a.x, a.y - c.y) < 40) return []; // too small to grab at this zoom
      const xy = ring.pts.map((p) => { const q = px(p); return [q.x, q.y]; });
      const far = (i, j) => Math.hypot(xy[i][0] - xy[j][0], xy[i][1] - xy[j][1]);
      const idx = [];
      for (const i of outlineIndices(xy, 7 * scale)) if (!idx.length || far(i, idx.at(-1)) >= CORNER_GAP * scale) idx.push(i);
      if (idx.length > 3 && far(idx[0], idx.at(-1)) < CORNER_GAP * scale) idx.pop();
      if (idx.length < 3) return [];
      return idx.map((i, k) => ({
        r, i, prev: idx.at(k - 1), next: idx[(k + 1) % idx.length], gap: far(i, idx[(k + 1) % idx.length]),
      })).filter((h) => view.contains(ring.pts[h.i]));
    });
    let scale = 1, list = plan(scale);
    while (list.length > MAX_HANDLES) list = plan(scale *= 1.4);
    for (const h of list) {
      this.addHandle(h, false);
      if (h.gap > CORNER_GAP * 3) this.addHandle(h, true);
    }
  }

  addHandle({ r, i, prev, next }, between) {
    const ring = this.rings[r];
    let base = ring.pts, at = i, insert = null;
    if (between) {
      // Reuse a hidden point near the middle if there is one, else add a new one.
      const n = base.length, hidden = (next - i + n) % n - 1;
      if (hidden > 0) at = (i + Math.ceil(hidden / 2)) % n;
      else insert = [(base[i][0] + base[next][0]) / 2, (base[i][1] + base[next][1]) / 2];
    }
    const label = between ? 'Drag to add a corner' : 'Drag to move. Right-click or hold to remove.';
    const m = L.marker(insert ?? base[at], {
      pane: 'handles', draggable: true, title: label, alt: label, keyboard: false,
      icon: L.divIcon({ className: between ? 'handle between' : 'handle', iconSize: [30, 30] }),
    }).addTo(this.handles);
    let ends = between ? [i, next] : [prev, next], start;
    m.on('dragstart', () => {
      this.dragging = true;
      if (insert) {
        base = base.toSpliced(i + 1, 0, insert);
        at = i + 1;
        ends = ends.map((k) => (k > i ? k + 1 : k));
      }
      start = base[at];
      this.handles.eachLayer((o) => { if (o !== m) o.setOpacity(0.35); });
    }).on('drag', () => {
      const p = m.getLatLng();
      const pts = bendRing(base, ends[0], at, ends[1], [p.lat - start[0], p.lng - start[1]]);
      this.preview = this.rings.with(r, { ...ring, pts });
      this.outline.setLatLngs(this.preview.map((x) => x.pts));
      this.onChange(this.preview, false);
    }).on('dragend', () => {
      this.dragging = false;
      if (this.preview) this.commit(this.preview);
      this.preview = null;
    });
    if (!between) {
      m.on('contextmenu', () => {
        const pts = straighten(ring.pts, prev, next);
        if (pts.length >= 3) this.commit(this.rings.with(r, { ...ring, pts }));
      });
    }
  }

  /** Tapping one of several parts (an island, an enclave) offers to drop or keep it. */
  openPartMenu(latlng) {
    const p = [latlng.lat, latlng.lng];
    const size = (r) => { const b = boundsOf(r.pts); return (b.n - b.s) * (b.e - b.w); };
    const [hit] = this.rings.filter((r) => inRing(r.pts, p)).sort((a, b) => size(a) - size(b));
    if (!hit || (!hit.hole && this.rings.filter((r) => !r.hole).length < 2)) return;
    const box = document.createElement('div');
    box.className = 'card';
    const add = (text, rings) => {
      const b = Object.assign(document.createElement('button'), { type: 'button', textContent: text });
      b.onclick = () => { this.map.closePopup(); this.commit(rings); };
      box.append(b);
    };
    const within = (r) => r === hit || (r.hole && inRing(hit.pts, r.pts[0]));
    if (hit.hole) add('Include this gap', this.rings.filter((r) => r !== hit));
    else {
      add('Remove this part', this.rings.filter((r) => !within(r)));
      add('Keep only this part', this.rings.filter(within));
    }
    L.popup({ minWidth: 190 }).setLatLng(latlng).setContent(box).openOn(this.map);
  }
}
