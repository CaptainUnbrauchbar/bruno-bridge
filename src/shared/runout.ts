// The run-out of the print that runs (to-do `print-multi-spool-runout`, variant B of the owner, 2026-12-22): which
// slot ran out, whether the printer waits, the question whether its spool was empty, and what goes on instead. The
// touch panel and the app show the same thing from it. Pure zod, no Hono; the single source for the types and the
// OpenAPI document.
import { z } from 'zod';

const timestamp = () => z.string().meta({ description: 'ISO 8601 in UTC', example: '2026-12-22T14:32:00Z' });

export const RunoutSlotSchema = z
  .object({
    ams_id: z.number().int().min(0).max(255),
    tray_id: z.number().int().min(0).max(254),
  })
  .meta({
    id: 'RunoutSlot',
    description: 'A slot as `GET /api/slots` names it; the external holder is 255/254',
  });
export type RunoutSlot = z.infer<typeof RunoutSlotSchema>;

export const RunoutSpoolSchema = z
  .object({
    id: z.number().int().positive(),
    name: z.string().nullable(),
    code: z.string().nullable().meta({
      description: 'Its inventory code in the app; two spools may have the same name',
      example: 'F004',
    }),
    material: z.string().nullable(),
    color_name: z.string().nullable(),
    color_hex: z.string().nullable(),
    quantity_g: z.number().nullable().meta({
      description: 'What the app says is left on it; `null` for a spool the copy does not have (any more)',
    }),
  })
  .meta({ id: 'RunoutSpool', description: 'A spool of the app, from the copy' });
export type RunoutSpool = z.infer<typeof RunoutSpoolSchema>;

export const RunoutSchema = z
  .object({
    id: z.string().meta({
      description: 'Names the run-out for the answer; another run-out has another one',
      example: '41-0',
    }),
    job_id: z.number().int().positive(),
    request_id: z.number().int().positive().nullable(),
    slot: RunoutSlotSchema.meta({ description: 'The slot that ran out' }),
    ran_out_at: timestamp(),
    percent: z.number().min(0).max(100),
    layer: z.number().int().min(0).nullable(),
    waiting: z.boolean().meta({ description: 'The printer is paused for it' }),
    slot_present: z
      .boolean()
      .nullable()
      .meta({
        description:
          'Whether a spool sits in that slot now, as the AMS reports it; `null` when not known (the external holder, ' +
          'or the reports are not fresh)',
      }),
    resume_blocked: z.boolean().meta({
      description:
        'A resume from the panel or the app is refused (409): the printer waits, the slot is reported empty, and no ' +
        'other slot holds the same filament in the same colour or is reported as feeding. Never while the bridge ' +
        'does not know; the ' +
        "printer's own screen always works",
    }),
    filament: z
      .object({
        filament_id: z.string().nullable(),
        material: z.string().nullable(),
        color_hex: z.string().nullable(),
      })
      .nullable()
      .meta({ description: 'What the slot was set to when the print began: what a new spool has to fit' }),
    spool: RunoutSpoolSchema.nullable().meta({
      description: 'The spool that was in the slot; `null` when none was assigned',
    }),
    left_g: z
      .number()
      .min(0)
      .nullable()
      .meta({
        description:
          'What the app would show for that spool after the print without an answer: what it says now less what the ' +
          'print took from it',
        example: 44,
      }),
    question: z.boolean().meta({
      description:
        'Whether to ask "was the spool empty?": the spool is known, and a booking of its part of the print will ' +
        'carry the answer to the app. It can be changed until the print ends',
    }),
    empty: z
      .boolean()
      .nullable()
      .meta({
        description:
          'The answer: `true` sets the spool to 0 g with the booking at the end of the print, `false` books normally, ' +
          "`null`: nobody answered – booked normally; an admin can still answer on the request's page in the app",
      }),
    next: z
      .object({
        slot: RunoutSlotSchema,
        by_itself: z.boolean().meta({
          description: 'The printer went on from another slot; `false`: a new spool in the same one',
        }),
        spool: RunoutSpoolSchema.nullable().meta({ description: '`null`: a slot without an assigned spool' }),
        same_color: z.boolean().nullable().meta({
          description: 'Whether it has the colour of the spool that ran out; `null` when either is not known',
        }),
      })
      .nullable()
      .meta({ description: 'What feeds the print from the run-out on; `null` while that is not known' }),
    choose_spool: z.boolean().meta({
      description:
        'A spool sits in the slot again and nobody said which: without a choice the rest is booked to no spool. On ' +
        'the external holder, which has no sensor: once the old spool was empty or the print goes on',
    }),
    others: z
      .array(
        z.object({
          slot: RunoutSlotSchema,
          material: z.string().nullable(),
          color_hex: z.string().nullable(),
          spool: RunoutSpoolSchema.nullable(),
          same_color: z.boolean(),
        }),
      )
      .meta({
        description:
          'While the printer waits: the other AMS slots that hold the same filament (the same filament ID) and do ' +
          'not feed this print, the same colour first. Whether the printer can go on from one was not tried yet, so ' +
          'there is no command for it: the spool can be moved into the slot that ran out',
      }),
  })
  .meta({ id: 'Runout' });
export type Runout = z.infer<typeof RunoutSchema>;

export const RunoutStateSchema = z
  .object({
    runout: RunoutSchema.nullable().meta({
      description:
        'The latest run-out of the print that runs; `null` without one, and once the same spool prints on',
    }),
  })
  .meta({ id: 'RunoutState' });
export type RunoutState = z.infer<typeof RunoutStateSchema>;

export const RunoutAnswerBodySchema = z
  .object({
    id: z.string().min(1).max(40).meta({ description: 'The `id` of the run-out answered', example: '41-0' }),
    empty: z.boolean().meta({ description: 'Whether the spool was empty' }),
  })
  .meta({ id: 'RunoutAnswer' });
export type RunoutAnswerBody = z.infer<typeof RunoutAnswerBodySchema>;
