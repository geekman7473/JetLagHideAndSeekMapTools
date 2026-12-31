// Builds the map files of one or more regions. Needs osmium-tool, and data from Geofabrik.
//   node tools/build.mjs <folder for the files> <region id>...
// Set PBF to a folder to keep downloads there and use those already in it.
import { spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { Extract } from './osm.mjs';
import { packRegion, chooseBus, FILTERS, WATER_FILTERS, NAMED, BUS_FILTERS, FORMAT } from './pack.mjs';

const SOURCE = 'https://download.geofabrik.de/';
const [, , out, ...ids] = process.argv;
const regions = JSON.parse(readFileSync(new URL('./regions.json', import.meta.url)));
const since = (t) => `${((Date.now() - t) / 1000).toFixed(1)} s`;

/** Runs osmium. With `into`, hands it each line of what osmium prints. */
function osmium(args, into) {
  // `getid` gives code 1 and no message if something was not found, such as stops past the region's edge.
  const fine = (code, trouble) => !code || (args[0] === 'getid' && code === 1 && !trouble.trim());
  return new Promise((resolve, reject) => {
    const run = spawn('osmium', args, { stdio: ['ignore', into ? 'pipe' : 'ignore', 'pipe'] });
    let rest = '', trouble = '';
    run.stderr.setEncoding('utf8').on('data', (text) => { trouble = (trouble + text).slice(-2000); });
    run.stdout?.setEncoding('utf8').on('data', (text) => {
      const lines = (rest + text).split('\n');
      rest = lines.pop();
      lines.forEach(into);
    });
    run.on('error', reject);
    run.on('close', (code) => (fine(code, trouble) ? resolve(rest && into(rest)) : reject(new Error(`osmium ${args[0]} failed (${code}): ${trouble}`))));
  });
}
const TEXT = ['-f', 'opl,add_metadata=false', '-o', '-'];
const read = (osm, file) => osmium(['add-locations-to-ways', '--keep-member-nodes', file, ...TEXT], (line) => osm.add(line));

async function download(path, file) {
  for (let left = 3; ; left--) {
    try {
      const res = await fetch(SOURCE + path);
      if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
      await pipeline(Readable.fromWeb(res.body), createWriteStream(file));
      return;
    } catch (err) {
      rmSync(file, { force: true });
      if (left <= 1) throw err;
      console.log(`  ${err.message}. Trying again in a minute.`);
      await new Promise((done) => setTimeout(done, 60_000));
    }
  }
}

async function build({ id, path }, work) {
  const from = process.env.PBF, source = join(from || work, `${id.replaceAll('/', '-')}.osm.pbf`), file = (name) => join(work, name);
  let t = Date.now();
  if (!from || !existsSync(source)) await download(path, source);
  console.log(`${id}: downloaded in ${since(t)}`);
  t = Date.now();
  const buses = new Extract();
  await Promise.all([
    osmium(['tags-filter', source, ...FILTERS, '-O', '-o', file('main.osm.pbf')]),
    osmium(['tags-filter', source, ...WATER_FILTERS, '-O', '-o', file('water.osm.pbf')])
      .then(() => osmium(['tags-filter', file('water.osm.pbf'), ...NAMED, '-O', '-o', file('lakes.osm.pbf')])),
    osmium(['tags-filter', '-R', source, ...BUS_FILTERS, ...TEXT], (line) => buses.add(line)),
  ]);
  const chosen = chooseBus(buses), osm = new Extract();
  if (chosen.size) {
    writeFileSync(file('ids.txt'), [...chosen.keys()].map((r) => `r${r}`).join('\n'));
    await osmium(['getid', '-r', source, '-i', file('ids.txt'), '-O', '-o', file('bus.osm.pbf')]);
    await read(osm, file('bus.osm.pbf'));
  }
  const date = await stamp(source);
  if (!from) rmSync(source);
  await read(osm, file('main.osm.pbf'));
  await read(osm, file('lakes.osm.pbf'));
  console.log(`${id}: filtered in ${since(t)}, ${osm.all.size.toLocaleString()} things`);
  t = Date.now();
  const parts = packRegion(osm, chosen), folder = join(out, id), bytes = {};
  mkdirSync(folder, { recursive: true });
  for (const [name, data] of Object.entries(parts)) {
    const zipped = gzipSync(JSON.stringify(data), { level: 9 });
    bytes[name] = zipped.length;
    writeFileSync(join(folder, `${name}.json.gz`), zipped);
  }
  writeFileSync(join(folder, 'about.json'), JSON.stringify({ format: FORMAT, id, date, bytes }));
  console.log(`${id}: packed in ${since(t)}, ${Object.entries(bytes).map(([k, n]) => `${k} ${(n / 1e6).toFixed(2)} MB`).join(', ')}, memory ${(process.memoryUsage.rss() / 1e9).toFixed(1)} GB`);
}

/** The day the data is from. */
async function stamp(file) {
  let text = '';
  await osmium(['fileinfo', '-g', 'header.option.osmosis_replication_timestamp', file], (line) => { text += line; });
  return /^\d{4}-\d\d-\d\d/.exec(text)?.[0] ?? new Date().toISOString().slice(0, 10);
}

const failed = [];
for (const id of ids) {
  const region = regions.find((r) => r.id === id), work = mkdtempSync(join(tmpdir(), 'region-'));
  try {
    if (!region) throw new Error('not in tools/regions.json');
    await build(region, work);
  } catch (err) {
    failed.push(id);
    console.error(`${id}: ${err.stack}`);
  } finally { rmSync(work, { recursive: true, force: true }); }
}
if (failed.length) { console.error(`Not built: ${failed.join(', ')}`); process.exitCode = 1; }
