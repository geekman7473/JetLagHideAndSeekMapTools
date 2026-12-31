// Reads OpenStreetMap's own file format, PBF, from a file or a web address, any part of it at a time.
// Such a file is a row of "blobs", each a zipped block of nodes (points), ways (lines) or relations (groups).
// The layout is described at https://wiki.openstreetmap.org/wiki/PBF_Format.
import { open } from 'node:fs/promises';
import { inflateSync, zstdDecompressSync } from 'node:zlib';

export const NODES = 2, WAYS = 3, RELATIONS = 4;
const MARK = Buffer.from('\x0a\x07OSMData', 'latin1'); // how the header of every blob but the first starts, after its length
const HEADER_MOST = 256;

/* ---------- Getting bytes ---------- */

const pause = (ms) => new Promise((done) => setTimeout(done, ms));

/** { url, size, read(from, to) } for a file or an address. Follows "latest" to the file of that day, and stays with it. */
export async function openSource(where) {
  if (!/^https?:/.test(where)) {
    const file = await open(where), { size } = await file.stat();
    return { url: where, size, read: async (from, to) => (await file.read(Buffer.allocUnsafe(Math.min(to, size) - from), 0, Math.min(to, size) - from, from)).buffer, close: () => file.close() };
  }
  const head = await insist(async () => {
    const res = await fetch(where, { method: 'HEAD' });
    if (!res.ok) throw new Error(`${where}: HTTP ${res.status}`);
    return res;
  });
  const size = +head.headers.get('content-length'), { url } = head;
  if (!size || head.headers.get('accept-ranges') !== 'bytes') throw new Error(`${url} does not give out parts of the file.`);
  const read = (from, to) => insist(async () => {
    const end = Math.min(to, size), res = await fetch(url, { headers: { range: `bytes=${from}-${end - 1}` }, signal: AbortSignal.timeout(300_000) });
    if (res.status !== 206) { await res.body?.cancel(); throw new Error(`${url}: HTTP ${res.status}`); }
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length !== end - from) throw new Error(`${url}: ${bytes.length} bytes instead of ${end - from}`);
    return bytes;
  });
  return { url, size, read, close() {} };
}

/** Tries a few times, waiting longer each time. A server that refuses the connection means it: that is tried only once more. */
async function insist(work) {
  for (let n = 1; ; n++) {
    try { return await work(); } catch (err) {
      const why = err.cause?.code ?? err.message;
      if (n >= (why === 'ECONNREFUSED' ? 2 : 6)) throw new Error(`Gave up after ${n} tries: ${why}`, { cause: err });
      console.log(`  ${why}. Trying again.`);
      await pause(2000 * 2 ** n);
    }
  }
}

/* ---------- Blobs ---------- */

// The reader of numbers below leaves the place after the number here. That is much faster than returning both.
let at = 0;
function varint(b, p) {
  let c = b[p++], v = c & 127;
  if (c > 127) { c = b[p++]; v |= (c & 127) << 7;
    if (c > 127) { c = b[p++]; v |= (c & 127) << 14;
      if (c > 127) { c = b[p++]; v |= (c & 127) << 21;
        for (let unit = 268435456; c > 127; unit *= 128) { c = b[p++]; v += (c & 127) * unit; } } } }
  at = p;
  return v;
}
const signed = (v) => (v % 2 ? -(v + 1) / 2 : v / 2);

/** Calls `visit(field, value, from, to)` for each field of a message: a number, or a range of bytes. */
function fields(b, p, end, visit) {
  while (p < end) {
    const tag = varint(b, p), kind = tag & 7;
    if (kind === 0) { const v = varint(b, at); p = at; visit(tag >>> 3, v, 0, 0); }
    else if (kind === 2) { const n = varint(b, at), from = at; p = from + n; visit(tag >>> 3, 0, from, p); }
    else p = at + (kind === 1 ? 8 : 4);
  }
}

/** Where the blob that starts at `start` has its data, or null if there is no blob or its header is cut off. */
function headerAt(b, start) {
  if (start + 4 > b.length) return null;
  const from = start + 4, to = from + b.readUInt32BE(start);
  if (to > b.length || to - from > HEADER_MOST) return null;
  let size = -1, type = '';
  fields(b, from, to, (f, v, s, e) => { if (f === 1) type = b.latin1Slice(s, e); else if (f === 3) size = v; });
  return size < 0 ? null : { type, from: to, to: to + size };
}

function unzip(b, from, to) {
  let out = null;
  fields(b, from, to, (f, v, s, e) => {
    if (f === 1) out = b.subarray(s, e);
    else if (f === 3) out = inflateSync(b.subarray(s, e));
    else if (f === 7) out = zstdDecompressSync(b.subarray(s, e));
    else if (f > 3) throw new Error('This file is zipped in a way that is not supported here.');
  });
  return out;
}

