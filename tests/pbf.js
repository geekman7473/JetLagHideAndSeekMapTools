// Writes a small file in OpenStreetMap's format, to test the reading of large ones.
import { deflateSync } from 'node:zlib';

const varint = (n) => { const out = []; let v = BigInt(n); do { out.push(Number(v & 127n) | (v > 127n ? 128 : 0)); v >>= 7n; } while (v); return out; };
const zigzag = (n) => varint(n < 0 ? -2n * BigInt(n) - 1n : 2n * BigInt(n));
const num = (field, n) => [...varint(field << 3), ...varint(n)];
const bytes = (field, b) => Buffer.concat([Buffer.from([...varint((field << 3) | 2), ...varint(b.length)]), Buffer.from(b)]);
const steps = (list) => { let last = 0; return list.flatMap((n) => { const s = zigzag(n - last); last = n; return s; }); };
const deg = (v) => Math.round(v * 1e7);

function blob(type, data) {
  const body = Buffer.concat([Buffer.from(num(2, data.length)), bytes(3, deflateSync(data))]), head = Buffer.concat([bytes(1, Buffer.from(type)), Buffer.from(num(3, body.length))]);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(head.length);
  return Buffer.concat([size, head, body]);
}

/** `nodes` are [id, lat, lng, tags], `ways` [id, node ids, tags], `relations` [id, members as [type, id, role], tags]; each in order. */
export function writePbf({ nodes, ways, relations }, day, perBlock = 7) {
  const out = [blob('OSMHeader', Buffer.concat([bytes(4, Buffer.from('DenseNodes')), bytes(5, Buffer.from('Sort.Type_then_ID')), Buffer.from(num(32, Date.parse(day) / 1000))]))];
  const block = (list, group) => {
    for (let i = 0; i < list.length; i += perBlock) {
      const texts = [''], word = (s) => { if (!texts.includes(s)) texts.push(s); return texts.indexOf(s); };
      const made = group(list.slice(i, i + perBlock), word);
      out.push(blob('OSMData', Buffer.concat([bytes(1, Buffer.concat(texts.map((t) => bytes(1, Buffer.from(t))))), bytes(2, made)])));
    }
  };
  const tags = (t, word) => [bytes(2, Object.keys(t).flatMap((k) => varint(word(k)))), bytes(3, Object.values(t).flatMap((v) => varint(word(v))))];
  block(nodes, (some, word) => bytes(2, Buffer.concat([bytes(1, steps(some.map((n) => n[0]))), bytes(8, steps(some.map((n) => deg(n[1])))), bytes(9, steps(some.map((n) => deg(n[2])))),
    bytes(10, some.flatMap((n) => [...Object.entries(n[3] ?? {}).flatMap(([k, v]) => [...varint(word(k)), ...varint(word(v))]), 0]))])));
  block(ways, (some, word) => Buffer.concat(some.map(([id, refs, t = {}]) => bytes(3, Buffer.concat([Buffer.from(num(1, id)), ...tags(t, word), bytes(8, steps(refs))])))));
  block(relations, (some, word) => Buffer.concat(some.map(([id, members, t = {}]) => bytes(4, Buffer.concat([Buffer.from(num(1, id)), ...tags(t, word),
    bytes(8, members.flatMap((m) => varint(word(m[2] ?? '')))), bytes(9, steps(members.map((m) => m[1]))), bytes(10, members.map((m) => 'nwr'.indexOf(m[0])))])))));
  return Buffer.concat(out);
}
