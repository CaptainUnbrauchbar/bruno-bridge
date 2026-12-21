# Spike G – the camera through Cloudflare Realtime (camera-realtime-spike)

Throw-away. Checks the way the owner proposed on 2026-12-21 instead of the Durable Object relay of
[spike F](../camera-out/README.md): the home server publishes the camera over WebRTC once to Cloudflare Realtime
(the Serverless SFU), and every viewer subscribes there. The home connection carries the stream once, its address
stays hidden, video goes over WebRTC without an MSE buffer, and Realtime's terms are made for video (1,000 GB of
egress a month free, then $0.05 per GB; ingress is free). Run on 2026-12-21 with the printer's real camera, read-only:
the publisher pulls go2rtc's RTSP on loopback like any viewer and never talks to the printer.

| File | What |
| --- | --- |
| `publisher.ts` | the home server's side: one ffmpeg per go2rtc stream (`-c copy`, no transcoding) sends RTP to loopback; the packets go into werift sendonly tracks of one `RTCPeerConnection`; the offer goes through the Worker to the SFU |
| `worker.ts` | the throw-away Worker: holds the Realtime app's secret, checks the spike key on every API call, serves the viewer page, proxies sessions/new, tracks/new, renegotiate and tracks/close; the publication's session id in a SQLite Durable Object |
| `viewer.html` | the viewer page: its own session through the Worker, plays the track muted and inline, 1080p/720p toggle, `getStats()` numbers, a wall clock in milliseconds |
| `control.ts` | `deploy`, `start`, `stop`, `status`, `logs` of the publisher on the home server over SSH, as a transient systemd unit |
| `usage.ts` | Realtime egress and ingress per hour from the GraphQL Analytics API (the free tier check) |

## The publisher: what each candidate gave

1. **go2rtc itself (v1.10.0): no.** go2rtc never offers a WebRTC connection to send video. Its WebRTC server
   (`/api/webrtc`, `/api/ws`, WHEP) answers a viewer's offer; its WebRTC client modes (`webrtc:` sources: go2rtc,
   WHEP, Kinesis, OpenIPC, SwitchBot, Milestone, Wyze, Creality) all pull a stream into go2rtc; `publish:` knows
   RTMP and RTMPS only (`internal/streams/publish.go`, the consumers registered in `internal/rtmp`). The SFU in turn
   needs the publisher's offer for a local track: `tracks/new` with `location: local` and no `sessionDescription`
   is accepted but returns no SDP (tried on 2026-12-21; `autoDiscover` gives a 500), and the documented publish
   pattern always starts with the endpoint's offer. Swapping roles by rewriting SDP between the two is not workable
   (ICE credentials and DTLS roles would have to be known before either side has them).
2. **werift (MIT) in Node: works, kept.** `publisher.ts`, about 200 lines. werift 0.29 on Node 24, installed into
   the temporary folder only. One `RTCPeerConnection` with two sendonly m-lines (`p1080` = go2rtc's `printer`,
   `p720` = `printer_720p`), BUNDLE, only `sdes:mid` as header extension and only NACK, PLI and FIR as feedback, so
   werift's congestion control never paces a stream it cannot make smaller. No STUN server: the SFU is ICE-lite with
   public addresses, the publisher checks towards it, and werift's default public STUN server is switched off
   (`iceUseDefaultStunServer: false`), so gathering takes 0 ms instead of a 3 s timeout.
3. **ffmpeg 8's WHIP muxer: not tried.** It would need a WHIP endpoint in the Worker that turns the WHIP offer into
   sessions/new and tracks/new (simple), one ffmpeg and one SFU session per stream, and a static ffmpeg 8 build on
   the server (Debian 13 has 7.1). Likely lighter on the processor than werift; worth a try only if werift's load
   matters (below).
4. **Pion (MIT, Go): not tried.** The most robust choice for the final build if the bridge's Node process should not
   carry the media: a small static binary next to go2rtc. Not needed for the spike.

