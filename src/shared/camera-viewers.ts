// Who watches the printer's camera right now (the badge in the touch panel's top bar, the kiosk display's rules): the
// list the panel and the admin read, and what a viewer's page says about itself while it shows the live picture. Pure
// zod, no Hono; the single source for the types and the OpenAPI document. Kept in memory only, never logged.
import { z } from 'zod';

/** The path of the list; the panel and the admin only – no viewer learns from the bridge who else watches. */
export const CAMERA_VIEWERS_PATH = '/api/camera/viewers';
/** The path a page reports its own live picture on, and the one it ends that on. */
export const CAMERA_VIEWING_PATH = '/api/camera/viewing';
export const CAMERA_VIEWING_END_PATH = `${CAMERA_VIEWING_PATH}/end`;

export const VIEWING_TIMING = {
  /** A page reports its live picture this often … */
  heartbeatMs: 15_000,
  /** … and without a report, or a WebSocket that shows it, it counts as gone after this time. */
  leaseMs: 45_000,
  /** Somebody who comes back within this time goes on watching: the start stays, and it is no new start. */
  returnMs: 60_000,
} as const;

/** Longer names are cut (the app's own limit is shorter). */
export const VIEWER_NAME_MAX = 80;

export const CameraViewerSchema = z
  .object({
    id: z.string().meta({
      description: 'Names the person; opaque, and the same for all their devices and both ways to watch',
      example: 'user:12',
    }),
    name: z.string().nullable().meta({
      description: 'The name to show; `null` for an admin whose page gave none',
      example: 'Mara',
    }),
    admin: z.boolean().meta({ description: 'Whether the person is an admin' }),
    since: z.string().meta({
      description:
        'Since when they watch, ISO 8601 in UTC; kept when they are back within 60 s (a reconnect, a reloaded ' +
        'page), so a later `since` for the same `id` is a new start',
      example: '2026-12-22T14:03:00Z',
    }),
  })
  .meta({ id: 'CameraViewer' });
export type CameraViewer = z.infer<typeof CameraViewerSchema>;

export const CameraViewerListSchema = z
  .object({
    viewers: z.array(CameraViewerSchema).meta({
      description:
        'Everybody who watches now, one entry per person, the longest first; empty when nobody does',
    }),
  })
  .meta({ id: 'CameraViewerList' });
export type CameraViewerList = z.infer<typeof CameraViewerListSchema>;

const viewerId = () =>
  z
    .string()
    .regex(/^[A-Za-z0-9_-]{8,64}$/)
    .meta({
      description: 'A random id the page makes for each live picture it starts, the same in all its reports',
      example: '3f0c2a5e-6f1b-4a55-9a7e-0d6f2f0f6b11',
    });

export const CameraViewingSchema = z
  .object({
    viewer_id: viewerId(),
    person: z
      .object({
        id: z.string().regex(/^[A-Za-z0-9:_-]{1,64}$/),
        name: z.string().max(500),
      })
      .nullish()
      .meta({
        description:
          'Who watches, as the app knows them (`user:<id>` and the name); heeded for the admin token only, the ' +
          "slicer's page is always `OrcaSlicer`",
      }),
    watching_seconds: z
      .number()
      .int()
      .min(0)
      .max(30 * 86_400)
      .optional()
      .meta({
        description:
          'For how long the page has shown the live picture already: keeps the start across a restart of the bridge',
      }),
  })
  .meta({ id: 'CameraViewing' });
export type CameraViewing = z.infer<typeof CameraViewingSchema>;

export const CameraViewingEndSchema = z.object({ viewer_id: viewerId() }).meta({ id: 'CameraViewingEnd' });
