// Writes index.json, the list of regions the app chooses from, next to the regions' folders.
//   node tools/index.mjs <folder> [folder with newly built regions, to be added first]
// Regions without files are listed too, so the app can tell them from open sea.
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { pack, slim } from '../js/coords.js';
import { FORMAT } from './pack.mjs';

const OUTLINES = 'https://download.geofabrik.de/index-v1.json';
const MOST_MB = 950; // GitHub Pages allows 1 GB
const [, , folder, fresh] = process.argv;
const list = JSON.parse(readFileSync(new URL('./regions.json', import.meta.url)));
const aboutOf = (root, id) => { const file = join(root, id, 'about.json'); return existsSync(file) ? JSON.parse(readFileSync(file)) : null; };
const sizeOf = (about) => Object.values(about.bytes).reduce((a, b) => a + b, 0);

if (fresh) {
  let added = 0;
  for (const { id } of list) {
    const now = aboutOf(fresh, id), old = aboutOf(folder, id);
    if (!now) continue;
    // Nobody looks at these before they go out. A region that lost much of its data is more likely broken than changed.
    if (old?.format === now.format && sizeOf(now) < sizeOf(old) * 0.7) {
      console.log(`::warning::${id} shrank from ${sizeOf(old)} to ${sizeOf(now)} bytes, so last time's files stay. To accept the new ones, delete its folder on the branch "regions" and build it again.`);
      continue;
    }
    rmSync(join(folder, id), { recursive: true, force: true });
    cpSync(join(fresh, id), join(folder, id), { recursive: true });
    added++;
  }
  if (!added) throw new Error('No region was built, so nothing changes.');
  console.log(`Added ${added} regions.`);
}

const res = await fetch(OUTLINES);
if (!res.ok) throw new Error(`${OUTLINES}: HTTP ${res.status}`);
const shapes = new Map((await res.json()).features.map((f) => [f.properties.id, f.geometry]));

const regions = list.map(({ id, name }) => {
  const shape = shapes.get(id), made = aboutOf(folder, id);
  if (!shape) throw new Error(`Geofabrik no longer lists ${id}. Update tools/regions.json.`);
  const polygons = shape.type === 'Polygon' ? [shape.coordinates] : shape.coordinates;
  const outline = polygons.flat().map((ring) => pack(slim(ring.map(([lng, lat]) => [lat, lng]), 100).slice(0, -1)));
  return { id, name, outline, ...(made?.format === FORMAT && { date: made.date, bytes: made.bytes }) };
});
const text = JSON.stringify({ format: FORMAT, regions }), done = regions.filter((r) => r.date);
writeFileSync(join(folder, 'index.json'), text);
writeFileSync(join(folder, 'README.md'), `# Map files

Made from OpenStreetMap data, © OpenStreetMap contributors, by way of Geofabrik's extracts. Available under the
Open Database License: https://www.openstreetmap.org/copyright

Built by the workflow "Map files" on the main branch, which replaces this branch each time.
`);
const total = done.reduce((n, r) => n + sizeOf(r), 0);
console.log(`${done.length} of ${regions.length} regions, ${(total / 1e6).toFixed(0)} MB; index ${(text.length / 1e6).toFixed(2)} MB, zipped ${(gzipSync(text).length / 1e6).toFixed(2)} MB`);
if (total > MOST_MB * 1e6) throw new Error(`Over ${MOST_MB} MB is more than GitHub Pages can hold. Remove regions from tools/regions.json.`);
