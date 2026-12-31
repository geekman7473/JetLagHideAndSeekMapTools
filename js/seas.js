// Outlines of the world's seas, loaded when first needed. They are good to about 2 km.
import { Shapes } from './shapes.js';

let seas = null;
export const loadSeas = async () => (seas ??= new Shapes((await import('../data/seas.js')).default.map(([name, rings]) => ({ name, closed: true,
  parts: rings.map((r) => Array.from({ length: r.length / 2 }, (_, i) => [r[2 * i] / 100, r[2 * i + 1] / 100])) }))));