/**
 * The blocks whose blobs start in [from, to). Neighbouring ranges together give every block once, wherever they
 * are cut. `ahead` may hold the bytes of the range already, HEADER_MOST longer than the range.
 */
export async function* blocksIn(source, from, to, ahead = null) {
  let b = await (ahead ?? source.read(from, Math.min(source.size, to + HEADER_MOST)));
  let start = b.indexOf(MARK, 4) - 4;
  if (!from) start = 0;
  if (start < 0) return;
  while (from + start < Math.min(to, source.size)) {
    const h = headerAt(b, start);
    if (!h) throw new Error(`${source.url} is damaged at ${from + start}.`);
    if (h.to > b.length) b = Buffer.concat([b, await source.read(from + b.length, Math.min(source.size, from + h.to + HEADER_MOST))]);
    if (h.type === 'OSMData') yield { at: from + start, end: from + h.to, block: new Block(unzip(b, h.from, h.to)) };
    start = h.to;
  }
}
export const chunkOf = (source, from, to) => source.read(from, Math.min(source.size, to + HEADER_MOST));

/** The day the data is from, and whether the file is in the order this needs. */
export async function readHeader(source) {
  const b = await source.read(0, Math.min(source.size, 65536)), h = headerAt(b, 0), out = { date: null, sorted: false };
  if (h?.type !== 'OSMHeader') throw new Error(`${source.url} is not an OpenStreetMap file.`);
  const data = unzip(b, h.from, h.to);
  fields(data, 0, data.length, (f, v, s, e) => {
    if (f === 32) out.date = new Date(v * 1000).toISOString().slice(0, 10);
    else if (f === 5 && data.latin1Slice(s, e) === 'Sort.Type_then_ID') out.sorted = true;
  });
  return out;
}

/** Where the ways and the relations start. The file has all nodes first, then the ways, then the relations. */
export async function sections(source) {
  const first = async (kind) => {
    let lo = 0, hi = source.size; // blocks before `lo` are of an earlier kind, those from `hi` on are not
    const next = async (p) => { for (let q = p; q < source.size; q += 4e6) for await (const x of blocksIn(source, q, Math.min(q + 4e6, source.size))) return x; return null; };
    while (hi - lo > 1e7) {
      const middle = Math.floor((lo + hi) / 2), x = await next(middle);
      if (x && x.block.kind < kind) lo = x.end; else hi = middle;
    }
    for await (const x of blocksIn(source, lo, source.size, source.read(lo, Math.min(source.size, hi + 1e7)))) if (x.block.kind >= kind) return x.at;
    return source.size;
  };
  const [ways, relations] = await Promise.all([first(WAYS), first(RELATIONS)]);
  return { ways, relations };
}

/* ---------- Blocks ---------- */

/** One unzipped block. */
export class Block {
  constructor(data) {
    this.data = data;
    this.groups = []; // [kind, from, to]
    this.granularity = 100; this.lat0 = 0; this.lng0 = 0;
    let table = [0, 0], count = 0;
    fields(data, 0, data.length, (f, v, s, e) => {
      if (f === 1) table = [s, e];
      else if (f === 2 && e > s) this.groups.push([data[s] >>> 3, s, e]);
      else if (f === 17) this.granularity = v;
      else if (f === 19) this.lat0 = v;
      else if (f === 20) this.lng0 = v;
    });
    // Strings are kept as places in the data, and only read when asked for.
    for (let p = table[0]; p < table[1]; count++) { const n = varint(data, p + 1); p = at + n; }
    this.from = new Uint32Array(count); this.to = new Uint32Array(count);
    for (let p = table[0], i = 0; p < table[1]; i++) { const n = varint(data, p + 1); this.from[i] = at; this.to[i] = p = at + n; }
    this.texts = new Array(count);
    this.known = new Int8Array(count); // for `look`: 1 if a key is of interest, -1 if not
  }
  get kind() { return Math.max(0, ...this.groups.map(([k]) => (k === 1 ? NODES : k))); }
  text(i) { return (this.texts[i] ??= this.data.utf8Slice(this.from[i], this.to[i])); }

  isKey(i, looks) { return (this.known[i] ||= looks.has(this.text(i)) ? 1 : -1) > 0; }

