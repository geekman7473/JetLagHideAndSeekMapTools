// The places that Matching and Measuring questions ask about, from the rules sheet.
//
// `find` lists the OpenStreetMap tags that mark such a place. `doubt` gives a reason to
// leave a place unticked at first; players can tick it again. `margin` is how far beyond
// the play area (km) to look first when places outside it count, and `most` how far at
// the very most. `limit` is the widest area (km) the category can load for.
// `care` is a warning for players. `least` lets them leave out small ones: `of` is what is
// compared (`high` in metres or `size` in square metres, null if unknown) and `field` where
// the question keeps the limit. Places marked `sure` count whatever their size.

const said = (tags, ...keys) => keys.map((k) => tags[k] ?? '').join(' ').toLowerCase();

const EVEREST = 8849;
/** Metres above sea level, or null if missing or impossible. The tag is in metres unless it says feet. */
export const metresHigh = (ele) => {
  const [, n, feet] = /^\s*(-?\d+(?:\.\d+)?)\s*(ft|feet|')?/i.exec(ele ?? '') ?? [];
  const m = Number(n) * (feet ? 0.3048 : 1);
  return m <= EVEREST ? m : null;
};

const poi = (label, one, find, more = {}) => ({ label, one, kind: 'points', find, margin: 5, most: 1000, ...more });
const border = (nth, label, one, margin) => ({ label, one, kind: 'borders', nth, margin, most: 1500, asks: 'measuring' });
const division = (nth, label) => ({ label, one: 'area', kind: 'division', nth, asks: 'matching' });

export const CATEGORIES = {
  airport: poi('Commercial airport', 'airport', [['aeroway', 'aerodrome']], {
    group: 'Transit', need: 'iata', margin: 80, terminals: true,
    keys: ['iata', 'aerodrome', 'aerodrome:type', 'access', 'military', 'landuse'],
    detail: (t) => t.iata,
    doubt: (t) => (t.military || /military/.test(said(t, 'aerodrome', 'aerodrome:type', 'landuse')) || /\b(air (force|reserve|national guard) (base|station)|army|naval)\b/i.test(t.name) ? 'military'
      : /private/.test(said(t, 'aerodrome', 'aerodrome:type', 'access')) ? 'private'
        : !/^[A-Z]{3}$/.test(t.iata) || /airstrip|airfield|gliding/.test(said(t, 'aerodrome')) ? 'airfield' : ''),
  }),
  line: { label: 'Transit line', one: 'line', group: 'Transit', kind: 'line', asks: 'matching' },
  letters: { label: "Station's name length", one: 'station', group: 'Transit', kind: 'letters', asks: 'matching' },
  street: { label: 'Street or path', one: 'street', group: 'Transit', kind: 'street', asks: 'matching' },
  highspeed: { label: 'High-speed train line', one: 'high-speed line', group: 'Transit', kind: 'highspeed', margin: 100, most: 1500, asks: 'measuring' },
  station: poi('Rail station', 'rail station', [['railway', 'station|halt'], ['station', 'subway|light_rail|monorail']], {
    group: 'Transit', asks: 'measuring', margin: 10, keys: ['railway', 'station', 'usage', 'disused', 'abandoned'],
    detail: (t) => ({ subway: 'metro', light_rail: 'light rail', monorail: 'monorail', funicular: 'funicular' })[t.station] ?? '',
    doubt: (t) => (/miniature|tourism/.test(said(t, 'station', 'usage')) ? 'tourist railway' : t.disused === 'yes' || t.abandoned === 'yes' ? 'closed' : ''),
  }),

  admin1: { ...division(1, '1st admin. division (state)'), group: 'Administrative divisions' },
  admin2: { ...division(2, '2nd admin. division (county)'), group: 'Administrative divisions' },
  admin3: { ...division(3, '3rd admin. division (city or town)'), group: 'Administrative divisions' },
  admin4: { ...division(4, '4th admin. division (borough)'), group: 'Administrative divisions' },
  border0: { ...border(0, 'International border', 'international border', 100), group: 'Borders' },
  border1: { ...border(1, '1st admin. division border (state)', 'border', 60), group: 'Borders' },
  border2: { ...border(2, '2nd admin. division border (county)', 'border', 30), group: 'Borders' },
  border3: { ...border(3, '3rd admin. division border (city or town)', 'border', 10), group: 'Borders' },
  border4: { ...border(4, '4th admin. division border (borough)', 'border', 5), group: 'Borders' },

  mountain: poi('Mountain', 'mountain', [['natural', 'peak|volcano']], {
    group: 'Nature', margin: 20, keys: ['ele'], high: (t) => metresHigh(t.ele),
    least: { of: 'high', field: 'minHigh', ask: 'Leave out mountains lower than', unknown: 'height unknown', none: 'No mountain here is that high.' },
    care: 'Careful: the rulebook counts anything your maps app correctly calls a mountain, and gives no minimum height. This list comes from OpenStreetMap and can include small hills, so agree on what counts before you ask.',
  }),
  landmass: { label: 'Landmass', one: 'landmass', group: 'Nature', kind: 'landmass', limit: 500, asks: 'matching' },
  park: poi('Park', 'park', [['leisure', 'park'], ['boundary', 'national_park']], { group: 'Nature' }),
  sealevel: { label: 'Sea level', one: 'sea level', group: 'Nature', kind: 'height', asks: 'measuring' },
  water: {
    label: 'Body of water', one: 'body of water', group: 'Nature', kind: 'water', margin: 5, most: 300, limit: 450, asks: 'measuring',
    least: { of: 'size', field: 'minSize', ask: 'Leave out lakes and bays smaller than', unknown: 'size unknown', none: 'No water here is that large.' },
  },
  coast: { label: 'Coastline', one: 'coast', group: 'Nature', kind: 'coast', margin: 50, most: 300, limit: 1000, asks: 'measuring' },

  themepark: poi('Amusement park', 'amusement park', [['tourism', 'theme_park']], { group: 'Places of interest', margin: 40 }),
  zoo: poi('Zoo', 'zoo', [['tourism', 'zoo']], {
    group: 'Places of interest', margin: 40, keys: ['zoo'], doubt: (t) => (/petting/.test(said(t, 'zoo')) ? 'petting zoo' : ''),
  }),
  aquarium: poi('Aquarium', 'aquarium', [['tourism', 'aquarium']], { group: 'Places of interest', margin: 60 }),
  golf: poi('Golf course', 'golf course', [['leisure', 'golf_course']], {
    group: 'Places of interest', margin: 15, keys: ['golf'],
    doubt: (t) => (/driving range/i.test(t.name) || /driving_range/.test(said(t, 'golf')) ? 'driving range' : /\bmini/i.test(t.name) ? 'mini golf' : ''),
  }),
  museum: poi('Museum', 'museum', [['tourism', 'museum']], { group: 'Places of interest' }),
  cinema: poi('Movie theatre', 'movie theatre', [['amenity', 'cinema']], { group: 'Places of interest', margin: 10 }),
  hospital: poi('Hospital', 'hospital', [['amenity', 'hospital']], { group: 'Public utilities', margin: 10 }),
  library: poi('Library', 'library', [['amenity', 'library']], { group: 'Public utilities' }),
  consulate: poi('Foreign consulate', 'consulate', [['office', 'diplomatic'], ['amenity', 'embassy']], {
    group: 'Public utilities', margin: 60, keys: ['diplomatic', 'consulate', 'embassy', 'country'],
    detail: (t) => (/embassy/.test(said(t, 'diplomatic', 'amenity')) ? 'embassy' : ''),
    doubt: (t) => (/honou?rary/i.test(said(t, 'consulate', 'diplomatic', 'name')) ? 'honorary' : ''),
  }),
};

/** Category ids a question type may ask about, grouped as [[group, [id]]]. */
export function categoriesFor(type) {
  const groups = new Map();
  for (const [id, c] of Object.entries(CATEGORIES)) {
    if (c.asks && c.asks !== type) continue;
    if (!groups.has(c.group)) groups.set(c.group, []);
    groups.get(c.group).push(id);
  }
  return [...groups];
}

// OpenStreetMap numbers divisions 2 (country) to 11 (neighbourhood), and each country uses
// them its own way. These are the usual levels for each question, best first.
const LEVELS = [[2], [4, 3], [6, 5], [8, 7, 5], [9, 10, 11, 7]];
export const levelFor = (nth, present) => LEVELS[nth].find((l) => present.includes(l)) ?? null;
