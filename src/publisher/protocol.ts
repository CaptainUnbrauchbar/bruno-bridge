// The IPC messages between the bridge and its camera publisher (src/publisher/main.ts). The token travels here, not
// in the publisher's environment or arguments, so that `src/config.ts` stays the only reader of the environment and
// nothing secret shows in the process list.

import type { PublisherError } from '../shared/camera-channel.ts';
import type { CameraQuality } from '../shared/camera.ts';

export type PublisherConfig = {
  /** The app's origin and the bridge's token for it. */
  appUrl: string;
  token: string;
  /** go2rtc's RTSP re-stream, e.g. `rtsp://127.0.0.1:8554`, and the stream of each quality. */
  rtspUrl: string;
  streams: Record<CameraQuality, string>;
  /** The ffmpeg to run. */
  ffmpeg: string;
};

export type PublisherInbound =
  { type: 'config'; config: PublisherConfig } | { type: 'feeds'; feeds: CameraQuality[] } | { type: 'stop' };

export type PublisherOutbound =
  | { type: 'state'; publishing: boolean; feeds: CameraQuality[]; error: PublisherError | null }
  | {
      type: 'log';
      level: 'info' | 'warn' | 'error';
      msg: string;
      fields?: Record<string, unknown>;
    };
