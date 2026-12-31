// OpenStreetMap stores each place's local name plus translations. This picks a
// name English speakers can read, falling back to a romanised one.
// Chinese needs a 300 KB dictionary, fetched only when some name calls for it.
let pinyin = null;
const HAN = /[\u4e00-\u9fff]+/g;
export async function prepareFor(texts) {
  if (!pinyin && texts.some((t) => t.search(HAN) >= 0)) {
    ({ pinyin } = await import('../vendor/pinyin-pro/pinyin-pro.js').catch(() => ({ pinyin: null })));
  }
}

const ROMANISED = /^(-Latn|_rm$|_pinyin$)|(-Latn|_rm|_pinyin)(-|$)/;

export function readable(tags, key = 'name') {
  const local = tags[key] ?? '';
  const en = tags[`${key}:en`] || (key === 'name' && tags.int_name);
  if (en) return en;
  if (isLatin(local)) return local;
  const roman = Object.keys(tags).find((k) => k.startsWith(`${key}:`) && ROMANISED.test(k.slice(key.length)));
  return roman ? tags[roman] : local;
}

export const isLatin = (text) => !/[^\u0000-\u024f\u1e00-\u1eff\u2000-\u206f]/.test(text);
export const isJapanese = (text) => /[\u3040-\u30ff]/.test(text);

const table = (letters, sounds) => Object.fromEntries([...letters].map((c, i) => [c, sounds.split(' ')[i].replace('-', '')]));
const LETTERS = {
  ...table('абвгґдежзийіїєклмнопрстуфхцчшщъыьэюяёђјљњћџўқғәөұүһңѓќѕ',
    'a b v g g d e zh z i y i yi ye k l m n o p r s t u f kh ts ch sh shch - y - e yu ya yo dj j lj nj c dz u q gh a o u u h ng gj kj dz'),
  ...table('αβγδεζηθικλμνξοπρσςτυφχψωάέήίόύώϊϋΐΰ', 'a v g d e z i th i k l m n x o p r s s t y f ch ps o a e i i o y o i y i y'),
};
const HANGUL = [
  'g kk n d tt r m b pp s ss - j jj ch k t p h'.split(' '),
  'a ae ya yae eo e yeo ye o wa wae oe yo u wo we wi yu eu ui i'.split(' '),
  '- k k k n n n t l k m l l l p l m p p t t ng t t k t p t'.split(' '),
].map((row) => row.map((x) => x.replace('-', '')));

const capital = (w) => w.charAt(0).toUpperCase() + w.slice(1);

/** Approximate spelling in Latin letters, for names OpenStreetMap has no English for. */
export function romanise(text, japanese = false) {
  let out = '';
  // Japanese reads the same characters differently, so pinyin would mislead there.
  const spelled = japanese || !pinyin ? text : text.replace(HAN, (run) =>
    ` ${pinyin(run, { toneType: 'none', type: 'array' }).map(capital).join(' ')} `);
  for (const c of spelled.normalize('NFC')) {
    const code = c.codePointAt(0), low = c.toLowerCase();
    if (low in LETTERS) out += c === low ? LETTERS[low] : capital(LETTERS[low]);
    else if (code >= 0xac00 && code <= 0xd7a3) {
      const n = code - 0xac00;
      out += HANGUL[0][Math.floor(n / 588)] + HANGUL[1][Math.floor((n % 588) / 28)] + HANGUL[2][n % 28];
    } else out += c;
  }
  return out.replace(/\s+/g, ' ').replace(/ ([)）,，])/g, '$1').trim().split(' ').map(capital).join(' ');
}
