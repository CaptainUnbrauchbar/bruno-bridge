// The live printer API (step 1.10): the snapshot of `GET /api/printer`, and then every change of it, over a
// WebSocket. Pure zod, no Hono; the single source for the types and the OpenAPI document.
//
// Every message is one JSON object with a `type`. A reader ignores a `type` it does not know: new kinds of message
// may appear without notice. The snapshot inside a `snapshot` message is the same contract as the REST answer, with
// its own `schema_version`.
import { z } from 'zod';
import { PLATE_STATES } from '../services/queue/machine.ts';
import { CameraViewerListSchema } from './camera-viewers.ts';
import { NfcEventSchema, NfcStateSchema } from './nfc.ts';
import { PlugStatusSchema } from './plug.ts';
import { PrinterSnapshotSchema } from './printer.ts';
import { RunoutStateSchema } from './runout.ts';
import { SlicingSchema } from './slicing.ts';
import { SlotEventSchema, SlotFreshnessSchema, SlotListSchema, SlotSchema } from './slots.ts';
import { SpoolLoadEventSchema, SpoolLoadStateSchema } from './spool-load.ts';

/** The path of the WebSocket. A ticket is valid for this path only. */
export const PRINTER_LIVE_PATH = '/api/printer/live';

const timestamp = () => z.string().meta({ description: 'ISO 8601 in UTC', example: '2026-12-17T14:03:00Z' });

export const LiveTicketSchema = z
  .object({
    ticket: z.string().meta({
      description:
        'Opens one WebSocket on the path it was fetched for (`GET /api/printer/live?ticket=…` or ' +
        '`GET /api/camera/live?ticket=…`), once, for the kind of token that fetched it',
      example: 'pXr0b3Jx3m2hVb8fJ2kq1Zl7Wc9yT4nA6dEeF5gHiJk',
    }),
    expires_at: timestamp().meta({ description: 'Unused after this time, the ticket is void' }),
    expires_in_seconds: z
      .number()
      .int()
      .positive()
      .meta({ description: 'The same as seconds from now, for clients whose clock is off' }),
  })
  .meta({ id: 'LiveTicket' });
export type LiveTicket = z.infer<typeof LiveTicketSchema>;

export const PrinterLiveSnapshotMessageSchema = z
  .object({
    type: z.literal('snapshot'),
    snapshot: PrinterSnapshotSchema,
  })
  .meta({
    id: 'PrinterLiveSnapshotMessage',
    description:
      'The whole snapshot: first right after the connection opens, then whenever it changed (`generated_at` ' +
      'alone is no change), at most one per second',
  });

export const PrinterLiveHeartbeatMessageSchema = z
  .object({
    type: z.literal('heartbeat'),
    sent_at: timestamp(),
  })
  .meta({
    id: 'PrinterLiveHeartbeatMessage',
    description:
      'Sent every 30 s when no other message went out in that time, so that a client can tell a quiet printer ' +
      'from a dead connection',
  });

export const PrinterLiveNfcMessageSchema = z
  .object({
    type: z.literal('nfc'),
    event: NfcEventSchema.nullable().meta({
      description:
        'What happened; `null` for the state right after the connection opens or a change without a named event',
    }),
    state: NfcStateSchema.meta({ description: 'The NFC state after it, as `GET /api/nfc` answers' }),
  })
  .meta({
    id: 'PrinterLiveNfcMessage',
    description:
      'The NFC reader (admin and panel only): its state right after the snapshot when the connection opens, then ' +
      'every event at once – reader connected or disconnected, tag placed or removed, a write started or finished',
  });

export const PrinterLiveSlotsMessageSchema = z
  .object({
    type: z.literal('slots'),
    event: SlotEventSchema.nullable().meta({
      description:
        'What changed; `null` for the list right after the connection opens, when only `fresh`, ' +
        '`stale_since`, `stale_reason`, `spools_stale` or `spools_synced_at` changed, when the spools of the ' +
        'copy changed, and when the external holder reports another material or filament ID',
    }),
    slots: z.array(SlotSchema).meta({ description: 'The slots afterwards, as `GET /api/slots` answers' }),
    ...SlotFreshnessSchema.shape,
    spools_stale: SlotListSchema.shape.spools_stale,
    spools_synced_at: SlotListSchema.shape.spools_synced_at,
  })
  .meta({
    id: 'PrinterLiveSlotsMessage',
    description:
      'The spools in the slots (admin and panel only): the list right after the snapshot when the connection ' +
      'opens, then at once whenever an assignment begins or ends, and within a moment whenever the list stops ' +
      'or starts being the printer’s (`fresh`, as `GET /api/slots` answers) or the spools’ copy stops or starts ' +
      'being the app’s (`spools_stale`, `spools_synced_at`). A change of what the printer reports of an AMS slot ' +
      'sends no message (the snapshot shows the AMS); one of the external holder’s material or filament ID does, ' +
      'since "Clear holder" is offered by it',
  });

// --- The queue (to-do `live-queue-message`) -------------------------------------------------------------------------

