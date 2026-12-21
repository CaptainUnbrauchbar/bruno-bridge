import assert from 'node:assert/strict';
import { test } from 'node:test';
import { boxTypes, decode, encode, isInitSegment, isKeyFragment, KIND_MEDIA, stampSend } from './protocol.ts';

function box(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + body.byteLength);
  new DataView(out.buffer).setUint32(0, out.byteLength);
  out.set(new TextEncoder().encode(type), 4);
  out.set(body, 8);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

/** An AVCC sample: each NAL unit with a 4-byte length. */
function sample(...nalTypes: number[]): Uint8Array {
  return concat(...nalTypes.map((t) => new Uint8Array([0, 0, 0, 3, 0x60 | t, 0xaa, 0xbb])));
}

test('a header survives encode and decode, and the send time can be stamped later', () => {
  const header = { kind: KIND_MEDIA, key: true, frames: 8, seq: 4711, tFirst: 1766300000123.5, tSend: 0 };
  const message = encode(header, new Uint8Array([1, 2, 3]));
  stampSend(message, 1766300000400);
  const { header: back, payload } = decode(message);
  assert.deepEqual(back, { ...header, tSend: 1766300000400 });
  assert.deepEqual([...payload], [1, 2, 3]);
});

test('the init segment and key fragments are told apart', () => {
  const init = concat(box('ftyp', new Uint8Array(8)), box('moov', new Uint8Array(16)));
  const key = concat(box('moof', new Uint8Array(16)), box('mdat', sample(9, 7, 8, 5)));
  const delta = concat(box('moof', new Uint8Array(16)), box('mdat', sample(9, 1)));
  assert.deepEqual(boxTypes(init), ['ftyp', 'moov']);
  assert.equal(isInitSegment(init), true);
  assert.equal(isInitSegment(key), false);
  assert.equal(isKeyFragment(key), true);
  assert.equal(isKeyFragment(delta), false);
  assert.equal(isKeyFragment(init), false);
});