  /**
   * Calls `visit(id, lat, lng, looksRight, tags)` for each node, with positions in 0.0000001 degrees. `looksRight` says
   * whether some tag is of interest: `looks` is a map, key -> set of values. nodeTags(tags) gives all tags, 0 if none.
   */
  nodes(looks, visit) {
    const b = this.data, whole = this.granularity === 100 && !this.lat0 && !this.lng0;
    const place = (v, zero) => (whole ? v : Math.round((zero + this.granularity * v) / 100));
    for (const [kind, from, to] of this.groups) {
      if (kind !== NODES) throw new Error('The file is not sorted the way this needs, or has nodes stored one by one.');
      fields(b, from, to, (g, _, s, e) => {
        if (g !== 2) return;
        let ids = 0, idsEnd = 0, lats = 0, lngs = 0, kv = 0, kvEnd = 0;
        fields(b, s, e, (f, v, p, q) => {
          if (f === 1) { ids = p; idsEnd = q; } else if (f === 8) lats = p; else if (f === 9) lngs = p; else if (f === 10) { kv = p; kvEnd = q; }
        });
        let id = 0, lat = 0, lng = 0;
        while (ids < idsEnd) {
          let v = varint(b, ids); ids = at; id += signed(v);
          v = varint(b, lats); lats = at; lat += signed(v);
          v = varint(b, lngs); lngs = at; lng += signed(v);
          let tags = 0, good = false;
          if (kv < kvEnd) {
            if (!b[kv]) kv++;
            else {
              tags = kv;
              for (;;) {
                const k = varint(b, kv); kv = at;
                if (!k) break;
                const w = varint(b, kv); kv = at;
                if (!good && this.isKey(k, looks) && looks.get(this.text(k)).has(this.text(w))) good = true;
              }
            }
          }
          visit(id, place(lat, this.lat0), place(lng, this.lng0), good, tags);
        }
      });
    }
  }
  nodeTags(p) {
    const b = this.data, out = {};
    if (!p) return out;
    for (;;) { const k = varint(b, p); p = at; if (!k) return out; out[this.text(k)] = this.text(varint(b, p)); p = at; }
  }

  /** Whether some tag of a way or relation is of interest. */
  look(looks, k, kEnd, v) {
    const b = this.data;
    while (k < kEnd) {
      const key = varint(b, k); k = at;
      const value = varint(b, v); v = at;
      if (this.isKey(key, looks) && looks.get(this.text(key)).has(this.text(value))) return true;
    }
    return false;
  }
  tags(k, kEnd, v) {
    const b = this.data, out = {};
    while (k < kEnd) { const key = varint(b, k); k = at; out[this.text(key)] = this.text(varint(b, v)); v = at; }
    return out;
  }

  /** Calls `visit(id, looksRight, tags, from, to)` for each way. The nodes are bytes [from, to) of `data`; see eachRef. */
  ways(looks, visit) {
    const b = this.data;
    for (const [kind, from, to] of this.groups) {
      if (kind !== WAYS) throw new Error('The file is not sorted the way this needs.');
      for (let p = from; p < to;) {
        varint(b, p); const n = varint(b, at); let q = at; const end = p = q + n;
        let id = 0, k = 0, kEnd = 0, v = 0, refs = 0, refsEnd = 0;
        while (q < end) {
          const tag = varint(b, q);
          if ((tag & 7) === 0) { const x = varint(b, at); if (tag === 8) id = x; q = at; } else {
            const l = varint(b, at), s = at; q = s + l;
            if (tag === 18) { k = s; kEnd = q; } else if (tag === 26) v = s; else if (tag === 66) { refs = s; refsEnd = q; }
          }
        }
        visit(id, k < kEnd && this.look(looks, k, kEnd, v), () => this.tags(k, kEnd, v), refs, refsEnd);
      }
    }
  }

  /** Calls `visit(id, tags, members)` for the relations of interest; `members()` gives [type, id, role] of each. */
  relations(looks, visit) {
    const b = this.data;
    for (const [kind, from, to] of this.groups) {
      if (kind !== RELATIONS) throw new Error('The file is not sorted the way this needs.');
      fields(b, from, to, (g, _, s, e) => {
        let id = 0, k = 0, kEnd = 0, v = 0, roles = 0, ids = 0, types = 0, typesEnd = 0;
        fields(b, s, e, (f, x, p, q) => {
          if (f === 1) id = x; else if (f === 2) { k = p; kEnd = q; } else if (f === 3) v = p;
          else if (f === 8) roles = p; else if (f === 9) ids = p; else if (f === 10) { types = p; typesEnd = q; }
        });
        if (!this.look(looks, k, kEnd, v)) return;
        visit(id, this.tags(k, kEnd, v), () => {
          const out = [];
          let r = roles, i = ids, ref = 0;
          for (let t = types; t < typesEnd; t++) {
            const role = this.text(varint(b, r)); r = at;
            ref += signed(varint(b, i)); i = at;
            out.push(['nwr'[b[t]], ref, role]);
          }
          return out;
        });
      });
    }
  }
}

/** Calls `visit(node id)` for each node of a way. */
export function eachRef(b, p, end, visit) {
  for (let id = 0; p < end;) { id += signed(varint(b, p)); p = at; visit(id); }
}
