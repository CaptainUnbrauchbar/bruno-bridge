// One picture of the printer's camera from go2rtc's HTTP API (`/api/frame.jpeg?src=<stream>`), for the stills of prints
// (src/services/stills/service.ts). go2rtc (MIT) opens the camera for it when nobody watches and shares the stream when
// someone does. The stream's name comes from the configuration; no redirects.

import type { CameraConfig } from '../../config.ts';

/** Largest picture taken: one of the P2S's 1080p camera is some 150 KB. */
export const MAX_STILL_BYTES = 8 * 1024 * 1024;

export interface StillCamera {
  /** One JPEG, or a rejection: go2rtc or the camera is gone, no picture came, or `signal` ended it. */
  take(signal: AbortSignal): Promise<Buffer>;
}

export function createGo2rtcStills(camera: CameraConfig): StillCamera {
  const url = new URL('/api/frame.jpeg', camera.url);
  url.searchParams.set('src', camera.streams['1080p']);
  return {
    async take(signal) {
      const res = await fetch(url, { signal, redirect: 'error' });
      if (!res.ok || !res.body) {
        await res.body?.cancel();
        throw Object.assign(new Error('go2rtc gave no picture'), { code: `http_${res.status}` });
      }
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      // Leaving the loop early cancels the answer.
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        bytes += chunk.length;
        if (bytes > MAX_STILL_BYTES)
          throw Object.assign(new Error('The picture is too large'), { code: 'too_large' });
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    },
  };
}