## Results (2026-12-21)

The home server published both tracks; a desktop Chrome on the development machine in the same home network
subscribed through the Worker on workers.dev (so the viewer's path, too, went out to Cloudflare and back; the
phone and mobile data are the owner's part 3).

**What the camera sends:** H.264 High profile, 1920 × 1080, level 4.1, 30 frames a second, a key frame every second,
1.9–2.0 Mbit/s. go2rtc's `printer_720p`: High, 1280 × 720, level 3.1, 30 frames a second, a key frame every 2 s,
about 1.1 Mbit/s.

**Viewer, desktop Chrome** (36 s windows after 4–5 s of warm-up, page in the foreground):

| | 1080p | 720p |
| --- | --- | --- |
| Connection | connected, UDP, server-reflexive (no TURN) | same |
| RTT to the SFU (`currentRoundTripTime`) | p50 13 ms, p95 16 ms | p50 10 ms, p95 16 ms |
| Jitter buffer (`jitterBufferDelay / jitterBufferEmittedCount` per second) | p50 17 ms, p95 22 ms; average 17 ms | p50 29 ms, p95 60 ms; average 30 ms |
| Frames a second | 30 (28–30) | 30 (24–30) |
| Bitrate | 1.94 Mbit/s | 0.96 Mbit/s |
| Loss, NACK, freezes | 0, 0, 0 | 0, 0, 3 freezes (0.7 s together) |
| First frame decoded after the page asked for it | 1.7–2.2 s | 2.3–3.1 s |

The first frame: 0.6–1.8 s for the page's two calls through the Worker (sessions/new and tracks/new, then the
answer), the rest is the wait for the next key frame (1 s at 1080p, 2 s at 720p): the publisher passes the camera's
stream through and cannot answer the SFU's key frame requests (PLI). The 720p freezes come with jitter buffer peaks
and no loss, so they look like the burstiness of go2rtc's on-demand encoder rather than the path; to be watched in
part 3.

