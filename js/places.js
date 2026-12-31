// Finds places by name and fetches their official boundaries.
import { ringsFromGeoJSON, boxRing, areaKm2 } from './area.js';

const NOMINATIM = 'https://nominatim.openstreetmap.org';
const KIND = {
  country: 'Country', state: 'State', province: 'Province', region: 'Region', county: 'County', city: 'City',
  town: 'Town', village: 'Village', municipality: 'Municipality', borough: 'Borough', district: 'District', suburb: 'District',
};
const kindOf = (k) => KIND[k] ?? 'Area';

async function getJson(url, signal) {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** Suggestions while typing. Names come back in English. */
export async function searchPlaces(text, signal) {
  const layers = ['city', 'county', 'state', 'country', 'district'].map((l) => `&layer=${l}`).join('');
  const { features } = await getJson(`https://photon.komoot.io/api/?q=${encodeURIComponent(text)}&lang=en&limit=10${layers}`, signal);
  const seen = new Set();
  return features.map(({ properties: p }) => ({
    id: p.osm_type + p.osm_id, name: p.name, kind: kindOf(p.osm_value in KIND ? p.osm_value : p.type), extent: p.extent,
    detail: [p.county, p.state, p.country].filter((x, i, all) => x && x !== p.name && all.indexOf(x) === i).join(', '),
  }))
    .filter((p) => p.name && !seen.has(p.id) && seen.add(p.id))
    // Points have no boundary, so list them after places that do.
    .sort((a, b) => a.id.startsWith('N') - b.id.startsWith('N')).slice(0, 6);
}

/** Boundary of a search result. `threshold` is how many degrees of detail to drop. */
export async function placeArea(place, signal) {
  const [w, n, e, s] = place.extent ?? [0, 1, 1, 0];
  const threshold = Math.min(0.02, Math.max(0.00003, Math.max(Math.abs(e - w), Math.abs(n - s)) / 2500));
  const [hit] = await getJson(`${NOMINATIM}/lookup?osm_ids=${place.id}&format=jsonv2&addressdetails=1&accept-language=en` +
    `&polygon_geojson=1&polygon_threshold=${threshold.toFixed(5)}`, signal);
  if (!hit) throw new Error('not found');
  const area = toArea(hit, place.name);
  return { ...area, levels: levelsOf(hit, area) };
}

// Nominatim's reverse lookup returns the division of a given size around a point.
const LEVELS = [
  { zoom: 10, threshold: 0.0002, keys: ['city', 'town', 'municipality', 'village'] },
  { zoom: 8, threshold: 0.0008, keys: ['county', 'state_district'] },
  { zoom: 5, threshold: 0.004, keys: ['state', 'province', 'region'] },
  { zoom: 3, threshold: 0.02, keys: ['country'] },
];

function levelsOf(hit, area) {
  const own = { name: area.name, kind: area.kind, id: area.id };
  const above = [];
  for (const { zoom, keys } of LEVELS) {
    const key = keys.find((k) => hit.address?.[k]);
    const name = key && hit.address[key];
    // New York is both a city and a state, so compare the kind as well.
    const kind = kindOf(key);
    if (name && ![own, ...above].some((l) => l.name === name && (l.kind === kind || kind === 'City'))) {
      above.push({ name, kind, zoom, at: [+hit.lat, +hit.lon] });
    }
  }
  return [own, ...above];
}

export async function levelArea(level, signal) {
  const { threshold } = LEVELS.find((l) => l.zoom === level.zoom);
  const hit = await getJson(`${NOMINATIM}/reverse?lat=${level.at[0]}&lon=${level.at[1]}&zoom=${level.zoom}&format=jsonv2` +
    `&accept-language=en&polygon_geojson=1&polygon_threshold=${threshold}`, signal);
  return toArea(hit, level.name);
}

function toArea(hit, fallbackName) {
  let rings = ringsFromGeoJSON(hit.geojson);
  const exact = rings.length > 0;
  if (!exact) {
    let [s, n, w, e] = hit.boundingbox.map(Number);
    if (n - s < 0.02) { s -= 0.05; n += 0.05; w -= 0.07; e += 0.07; }
    rings = [boxRing({ s, w, n, e })];
  }
  return { id: hit.osm_type[0].toUpperCase() + hit.osm_id, name: hit.name || fallbackName, kind: kindOf(hit.addresstype), rings: tidy(rings), exact, at: [+hit.lat, +hit.lon] };
}

/** Long coastlines have thousands of islets; keep the parts that matter. */
function tidy(rings) {
  if (rings.length <= 300) return rings;
  return rings.map((r) => [areaKm2([{ pts: r.pts }]), r]).sort((a, b) => b[0] - a[0]).slice(0, 300).map(([, r]) => r);
}
