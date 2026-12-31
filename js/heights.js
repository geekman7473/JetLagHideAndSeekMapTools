// Ground height from the public Terrain Tiles on AWS, which any browser may read.
import { fromVec } from './geo.js';

const URL = (z, x, y) => `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
const SIZE = 256, MOST = 30; // tiles
const RAD = Math.PI / 180;

const column = (lng, z) => ((lng + 180) / 360) * 2 ** z;
const line = (lat, z) => ((1 - Math.asinh(Math.tan(lat * RAD)) / Math.PI) / 2) * 2 ** z;

/** Loads heights for a box. Returns { z, x, y, wide, tall, metres }. */
export async function loadHeights(box, signal) {
  let z = 13, x0, y0, wide, tall;
  do {
    z--;
    [x0, y0] = [Math.floor(column(box.w, z)), Math.floor(line(box.n, z))];
    [wide, tall] = [Math.floor(column(box.e, z)) - x0 + 1, Math.floor(line(box.s, z)) - y0 + 1];
  } while (wide * tall > MOST);
  const metres = new Int16Array(wide * tall * SIZE * SIZE);
  await Promise.all(Array.from({ length: wide * tall }, async (_, i) => {
    const x = i % wide, y = Math.floor(i / wide);
    const res = await fetch(URL(z, (x0 + x) % 2 ** z, y0 + y), { signal });
    if (!res.ok) throw new Error(`the height map answered ${res.status}`);
    const image = await createImageBitmap(await res.blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
    const ctx = Object.assign(document.createElement('canvas'), { width: SIZE, height: SIZE }).getContext('2d', { willReadFrequently: true });
    ctx.drawImage(image, 0, 0);
    const { data } = ctx.getImageData(0, 0, SIZE, SIZE);
    for (let r = 0; r < SIZE; r++) {
      for (let c = 0; c < SIZE; c++) {
        const p = (r * SIZE + c) * 4, m = data[p] * 256 + data[p + 1] + data[p + 2] / 256 - 32768;
        // The tiles hold sea depth too. Hardly any dry land lies below -12 m.
        metres[((y * SIZE + r) * wide * SIZE) + x * SIZE + c] = m < -12 ? 0 : Math.round(m);
      }
    }
  }));
  return { z, x: x0, y: y0, wide, tall, metres };
}

/** Height in metres at a [lat, lng], blended between the four nearest samples. */
export function heightAt(h, [lat, lng]) {
  const w = h.wide * SIZE, t = h.tall * SIZE;
  const x = Math.max(0, Math.min(w - 1.001, (column(lng, h.z) - h.x) * SIZE - 0.5));
  const y = Math.max(0, Math.min(t - 1.001, (line(lat, h.z) - h.y) * SIZE - 0.5));
  const c = Math.floor(x), r = Math.floor(y), fx = x - c, fy = y - r, at = (dr, dc) => h.metres[(r + dr) * w + c + dc];
  return (at(0, 0) * (1 - fx) + at(0, 1) * fx) * (1 - fy) + (at(1, 0) * (1 - fx) + at(1, 1) * fx) * fy;
}
export const heightAtVec = (h, v) => heightAt(h, fromVec(v));
