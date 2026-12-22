// The bridge's control channel with the app (camera contract 1, `docs/CAMERA_CHANNEL.md` of the main repository):
// the messages of the WebSocket between the bridge and the app's Durable Object, general, with the camera as its first
// area, and the bodies of the publication's two HTTPS calls. Every side ignores a message type it does not know, so
// the channel can grow (planned: `slicing.*`) without a new contract.

import { z } from 'zod';
import { CAMERA_QUALITIES, type CameraQuality } from './camera.ts';
import type { CameraViewer } from './camera-viewers.ts';

export const CAMERA_CONTRACT = 1;

/** The path of the bridge's control channel (general; its first area is the camera) and of the publication. */
export const CHANNEL_PATH = '/api/bridge/channel';
export const CAMERA_PUBLICATION_PATH = '/api/bridge/camera/publication';

/** Largest frame either side reads. */
export const CHANNEL_MESSAGE_MAX_BYTES = 16 * 1024;

export const STATUS_STATES = [
  'idle',
  'preparing',
  'printing',
  'paused',
  'finished',
  'failed',
  'offline',
  'unknown',
] as const;
export type StatusState = (typeof STATUS_STATES)[number];

/** The printer status the bridge sends (`printer.status`, section 2.1). Unknown values are `null`, never 0. */
export type PrinterStatus = {
  state: StatusState;
  percent: number | null;
  layer: number | null;
  total_layers: number | null;
  remaining_minutes: number | null;
  expected_end_at: string | null;
  job_id: number | null;
  request_id: number | null;
  /** `#RRGGBB` in upper case. */
  filament_hex: string | null;
  captured_at: string;
};

/** Why the publisher is not up, for `camera.state`. */
export const PUBLISHER_ERRORS = ['go2rtc_unreachable', 'sfu_failed', 'app_refused', 'crashed'] as const;
export type PublisherError = (typeof PUBLISHER_ERRORS)[number];

export type BridgeMessage =
  | { type: 'hello'; contract: number; bridge_version: string; features: string[] }
  | { type: 'printer.status'; status: PrinterStatus }
  | { type: 'camera.state'; publishing: boolean; feeds: CameraQuality[]; error: PublisherError | null };

const FeedsSchema = z.array(z.enum(CAMERA_QUALITIES)).min(1).max(CAMERA_QUALITIES.length);

/** What the app sends; other types are ignored. */
export const AppMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('camera.start'), feeds: FeedsSchema }),
  z.object({ type: z.literal('camera.stop') }),
  // Who watches through the app: always the whole list, one entry per person (section 2.3).
  z.object({ type: z.literal('camera.viewers'), viewers: z.array(z.unknown()) }),
]);
export type AppMessage = z.infer<typeof AppMessageSchema>;

const AppViewerSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().nullable().catch(null),
  // Unreadable counts as no admin: the display then stays dimmed rather than going dark for somebody it should not.
  admin: z.boolean().catch(false),
  since: z.string().refine((value) => !Number.isNaN(Date.parse(value))),
});

/** The readable entries of a `camera.viewers` list; one it cannot read does not cost the others. */
export function appViewers(viewers: readonly unknown[]): CameraViewer[] {
  return viewers.flatMap((viewer) => {
    const parsed = AppViewerSchema.safeParse(viewer);
    return parsed.success ? [parsed.data] : [];
  });
}

/** `PUT /api/bridge/camera/publication`: the publisher's offer. */
export type PublicationRequest = { sdp: string; tracks: { mid: string; name: CameraQuality }[] };
export const PublicationAnswerSchema = z.object({
  publication_id: z.string().min(1),
  sdp: z.string().min(1),
});
export type PublicationAnswer = z.infer<typeof PublicationAnswerSchema>;
