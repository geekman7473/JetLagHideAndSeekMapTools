// Packs one region from the lines tools/planet.mjs sorted out for it. Called by tools/build.mjs.
//   node tools/region.mjs <folder for the files> <region id> <day of the data> <file with lines>...
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { Extract } from './osm.mjs';
import { packRegion, FORMAT } from './pack.mjs';

const [, , out, id, date, ...files] = process.argv, osm = new Extract(), start = Date.now();
for (const file of files) {
  const b = readFileSync(file);
  for (let p = 0; p < b.length;) { const end = b.indexOf(10, p); osm.add(b.utf8Slice(p, end)); p = end + 1; }
}
const folder = join(out, id), bytes = {};
mkdirSync(folder, { recursive: true });
for (const [name, data] of Object.entries(packRegion(osm))) {
  const zipped = gzipSync(JSON.stringify(data), { level: 9 });
  bytes[name] = zipped.length;
  writeFileSync(join(folder, `${name}.json.gz`), zipped);
}
writeFileSync(join(folder, 'about.json'), JSON.stringify({ format: FORMAT, id, date, bytes }));
console.log(`${id}: ${osm.all.size.toLocaleString('en')} things in ${((Date.now() - start) / 1000).toFixed(1)} s, ${Object.entries(bytes).map(([k, n]) => `${k} ${(n / 1e6).toFixed(2)} MB`).join(', ')}, memory ${(process.memoryUsage.rss() / 1e9).toFixed(1)} GB`);