**Cold start** (publisher stopped, viewer page open and retrying): from `systemd-run` to the publication 1.0 s, the
first 1080p packet from go2rtc after 1.8 s (go2rtc opens the camera's RTSP; the 720p encoder needs 3.9 s), the
viewer's first decoded frame 3.3 s after the start command. ffmpeg starts together with the signalling for that
reason.

**Publisher on the home server** (both tracks): 16 % of one core over a minute (werift's SRTP in JavaScript about
14 %, the two ffmpeg about 3 %), about 100 MB of memory. The 720p track also keeps go2rtc's VAAPI encoder running
for as long as it is published (about 0.2 W, the umbrella's `docs/HARDWARE.md`, "Video encoding").

**Recovery:** the publisher exits on a failed connection and systemd restarts it after 5 s with a new session; the
viewer page sees no media for 8 s, asks again and finds the new session. A restart costs the viewer about 10 s.

**Decoding the High profile:** the SFU offers every subscriber H.264 as `profile-level-id=42e01f` (Constrained
Baseline 3.1) and VP8, VP9, H.265, whatever the publisher offered (`640029` was accepted from the publisher); the
bytes are the camera's High profile stream unchanged. Desktop Chrome decodes it without complaint. Whether iOS
Safari and Chrome on Android do the same is open (part 3); if one refuses, the fallback is go2rtc's encoder with
`-profile:v constrained_baseline` for the phone track.

**Usage counted by Cloudflare** (`usage.ts`, the hour of the tests): 0.30 GB egress, 0.30 GB ingress. One viewer
costs about 0.87 GB an hour at 1080p and 0.43 GB at 720p; 1,000 GB a month are about 1,100 viewer hours at 1080p.
A publication nobody watches costs no egress.

## Run it

Own package (wrangler and werift are large and only this spike needs them); Node.js 24 or newer.

```
cd spikes/camera-realtime
npm install
npx tsc -p .                     # types of publisher.ts, control.ts, usage.ts (worker.ts is bundled by wrangler)
```

1. **Worker.** `npx wrangler deploy` creates `bruno-realtime-spike` on workers.dev. Then the three secrets, each
   read from stdin so they never appear on a command line: `npx wrangler secret put SPIKE_KEY` (a new random key),
   `RT_APP_ID` and `RT_APP_SECRET` (the Realtime app's id and secret from the dashboard). The app secret stays in the
   Worker: it never reaches the page or the home server.
2. **Local settings.** `.env` next to this README (git ignores it): `SPIKE_SSH=<ssh target of the home server>`,
   `SPIKE_WORKER=https://<the Worker's workers.dev address>`, `SPIKE_KEY=<the same key>`.
3. **Publisher.** `node control.ts deploy` copies `publisher.ts` and the package files into `~/realtime-spike` on the
   server, installs werift there (`npm ci --omit=dev`) and writes the publisher's `.env` (mode 600: the Worker's
   address and the spike key). `node control.ts start` runs it as the transient unit `bruno-realtime-spike`
   (`Restart=on-failure`, `MemoryMax=400M`, `Nice=5`, as the SSH user); `status`, `logs [lines]`, `stop`. It logs
   one line a minute: bitrate, packets and key frame requests per track, the RTT to the SFU.
4. **Viewer.** `https://<the Worker>/#key=<SPIKE_KEY>` (the key stays in the fragment, so it reaches neither the
   Worker's logs nor a referrer); `?q=720` starts with the 720p track. Plays muted and inline on a phone.
5. **Free tier.** `CF_API_TOKEN="$(npx wrangler auth token)" CF_ACCOUNT_ID=<from npx wrangler whoami> node usage.ts`.

**Clean up:** `node control.ts stop` (the unit is gone afterwards), on the server `rm -rf ~/realtime-spike`, then
`npx wrangler delete` here (removes the Worker, its secrets and the Durable Object). The Realtime app itself stays
in the owner's dashboard; it costs nothing while nobody publishes.

## Start and stop in the final design

The spike publishes for as long as the unit runs. The final build has two ways:

- **The app tells the bridge that someone watches.** The bridge publishes only while a viewer is there and stops
  some seconds after the last one leaves. Nothing runs at home while nobody watches, but the first picture comes
  later: the bridge has to learn of the viewer (with the plain HTTPS requests of the bridge-app channel that means
  polling, so the polling interval adds to the 3.3 s cold start measured above) and the app has to keep count of
  viewers (a Durable Object, or the SFU's session state).
- **Publish while a friend's request prints.** The bridge already knows when that is (AP-27). A viewer gets a
  picture in about 2 s, and no signal from the app to the bridge is needed. Cloudflare charges nothing for it
  (ingress is free, egress only flows to viewers); the cost is at home: about 16 % of one core for werift (less
  with Pion or ffmpeg's WHIP) for the whole print, plus the 720p encoder if that track is published too. A middle
  way: publish 1080p for the whole print and add the 720p track only when a phone asks for it (a renegotiation).

## Open questions

- iOS Safari and Chrome on Android with the High profile stream announced as Constrained Baseline (part 3).
- Mobile data: the viewer reaches the SFU over UDP; a network that blocks UDP needs Cloudflare's TURN service
  (its own key, same free 1,000 GB), not built here.
- Glass-to-glass delay: the page shows a wall clock in milliseconds; film it with the printer's camera and compare
  (part 3). The browser's jitter buffer was 17–30 ms; what the SFU and the camera add is not known yet.
- The 720p track's freezes without loss (go2rtc's encoder or the path).
- The SFU's key frame requests go unanswered (passthrough). With a 1 s key frame interval that costs at most 1 s at
  1080p; the 720p encoder could use `-g 30` instead of 60 if the phone's first picture matters more than 0.1 Mbit/s.
