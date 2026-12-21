// The spike's framing between the sender (the bridge's side), the Durable Object and the viewers. Plain
// Uint8Array/DataView so that Node, the Worker and the browser page share it.
//
// Every binary message is a 24-byte header followed by fMP4 bytes:
//   0     u8   kind: 0 the init segment (ftyp + moov), 1 a bundle of media fragments (moof + mdat, one per frame)
//   1     u8   flags: bit 0 the bundle starts with a key frame
//   2–3   u16  frames in the bundle
//   4–7   u32  sequence number of the bundle (0 for the init segment)
//   8–15  f64  wall clock (ms) when the bundle's first fragment arrived at the sender from go2rtc
//   16–23 f64  wall clock (ms) when the sender sent the bundle
// Text messages are JSON: sender ← DO {"type":"start"} / {"type":"stop"}; DO → viewer {"type":"init","codecs"},
// {"type":"offline"}; viewer → DO {"type":"ack","seq"} (only viewers that opted in).

export const HEADER_BYTES = 24;
export const KIND_INIT = 0;
export const KIND_MEDIA = 1;
export const FLAG_KEY = 1;

export interface Header {
  kind: number;
  key: boolean;
  frames: number;
  seq: number;
  tFirst: number;
  tSend: number;
}

export function encode(header: Header, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(HEADER_BYTES + payload.byteLength);
  const view = new DataView(out.buffer);
  view.setUint8(0, header.kind);
  view.setUint8(1, header.key ? FLAG_KEY : 0);
  view.setUint16(2, header.frames);
  view.setUint32(4, header.seq);
  view.setFloat64(8, header.tFirst);
  view.setFloat64(16, header.tSend);
  out.set(payload, HEADER_BYTES);
  return out;
}

export function decode(message: Uint8Array): { header: Header; payload: Uint8Array } {
  if (message.byteLength < HEADER_BYTES) throw new Error('short message');
  const view = new DataView(message.buffer, message.byteOffset, message.byteLength);
  return {
    header: {
      kind: view.getUint8(0),
      key: (view.getUint8(1) & FLAG_KEY) !== 0,
      frames: view.getUint16(2),
      seq: view.getUint32(4),
      tFirst: view.getFloat64(8),
      tSend: view.getFloat64(16),
    },
    payload: message.subarray(HEADER_BYTES),
  };
}

/** Rewrites the send time in place (the sender stamps it just before sending). */
export function stampSend(message: Uint8Array, tSend: number): void {
  new DataView(message.buffer, message.byteOffset, message.byteLength).setFloat64(16, tSend);
}

/** Top-level MP4 box types in order, e.g. ["moof", "mdat"]. Stops at a box that does not fit. */
export function boxTypes(bytes: Uint8Array): string[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const types: string[] = [];
  let offset = 0;
  while (offset + 8 <= bytes.byteLength) {
    const size = view.getUint32(offset);
    types.push(String.fromCharCode(...bytes.subarray(offset + 4, offset + 8)));
    if (size < 8 || offset + size > bytes.byteLength) break;
    offset += size;
  }
  return types;
}

/** True for go2rtc's init segment (it carries the moov box). */
export function isInitSegment(bytes: Uint8Array): boolean {
  return boxTypes(bytes).includes('moov');
}

/**
 * True when the fragment's mdat holds an H.264 IDR picture (NAL type 5). go2rtc's MSE output writes AVCC
 * samples: each NAL unit with a 4-byte length in front.
 */
export function isKeyFragment(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  while (offset + 8 <= bytes.byteLength) {
    const size = view.getUint32(offset);
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    if (size < 8) return false;
    if (type === 'mdat') {
      const end = Math.min(offset + size, bytes.byteLength);
      let nal = offset + 8;
      while (nal + 5 <= end) {
        const length = view.getUint32(nal);
        if (((bytes[nal + 4] ?? 0) & 0x1f) === 5) return true;
        nal += 4 + length;
      }
      return false;
    }
    offset += size;
  }
  return false;
}