export const PrinterLiveQueueMessageSchema = z
  .object({
    type: z.literal('queue'),
    revision: z.string().meta({
      description:
        'Names the state of the queue – what `GET /api/queue` answers. A different value than the one a client ' +
        'fetched for means: fetch `GET /api/queue` again. Opaque: compare for equality only (it is new after every ' +
        'start of the bridge)',
      example: 'mjb2x1c0-17',
    }),
    changed_at: timestamp().meta({ description: 'When the bridge saw the queue take this state' }),
    summary: z
      .object({
        plate: z.enum(PLATE_STATES),
        active_job_id: z.number().int().positive().nullable().meta({
          description: 'The job being uploaded, started or printed; `null` when none is',
        }),
        queued: z.number().int().min(0).meta({ description: 'Queued jobs, on hold or released' }),
        highest_job_id: z.number().int().positive().nullable().meta({
          description:
            'The newest job: a higher one than before is a new job (ids only grow); `null` without jobs',
        }),
        ended_total: z
          .number()
          .int()
          .min(0)
          .meta({ description: 'Ended jobs, as `ended_total` of `GET /api/queue`' }),
      })
      .meta({ description: 'A few counts of that state, for a client that needs no more than these' }),
  })
  .meta({
    id: 'PrinterLiveQueueMessage',
    description:
      'The queue changed (admin and panel only): its revision right after the snapshot when the connection opens ' +
      '(after the NFC state and the slots), then whenever what `GET /api/queue` answers changed – a job added, ' +
      'released, held, moved, started, ended or removed, the plate, the decision, a stored pre-flight result, a ' +
      'file of an ended job removed –, at most one per second. A change marker, not the list: fetch ' +
      '`GET /api/queue` with your own `ended` and language when `revision` differs from the one you have',
  });

export const PrinterLiveSpoolLoadMessageSchema = z
  .object({
    type: z.literal('spool_load'),
    event: SpoolLoadEventSchema.nullable().meta({
      description: 'What happened; `null` for the state right after the connection opens',
    }),
    state: SpoolLoadStateSchema.meta({
      description: 'The load window after it, as `GET /api/spool-load` answers',
    }),
  })
  .meta({
    id: 'PrinterLiveSpoolLoadMessage',
    description:
      'The load window after an NFC scan (admin and panel only): its state right after the slots when the ' +
      'connection opens, then every event at once – a window opened, its slot detected, the slot being set up, ' +
      'and how it ended. Count the seconds down from `state.window.expires_in_seconds` of the message',
  });

export const PrinterLivePlugMessageSchema = z
  .object({
    type: z.literal('plug'),
    plug: PlugStatusSchema.meta({ description: 'The plug, as `GET /api/plug` answers' }),
  })
  .meta({
    id: 'PrinterLivePlugMessage',
    description:
      "The printer's smart plug (admin and panel only, AP-44): its status right after the queue's revision when " +
      'the connection opens, then whenever it changed – a switch, a report of the plug (every 10 s), its ' +
      'connection, what a switch would do now –, at most one per second. Only on a bridge with a plug',
  });

export const PrinterLiveRunoutMessageSchema = z
  .object({
    type: z.literal('runout'),
    runout: RunoutStateSchema.shape.runout,
  })
  .meta({
    id: 'PrinterLiveRunoutMessage',
    description:
      'The run-out of the print that runs (admin and panel only), as `GET /api/runout` answers: right after the ' +
      'connection opens when there is one, then whenever it changed – it ran out, the slot filled, another spool ' +
      'or slot went on, an answer, the end of the print (`null`) –, at most one per second',
  });

export const PrinterLiveSlicingMessageSchema = z
  .object({
    type: z.literal('slicing'),
    slicing: SlicingSchema.meta({
      description:
        'The slicing after the change, as `GET /api/slicings/{id}` answers, its texts in the language of the connection',
    }),
  })
  .meta({
    id: 'PrinterLiveSlicingMessage',
    description:
      'A slicing on the server changed (admin only, AP-60): its state (`fetching`, `slicing`, `importing`, ' +
      '`done`, `failed`, `cancelled`), the name and size of the model once the app said them, and while it is ' +
      'fetched the bytes so far, at most once a second. Sent at every change, and right after the plug’s status ' +
      'when the connection opens while a slicing is under way – never otherwise, so a bridge that slices ' +
      'nothing sends none. Count the seconds of a state from `status_since`; with `done` fetch the job ' +
      '(`job_id`) and the preview',
  });

export const PrinterLiveCameraViewersMessageSchema = z
  .object({
    type: z.literal('camera_viewers'),
    viewers: CameraViewerListSchema.shape.viewers,
  })
  .meta({
    id: 'PrinterLiveCameraViewersMessage',
    description:
      "Who watches the printer's camera (admin and panel only), as `GET /api/camera/viewers` answers: the whole " +
      'list when the connection opens, also when it is empty, then at once at every change. Only on a bridge with a ' +
      'camera. A viewer whose `id` is new, or whose `since` is later than before, has just started watching',
  });

export const PrinterLiveMessageSchema = z
  .discriminatedUnion('type', [
    PrinterLiveSnapshotMessageSchema,
    PrinterLiveHeartbeatMessageSchema,
    PrinterLiveNfcMessageSchema,
    PrinterLiveSlotsMessageSchema,
    PrinterLiveQueueMessageSchema,
    PrinterLiveSpoolLoadMessageSchema,
    PrinterLivePlugMessageSchema,
    PrinterLiveRunoutMessageSchema,
    PrinterLiveSlicingMessageSchema,
    PrinterLiveCameraViewersMessageSchema,
  ])
  .meta({ id: 'PrinterLiveMessage' });
export type PrinterLiveMessage = z.infer<typeof PrinterLiveMessageSchema>;
export type PrinterLiveQueueMessage = z.infer<typeof PrinterLiveQueueMessageSchema>;
