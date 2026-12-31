// Builds the map files from OpenStreetMap's file of the whole planet, which is read over the network, not stored.
//   node tools/build.mjs <folder for the files> [region id]...   (all regions if none are named)
// Set PLANET to read another file: an address, or a file on this computer, such as one country.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLANET = process.env.PLANET || 'https://planet.openstreetmap.org/pbf/planet-latest.osm.pbf';
const AT_ONCE = 3; // a large region takes some 3 GB of memory
const [, , out, ...wanted] = process.argv;
if (!out) throw new Error('Name a folder for the files.');
const all = JSON.parse(readFileSync(new URL('./regions.json', import.meta.url))).map((r) => r.id);
const unknown = wanted.filter((id) => !all.includes(id));
if (unknown.length) throw new Error(`Not in tools/regions.json: ${unknown.join(', ')}`);
const ids = wanted.length ? wanted : all;

/** Runs a tool as a program of its own, so that its memory is free again afterwards. */
const run = (tool, ...args) => new Promise((done) => {
  spawn(process.execPath, ['--max-old-space-size=4500', fileURLToPath(new URL(tool, import.meta.url)), ...args], { stdio: 'inherit' }).on('close', done);
});

const work = mkdtempSync(join(tmpdir(), 'planet-')), failed = [];
try {
  if (await run('./planet.mjs', PLANET, work, ...ids)) throw new Error('The planet file could not be sorted into regions.');
  const date = readFileSync(join(work, 'date'), 'utf8'), folder = join(work, 'regions'), queue = ids.map((id) => ({ id, files: [], size: 0 }));
  for (const name of readdirSync(folder)) { const r = queue[+name.split('.')[0]], file = join(folder, name); r.files.push(file); r.size += statSync(file).size; }
  console.log(`${(queue.reduce((n, r) => n + r.size, 0) / 1e9).toFixed(1)} GB to pack`);
  queue.sort((a, b) => b.size - a.size);
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let r; (r = queue.shift());) {
      if (await run('./region.mjs', out, r.id, date, ...r.files)) failed.push(r.id);
      r.files.forEach((f) => rmSync(f));
    }
  }));
} finally { rmSync(work, { recursive: true, force: true }); }
if (failed.length) { console.error(`Not built: ${failed.join(', ')}`); process.exitCode = 1; }
