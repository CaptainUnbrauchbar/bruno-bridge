// Camera stills of go2rtc's stream, read by one ffmpeg for the whole run: only the key frames are decoded (one a
// second), every n-th second becomes a JPEG. A single long connection to go2rtc's loopback re-stream is easier on the
// printer than one request per still, which opens the printer's stream anew each time while nobody else watches.

/** The JPEGs in a stream of concatenated ones (ffmpeg's `image2pipe`), whatever the chunks look like. */
export class JpegSplitter {
  private rest: Buffer = Buffer.alloc(0);
  private readonly limit: number;

  constructor(limit = 8 * 1024 * 1024) {
    this.limit = limit;
  }

  /** Takes in a chunk; returns the pictures it completed. */
  push(chunk: Buffer): Buffer[] {
    this.rest = this.rest.length === 0 ? chunk : Buffer.concat([this.rest, chunk]);
    const out: Buffer[] = [];
    for (;;) {
      const start = this.rest.indexOf(SOI);
      if (start < 0) {
        // The last bytes may be the beginning of a picture.
        this.rest = this.rest.subarray(Math.max(0, this.rest.length - (SOI.length - 1)));
        break;
      }
      const end = this.rest.indexOf(EOI, start + 2);
      if (end < 0) {
        this.rest = this.rest.subarray(start);
        if (this.rest.length > this.limit) this.rest = Buffer.alloc(0); // not a picture; begin again
        break;
      }
      out.push(Buffer.from(this.rest.subarray(start, end + 2)));
      this.rest = this.rest.subarray(end + 2);
    }
    return out;
  }
}

const SOI = Buffer.from([0xff, 0xd8, 0xff]);
// Inside the picture data an 0xFF is always followed by 0x00 or a restart marker, so this is the end.
const EOI = Buffer.from([0xff, 0xd9]);

/** The time in a file name that every file system takes: 2026-12-22T14-54-41.123Z.jpg (UTC, as the recording). */
export const stillName = (at: Date): string => `${at.toISOString().replace(/:/g, '-')}.jpg`;

/** The time of a still by its name; undefined for any other file. */
export function stillTime(name: string): Date | undefined {
  const m = /^(\d{4}-\d{2}-\d{2}T)(\d{2})-(\d{2})-(\d{2}\.\d{3}Z)\.jpg$/.exec(name);
  return m ? new Date(`${m[1]}${m[2]}:${m[3]}:${m[4]}`) : undefined;
}

export function ffmpegArgs(stream: string, everyS: number): string[] {
  // Half a second of slack: key frames come once a second, not exactly on it.
  const gap = Math.max(everyS - 0.5, 0);
  return [
    ...['-hide_banner', '-nostdin', '-v', 'error'],
    ...[
      '-rtsp_transport',
      'tcp',
      '-timeout',
      '10000000',
      '-skip_frame',
      'nokey',
      '-threads',
      '1',
      '-i',
      stream,
    ],
    ...['-an', '-vf', `select=isnan(prev_selected_t)+gte(t-prev_selected_t\\,${gap})`, '-fps_mode', 'vfr'],
    ...['-c:v', 'mjpeg', '-q:v', '4', '-threads', '1', '-f', 'image2pipe', 'pipe:1'],
  ];
}
