// Distances come from the "3. Thermometer" and "4. Radar" tabs of the rules sheet.
const MI = 1609.344;
const d = (mi, km, sizes = 'SML') => ({ mi, km, sizes });

export const RADAR = [
  d(0.25, 0.402), d(0.5, 0.805), d(1, 1.6), d(3, 4.8), d(5, 8),
  d(10, 16), d(25, 40), d(50, 80.5), d(100, 160.9),
];
export const THERMOMETER = [
  d(0.5, 0.805), d(3, 4.8), d(10, 16, 'ML'), d(50, 80, 'L'),
];
// The sheet does not give the hiding-zone size; these are the published rules.
export const ZONE = { S: { mi: 0.25, km: 0.4 }, M: { mi: 0.25, km: 0.4 }, L: { mi: 0.5, km: 0.8 } };

export const toMetres = (value, units) => value * (units === 'mi' ? MI : 1000);
export const fromMetres = (m, units) => m / (units === 'mi' ? MI : 1000);

// Heights and sizes go with the distance units. Each is [name, in metres or square metres].
const SMALLER = { high: { mi: ['ft', 0.3048], km: ['m', 1] }, size: { mi: ['acres', 4046.8564224], km: ['hectares', 10_000] } };
export const unitOf = (what, units) => SMALLER[what][units][0];
export const toUnit = (what, v, units) => v / SMALLER[what][units][1];
export const fromUnit = (what, v, units) => v * SMALLER[what][units][1];
export const formatIn = (what, v, units) => {
  const n = toUnit(what, v, units);
  return `${(what === 'size' && n < 10 ? Number(n.toFixed(1)) : Math.round(n)).toLocaleString()} ${unitOf(what, units)}`;
};
export const formatHeight = (m, units) => formatIn('high', m, units);

export function formatDistance(m, units) {
  const v = fromMetres(m, units);
  if (units === 'km' && v < 1) return `${Math.round(m)} m`;
  return `${Number(v.toFixed(v < 10 ? 2 : 1))} ${units}`;
}

// The question types: their two answers, the first being the "inside" one, and colours.
const kind = (name, colour, answers) => ({ name, colour, answers });
export const QUESTIONS = {
  matching: kind('Matching', '#a3226b', ['yes', 'no']),
  measuring: kind('Measuring', '#4f6b00', ['closer', 'further']),
  radar: kind('Radar', '#7a2fb5', ['yes', 'no']),
  thermometer: kind('Thermometer', '#d1412b', ['hotter', 'colder']),
};
export const SIDES = ['#0f766e', '#b45309']; // the two halves of the map before an answer
export const opposite = (q) => QUESTIONS[q.type].answers.find((a) => a !== q.answer);
