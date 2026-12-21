# Spike F – the camera out to a Durable Object (camera-out-stream-spike)

Throw-away. Checks the way set in the umbrella's `docs/DECISIONS.md` ("Camera for friends outside the VPN"):
the bridge opens a WebSocket out to a Durable Object of the app and sends go2rtc's MSE video (fMP4) while someone
watches; the Durable Object passes it on to the viewers. Measured on 2026-12-21 with a simulated camera on the
development machine, through a throw-away Worker on the Workers Free plan; the results are at the end.

| File | What |
| --- | --- |
| `sender.ts` | the bridge's side: one WebSocket to the relay; on `start` it opens go2rtc's `/api/ws` like `src/adapters/camera/go2rtc.ts`, bundles the fragments into messages of about 250 ms and sends them; on `stop` it closes go2rtc |
| `worker.ts` | the Worker and the Durable Object `CameraRelay` (SQLite storage class, WebSocket Hibernation API): start/stop signalling, the init segment and the current group of pictures for late joiners, two slow-viewer policies, `/stats` |
| `viewer.html` | the viewer page: an MSE player with go2rtc's live-edge rule or a tighter one, logs its timing, shows the page's clock next to the video |
| `viewer-node.ts` | a headless viewer for the measured windows; `--kbit` reads slowly like a viewer on a poor network |
| `headless-viewer.ts` | runs `viewer.html` in a headless Chrome through the DevTools protocol, reads its numbers and takes screenshots |
| `analytics.ts` | reads what Cloudflare counted (GraphQL Analytics API) for a time window |
| `protocol.ts` | the 24-byte header of every binary message, key frame and init segment detection; `protocol.test.ts` |
| `go2rtc.yaml.example`, `clock.filter` | the simulated camera: ffmpeg's test pattern with the wall clock burned in |

