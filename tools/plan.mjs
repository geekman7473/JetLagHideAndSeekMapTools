// Shares the regions out over jobs of about equal size, as JSON for a GitHub Actions matrix.
//   node tools/plan.mjs [region id]...   (all regions if none are named)
import { readFileSync } from 'node:fs';

const JOB_MB = 2200, EXTRA_MB = 40; // the second is for starting and finishing a region, however small
const wanted = process.argv.slice(2).flatMap((x) => x.split(/[\s,]+/)).filter(Boolean);
const all = JSON.parse(readFileSync(new URL('./regions.json', import.meta.url)));
const unknown = wanted.filter((id) => !all.some((r) => r.id === id));
if (unknown.length) throw new Error(`Not in tools/regions.json: ${unknown.join(', ')}`);

const jobs = [];
for (const r of all.filter((r) => !wanted.length || wanted.includes(r.id)).sort((a, b) => b.mb - a.mb)) {
  const size = r.mb + EXTRA_MB;
  let job = jobs.find((j) => j.size + size <= JOB_MB);
  if (!job) jobs.push(job = { size: 0, ids: [] });
  job.size += size;
  job.ids.push(r.id);
}
console.log(JSON.stringify(jobs.map(({ ids }, i) => ({ name: `${i + 1} (${ids[0]}${ids.length > 1 ? ` and ${ids.length - 1} more` : ''})`, number: i + 1, regions: ids.join(' ') }))));
