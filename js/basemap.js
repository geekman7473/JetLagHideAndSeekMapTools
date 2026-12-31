// OpenStreetMap drawn from vector tiles, so labels can be shown in English.
// (The standard OSM picture tiles only have each country's own language.)
/* global L */
const STYLE = 'https://tiles.openfreemap.org/styles/bright';
const ENGLISH = ['coalesce', ['get', 'name_en'], ['get', 'name:en'], ['get', 'name:latin'], ['get', 'name']];

function inEnglish(style) {
  // The app draws its own stations, so the map's own icons would only repeat them.
  style.layers = style.layers.filter((l) => l.id !== 'poi_transit');
  for (const l of style.layers) {
    if (JSON.stringify(l.layout?.['text-field'] ?? '').includes('name')) l.layout['text-field'] = ENGLISH;
  }
  return style;
}

const script = (src) => new Promise((resolve, reject) => {
  document.head.append(Object.assign(document.createElement('script'), { src, onload: resolve, onerror: reject }));
});

export async function addBasemap(map) {
  try {
    const [gl, style] = await Promise.all([
      import('../vendor/maplibre/maplibre-gl.js'),
      fetch(STYLE).then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.status)))),
    ]);
    gl.setWorkerUrl(new URL('../vendor/maplibre/maplibre-gl-worker.js', import.meta.url).href);
    globalThis.maplibregl = gl; // the Leaflet bridge looks for this global
    await script('vendor/maplibre/leaflet-maplibre-gl.js');
    L.maplibreGL({ style: inEnglish(style) }).addTo(map);
  } catch (err) {
    console.warn('Vector map unavailable, using picture tiles with local names.', err);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(map);
  }
}