The framing: every binary message is a 24-byte header (kind, key-frame flag, frame count, sequence number, when the
bundle's first fragment reached the sender, when the sender sent it) followed by the fMP4 bytes. Text messages are
JSON: `start`/`stop` to the sender, `init` (go2rtc's MIME type) and `offline` to viewers, `ack` from viewers that
opted in. A key frame always starts a new bundle, so a bundle that starts with a key frame is a place to begin.

## Run it

Own package (wrangler is large and only this spike needs it); Node.js 24 or newer.

```
cd spikes/camera-out
npm install
npm test
```

1. **Simulated camera.** The go2rtc release binary v1.10.0 (MIT, like production) and an ffmpeg build, both
   downloaded into a folder outside the repository (ffmpeg only runs locally, nothing is redistributed). Copy
   `go2rtc.yaml.example` to `go2rtc.yaml` next to the binary, put in the paths of `ffmpeg.exe` and of a copy of
   `clock.filter`, start go2rtc. The pattern: H.264, 1920 × 1080, 30 frames a second, a key frame every 30 frames,
   about 2.0 Mbit/s, the wall clock in milliseconds at the top left. go2rtc starts ffmpeg with the first consumer.
2. **Relay, locally.** Put a random `SPIKE_KEY=…` into `.dev.vars` (git ignores it), then `npm run dev`
   (`wrangler dev` on `http://127.0.0.1:8787`).
3. **Sender:** `SPIKE_KEY=… node sender.ts --relay ws://127.0.0.1:8787 --go2rtc ws://127.0.0.1:11984 --src test`.
   It connects and waits; video flows only after the relay says `start`.
4. **Viewers:** the page `http://127.0.0.1:8787/?join=gop&edge=tight#key=…` (options: `join=gop|key`,
   `acks=1`, `maxbuf=<bytes>`, `edge=go2rtc|tight`), `node viewer-node.ts --relay … [--kbit 600] [--acks]
   [--maxbuf 250000] [--join key]` or `node headless-viewer.ts --base … --query "join=gop&edge=tight"`.
   `curl "…/stats?key=…"` shows the relay's counters.
5. **At Cloudflare** (only with the test pattern, never the real camera): `npx wrangler deploy` creates the
   Worker `bruno-camera-spike` on workers.dev, `npx wrangler secret put SPIKE_KEY` sets a new random key; run the
   windows against `wss://<the workers.dev address>`; read the counts with `analytics.ts` (its header says how,
   the numbers come in with a delay of a few minutes); **`npx wrangler delete` when done**.

## Results (2026-12-21)

Everything ran on the development machine at home: go2rtc with the test pattern, the sender, the viewers (Node and
a headless Chrome). With the Worker on workers.dev the bundles went up the home connection to Cloudflare and back
down, so sender and viewers shared one clock. The deployed Worker was deleted afterwards.

**Bundling.** 8 frames a bundle and a new bundle at every key frame give 4.0 messages a second at 1.9 to
2.0 Mbit/s. The first frame of a bundle waits about 230 ms in the sender (mean 225 ms).

**Delay** (p50, after 20 s of warm-up):

| Part | Locally (wrangler dev) | Through Cloudflare |
| --- | --- | --- |
| ffmpeg → go2rtc → sender (test pattern; the camera's own encoder not included) | about 20–40 ms | same |
| Hold in the sender (bundling) | 225 ms | 225 ms |
| Sender → Durable Object → viewer | 0–4 ms | 40–78 ms (p95 50–155 ms) |
| Viewer's MSE buffer, the player keeping 0.3–0.5 s (`edge=tight`) | 430 ms | 430 ms |
| Viewer's MSE buffer, go2rtc's rule as the bridge vendors it (`edge=go2rtc`) | 700 ms | 1.1 s |
| Burned-in clock to the screen, `edge=tight` (screenshots) | 0.44 s | 0.49–0.57 s |
| Burned-in clock to the screen, `edge=go2rtc` | 0.72 s | 1.15 s |

The player's rule is the largest part: go2rtc's rule only speeds up above 2 s behind and stops below 1 s, so it
stays 1 to 2 s behind. The first picture for the first viewer came 2.0 to 4.4 s after the page opened, almost
all of it go2rtc starting ffmpeg (1.75 and 4.1 s); the relay's part was about 0.3 s.

**Counted by Cloudflare** (GraphQL Analytics API, `analytics.ts`; incoming messages of a hibernatable WebSocket
appear as requests of type `hibernation`, one per message, and are billed at 20:1):

| Window (10 min) | Incoming messages | Billed requests (20:1) | Outgoing | Active | Duration | Memory |
| --- | --- | --- | --- | --- | --- | --- |
| W1: one viewer | 2,446 | about 122 + 2 connections | 2,446 | 0.74 s | 0.095 GB-s | 10 MB |
| W2: two viewers (the second joined after 30 s) | 2,402 | about 120 + 3 connections | 4,569 | 0.76 s | 0.097 GB-s | 10 MB |
| W3: no viewer, the sender connected | 0 | 0 | 0 | 0 s | 0 GB-s | – |

An hour of video is about 14,500 incoming messages, so about 730 requests, as estimated, but only about 0.6 GB-s
instead of 461: with the WebSocket Hibernation API the object is billed only while it handles a message (example
4 of the pricing page), not for the wall-clock time between messages. A second viewer adds outgoing messages,
which are free. With nobody watching the sender sent nothing, its protocol pings every 30 s did not wake the
object, and the object was evicted from memory (it was constructed anew at the next request), so W3 cost nothing.
The whole day of the spike, slow-viewer tests included: about 6,600 incoming messages (about 330 billed requests)
and 23 GB-s.

**Start and stop.** The object sends `start` when the first viewer connects and `stop` when the last one leaves;
the sender opens and closes go2rtc on them. Seen in every window: video only while someone watched.

**A slow viewer** (`viewer-node.ts --kbit 600`, a fast viewer beside it, two minutes each):

| Policy | Slow viewer's delay | Fast viewer | The object |
| --- | --- | --- | --- |
| None | grows without end: 80 s after two minutes | unaffected (p50 40 ms) | `bufferedAmount` 0 for about 30 s (Cloudflare's own buffers take some 3–4 MB first), then grows 190 kB/s, 14.7 MB after two minutes; memory 31 MB; **active the whole time: 90 s, 11.5 GB-s in two minutes** |
| `maxbuf=250000`: skip to the next key frame while `bufferedAmount` is above 250 kB | still 70 s: the backlog sits downstream before `bufferedAmount` rises | unaffected | own queue held at about 330 kB, but still active the whole time (85 s, 10.8 GB-s) |
| `acks=1`: the viewer acknowledges every key bundle; the object skips a viewer with more than one key bundle unacknowledged and resumes at the next key frame | held at 2 to 6 s; the slow viewer gets mostly key bundles | unaffected (p50 50 ms) | 0.23 s active, 0.03 GB-s in two minutes |

A slow viewer with no limit costs as much as an object that never hibernates (the rate of the 461 GB-s an hour)
and its queue grows until the object hits its 128 MB. `bufferedAmount` exists on a Durable Object's WebSocket (in
production and in `wrangler dev`) but comes too late to bound the delay. Acknowledgements work; they cost one
incoming message a second per viewer, about 180 billed requests an hour each.

**Late joiners.** The object keeps the init segment (675 bytes) and the bundles since the last key frame (at
most 262 kB, four bundles). Every viewer got the init segment first and a bundle that starts with a key frame
next. `join=gop`: first media 0.34 s after connecting, its oldest frame 1.3 s old, so the player has to jump to the
live edge (`edge=tight` does). `join=key`: first media after 0.95 s (the wait for the next key frame), 0.3 s old.

**Verdict:** the way works. The numbers and the design facts the build needs are in the umbrella's
`docs/DECISIONS.md`, "Camera for friends outside the VPN".
