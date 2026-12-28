// Slicing on the server (AP-60): the process profiles, a slicing with its state and the preview of its result.
// Pure zod, no Hono; the single source for the types and the OpenAPI document.
//
// A slicing takes one model of a request in the app – an STL, or one plate of an unsliced 3MF project
// (docs/SLICING_3MF.md of the main repository) –, a filament or one per colour of the project, and the plate on the
// bed. Its result is an ordinary job of the queue (`job_id`): on hold, with its pre-flight, started only after a
// person released it and confirmed the plate.
import { z } from 'zod';
import { PlateTypeSchema } from './plate.ts';
import { FilamentTargetSchema } from './preflight.ts';
import { NOZZLE_FLOWS, type NozzleFlow } from './printer.ts';

const timestamp = () => z.string().meta({ description: 'ISO 8601 in UTC', example: '2026-12-20T14:03:00Z' });

/** The largest model the bridge fetches from the app; the app itself takes models up to 50 MB. */
export const SLICING_MAX_MODEL_BYTES = 64 * 1024 * 1024;
/** What a slicing takes, by the ending of the file: an STL, or an unsliced project of Bambu Studio or OrcaSlicer. */
export const SLICING_MODEL_FORMATS = ['stl', '3mf'] as const;
export type SlicingModelFormat = (typeof SLICING_MODEL_FORMATS)[number];
/** The highest number of a colour (a project's filament) and of a plate a start can name. */
export const SLICING_MAX_COLOUR = 64;
export const SLICING_MAX_PLATE = 1000;
/** How often a model may lie on the bed in one slicing; the server's wrapper takes no more either. */
export const SLICING_MAX_COPIES = 100;
/** How many different STLs one slicing may put on the plate; all their copies together are at most the number above. */
export const SLICING_MAX_MODELS = 16;
/** Filaments per print where the slots are not known yet: one AMS. */
export const SLICING_DEFAULT_FILAMENTS = 4;
/** The id of a slicing, also the name of its work folder: a lower-case UUID. */
export const SLICING_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Where a process profile comes from: the server's own presets, or the owner's from the desktop. */
export const SLICING_PROFILE_SOURCES = ['server', 'desktop'] as const;
export type SlicingProfileSource = (typeof SLICING_PROFILE_SOURCES)[number];

/**
 * Whether a nozzle is a standard or a high-flow one, as the printer reports it and as OrcaSlicer's two nozzle types
 * for the P2S (`Standard`, `High Flow`). A file sliced for the one is never printed with the other.
 */
export const SLICING_NOZZLE_FLOWS = NOZZLE_FLOWS;
export type SlicingNozzleFlow = NozzleFlow;

/** The nozzle a slicing is for; `null` where the bridge does not know it. */
export const SlicingNozzleSchema = z
  .object({
    diameter_mm: z
      .number()
      .positive()
      .nullable()
      .meta({ description: 'The nozzle diameter in mm (0.2, 0.4, 0.6, 0.8)', example: 0.4 }),
    flow: z
      .enum(SLICING_NOZZLE_FLOWS)
      .nullable()
      .meta({ description: 'A standard or a high-flow nozzle', example: 'standard' }),
  })
  .meta({ id: 'SlicingNozzle' });
export type SlicingNozzle = z.infer<typeof SlicingNozzleSchema>;

export const SlicingNozzleStateSchema = SlicingNozzleSchema.extend({
  known: z.boolean().meta({
    description:
      'Whether the bridge knows the nozzle well enough to slice for it: its diameter and its flow type. `false` ' +
      'while the printer has never reported a nozzle (both `null`), and for a nozzle of a kind the bridge cannot ' +
      'read (`flow` `null`): the list is then empty and a slicing is refused (`slicing.nozzle_unknown`)',
  }),
}).meta({ id: 'SlicingNozzleState' });
export type SlicingNozzleState = z.infer<typeof SlicingNozzleStateSchema>;

/**
 * Why a slicing is refused before it begins, where a client acts on the reason: the code is `details[0].path` of the
 * 409 (`conflict`), as `slicing.<code>`.
 */
export const SLICING_REFUSAL_CODES = [
  'nozzle_unknown',
  'profile_wrong_nozzle',
  'materials_mixed',
  'too_many_filaments',
  'external_one_colour',
] as const;
export type SlicingRefusalCode = (typeof SLICING_REFUSAL_CODES)[number];

/** The variants a client from before `variant` knows, under their old name: the speed a profile prints at. */
export const SLICING_PROFILE_SPEEDS = ['standard', 'high_quality'] as const;
export type SlicingProfileSpeed = (typeof SLICING_PROFILE_SPEEDS)[number];

/** The word OrcaSlicer's presets for other printers give a layer height (`0.12mm Fine`, `0.24mm Draft`). */
export const SLICING_PROFILE_QUALITIES = [
  'extra_fine',
  'fine',
  'optimal',
  'standard',
  'draft',
  'extra_draft',
] as const;
export type SlicingProfileQuality = (typeof SLICING_PROFILE_QUALITIES)[number];

export const SlicingProfileSchema = z
  .object({
    id: z.string().meta({
      description:
        'Names the profile in `POST /api/slicings`: its source and its preset name. It stays the same as long as ' +
        'the preset keeps its name',
      example: 'server:0.20mm Standard @BBL P2S - tree supports (server)',
    }),
    name: z.string().meta({ description: 'The name of the preset as OrcaSlicer shows it' }),
    source: z.enum(SLICING_PROFILE_SOURCES).meta({
      description:
        '`server`: one of the presets the server brings; `desktop`: one of the owner’s own, mirrored from ' +
        'OrcaSlicer on the desktop',
    }),
    layer_height_mm: z
      .number()
      .positive()
      .nullable()
      .meta({
        description:
          'The layer height: the preset’s own value, else the one in the name of the system preset it inherits ' +
          '(`0.20mm …`); `null` when neither says',
        example: 0.2,
      }),
    variant: z
      .string()
      .nullable()
      .meta({
        description:
          'A facet to choose by, beside `layer_height_mm` and `tree_supports`: OrcaSlicer’s word after the layer ' +
          'height, in snake case – `high_quality`, `standard` or `balanced_quality` for the presets of the P2S ' +
          '(`0.20mm High Quality @BBL P2S` → `high_quality`), any other word for a preset of the owner that builds ' +
          'on something else. Said by the system preset the profile inherits, else by its own name; `null` when ' +
          'neither is named that way. The server’s presets all say it',
        example: 'high_quality',
      }),
    supports: z.boolean().meta({
      description:
        'Whether the profile generates supports (`enable_support`). `false` also when the preset leaves it to a ' +
        'system preset: those of the P2S generate none',
    }),
    support_type: z.string().nullable().meta({
      description: 'OrcaSlicer’s `support_type` when the preset sets it, e.g. `tree(auto)`',
      example: 'tree(auto)',
    }),
    inherits: z.string().nullable().meta({
      description: 'The system preset the profile builds on; `null` for a preset that stands on its own',
      example: '0.20mm Standard @BBL P2S',
    }),
    speed: z
      .enum(SLICING_PROFILE_SPEEDS)
      .nullable()
      .meta({
        description:
          'Kept for clients from before `variant`: the variant where it is `standard` or `high_quality`, else ' +
          '`null` (a `balanced_quality` profile of another nozzle has none). Read `variant` instead',
        example: 'high_quality',
      }),
    quality: z
      .enum(SLICING_PROFILE_QUALITIES)
      .nullable()
      .meta({
        description:
          'Kept for clients from before `variant`: the word the preset’s own name gives its layer height where it ' +
          'is one of OrcaSlicer’s words for other printers (`0.12mm Fine …` → `fine`), else `null`. The server’s ' +
          'presets are named as OrcaSlicer’s for the P2S, which have no such word: theirs is `standard` or ' +
          '`null`. Read `variant` instead',
        example: 'standard',
      }),
    tree_supports: z
      .boolean()
      .nullable()
      .meta({
        description:
          'Whether the profile generates tree supports: `true` for `supports` with a `support_type` that begins ' +
          'with `tree`, `false` without supports or with another type, `null` when it generates supports and the ' +
          'files do not say of which type',
      }),
  })
  .meta({ id: 'SlicingProfile' });
export type SlicingProfile = z.infer<typeof SlicingProfileSchema>;

export const SlicingProfileListSchema = z
  .object({
    profiles: z.array(SlicingProfileSchema).meta({
      description:
        'The process profiles for the nozzle in the printer, the server’s first, each group by layer height and ' +
        'name; none while the nozzle is not known',
    }),
    nozzle: SlicingNozzleStateSchema.meta({
      description:
        'The nozzle the list is for: the one the printer reports, else – while the printer is off – the one it ' +
        'reported last',
    }),
    machine: z
      .string()
      .nullable()
      .meta({
        description:
          'The printer preset a slicing uses: the server’s for the P2S with that nozzle (`P2S 0.4 nozzle ' +
          '(server)`, `P2S 0.8 nozzle HF (server)`); `null`: the nozzle is not known or the server has no preset ' +
          'for it, so nothing can be sliced',
      }),
    max_model_bytes: z
      .number()
      .int()
      .meta({ description: 'The largest model file a slicing takes, in bytes' }),
    formats: z.array(z.literal('stl')).meta({
      description:
        'Kept for clients from before 3MF projects, always `["stl"]`. Read `model_formats` instead',
    }),
    model_formats: z.array(z.enum(SLICING_MODEL_FORMATS)).meta({
      description:
        'The model files a slicing takes, by their ending: `stl`, and `3mf` for an unsliced project of Bambu ' +
        'Studio or OrcaSlicer. Absent (an older bridge): `["stl"]`',
    }),
    max_filaments: z
      .number()
      .int()
      .min(1)
      .meta({
        description:
          'How many different filaments one print may have: as many as the AMS has slots (4 while the bridge has not ' +
          'heard of them). Absent (an older bridge): 1',
        example: 4,
      }),
    max_copies: z
      .number()
      .int()
      .min(1)
      .meta({
        description:
          'How many copies of a model one slicing takes at most (`copies` of the start), whether they fit or not. ' +
          'Absent (an older bridge, which ignores `copies`): 1',
        example: SLICING_MAX_COPIES,
      }),
    max_models: z
      .number()
      .int()
      .min(1)
      .meta({
        description:
          'How many different STLs of a request one slicing puts on the plate at most: the model of the start and its ' +
          '`others`. Absent (an older bridge, which ignores `others`): 1',
        example: SLICING_MAX_MODELS,
      }),
    mock: z.boolean().meta({
      description: 'A stand-in slices, not OrcaSlicer (a bridge with mock hardware): the results are made up',
    }),
  })
  .meta({ id: 'SlicingProfileList' });
export type SlicingProfileList = z.infer<typeof SlicingProfileListSchema>;

const angle = () =>
  z
    .number()
    .min(-360)
    .max(360)
    .meta({ description: 'Degrees, counter-clockwise seen from the positive end of the axis' });

export const SlicingRotationSchema = z
  .object({ x: angle().default(0), y: angle().default(0), z: angle().default(0) })
  .meta({
    id: 'SlicingRotation',
    description:
      'The turn of the model about the axes of the bed, applied in this order: about X, then about Y, then about ' +
      'Z. Afterwards the model is set down on the bed and centred',
  });
export type SlicingRotation = z.infer<typeof SlicingRotationSchema>;

export const SlicingFilamentChoiceSchema = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('slot'), target: FilamentTargetSchema }),
    z.object({ kind: z.literal('spool'), spool_id: z.number().int().positive() }),
    z.object({
      kind: z.literal('material'),
      material: z.string().min(1).max(50),
      color_hex: z
        .string()
        .regex(/^#[0-9A-Fa-f]{6}$/)
        .nullable(),
    }),
  ])
  .meta({
    id: 'SlicingFilamentChoice',
    description:
      'What a colour is printed with: `slot` – what is in this slot; `spool` – a spool of the inventory, given its ' +
      'slot when it is in one; `material` – a material and a colour, whose slot the pre-flight finds',
  });

export type SlicingFilamentChoice = z.infer<typeof SlicingFilamentChoiceSchema>;

/** The project's filament number (from 1) and what to print it with. */
const colourNumber = () => z.number().int().min(1).max(SLICING_MAX_COLOUR);
export const coloursOnce = (list: readonly { colour: number }[]) =>
  new Set(list.map((entry) => entry.colour)).size === list.length;

/** Another STL of the same request on the same plate. */
const other = () =>
  z.object({
    file_id: z.number().int().positive(),
    copies: z.number().int().min(1).max(SLICING_MAX_COPIES),
  });
/** The `others` of a start, over the API and over the channel: no model twice, and no more pieces than for one. */
export const othersFit = (start: {
  file_id: number;
  copies?: number | null | undefined;
  others?: readonly { file_id: number; copies: number }[] | null | undefined;
}): boolean => {
  const others = start.others ?? [];
  return (
    new Set([start.file_id, ...others.map((entry) => entry.file_id)]).size === others.length + 1 &&
    (others.length === 0 ||
      others.reduce((all, entry) => all + entry.copies, start.copies ?? 1) <= SLICING_MAX_COPIES)
  );
};
export const SlicingOthersSchema = z.array(other()).max(SLICING_MAX_MODELS - 1);

export const StartSlicingBodySchema = z
  .object({
    request_id: z
      .number()
      .int()
      .positive()
      .meta({ description: 'The print request in the app that holds the model' }),
    file_id: z
      .number()
      .int()
      .positive()
      .meta({ description: 'The model file of that request: an STL or an unsliced 3MF project' }),
    plate: z
      .number()
      .int()
      .min(1)
      .max(SLICING_MAX_PLATE)
      .nullable()
      .optional()
      .meta({
        description:
          'The plate of the 3MF project to slice, by its number there (`plater_id`). `null` or absent: the only ' +
          'one; a project with several then fails (`plate_missing`)',
        example: 2,
      }),
    profile_id: z.string().min(1).max(300).meta({ description: 'A profile of `GET /api/slicing/profiles`' }),
    target: FilamentTargetSchema.optional().meta({
      description:
        'The spool to print everything with, whatever colours a project has: an AMS slot or the external holder. ' +
        'The model is sliced for its filament, and the job keeps the spool in it (`filament_spools`), or the slot ' +
        'when it has no known spool. Exactly one of `target` and ' +
        '`filaments` is given',
    }),
    filaments: z
      .array(z.object({ colour: colourNumber(), filament: SlicingFilamentChoiceSchema }))
      .min(1)
      .max(SLICING_MAX_COLOUR)
      .refine(coloursOnce)
      .optional()
      .meta({
        description:
          'Instead of `target`: a filament for every colour the plate uses, by the project’s filament number, each ' +
          'colour once. Colours given the same filament are printed as one. All of one material ' +
          '(`slicing.materials_mixed`), at most `max_filaments` different ones (`slicing.too_many_filaments`), and ' +
          'the external holder only when it is the only one (`slicing.external_one_colour`). A used colour that is ' +
          'left out fails the slicing (`colours_missing`)',
      }),
    rotate: SlicingRotationSchema.optional(),
    orient: z.boolean().default(false).meta({
      description: '`true`: OrcaSlicer lays the model down itself (auto-orient); `rotate` is then ignored',
    }),
    copies: z
      .number()
      .int()
      .min(1)
      .max(SLICING_MAX_COPIES)
      .optional()
      .meta({
        description:
          'How often the model lies on the bed, or the whole plate of a 3MF project. OrcaSlicer arranges several ' +
          'copies itself, a project’s objects then too. When not all of them fit, the slicing fails ' +
          '(`copies_do_not_fit`) and says how many do: never fewer without a word. Absent: 1',
        example: 4,
      }),
    others: SlicingOthersSchema.optional().meta({
      description:
        'Further STLs of the same request on the same plate, each `copies` times: one job with all of them, in the ' +
        'same filament and profile, arranged by OrcaSlicer. Only beside an STL (`project_unsupported` otherwise), each ' +
        'file once, at most `max_models` with the one of `file_id` and at most `max_copies` pieces in all. `rotate` ' +
        'turns the model of `file_id` alone, the others lie as their files have them; `orient` lays all of them down. ' +
        'The job counts as the result of `file_id`',
      example: [{ file_id: 12, copies: 2 }],
    }),
    replaces_job_id: z
      .number()
      .int()
      .positive()
      .nullable()
      .optional()
      .meta({
        description:
          'The job of an earlier result that this slicing is to replace, for slicing the same model again. The ' +
          'bridge deletes that job when the new result enters the queue, in the same transaction, and only if it ' +
          'still waits on hold and belongs to the same `request_id`; the new job takes its place in the queue. A ' +
          'job that was released or started meanwhile, has ended, or is of another request stays, the new job ' +
          'joins the queue beside it, and the slicing says so (warning `replaced_job_kept`). A start that is ' +
          'refused and a slicing that fails or is cancelled never touch the old job. Only the job that an ' +
          'earlier slicing of the same `request_id` and `file_id` became can be named (one of the slicings the ' +
          'bridge still lists): any other id – a job that was uploaded, one of another model, one that is not ' +
          'there – is ignored, and `replaces_job_id` of the slicing is then `null`',
        example: 17,
      }),
  })
  .refine((body) => (body.target === undefined) !== (body.filaments === undefined), { path: ['filaments'] })
  .refine(othersFit, { path: ['others'] })
  .meta({ id: 'StartSlicingRequest' });
export type StartSlicingBody = z.infer<typeof StartSlicingBodySchema>;

/** `fetching` → `slicing` → `importing` → `done`; from the first two also `cancelled`; from any of the three `failed`. */
export const SLICING_STATUSES = ['fetching', 'slicing', 'importing', 'done', 'failed', 'cancelled'] as const;
export type SlicingStatus = (typeof SLICING_STATUSES)[number];
/** Who started a slicing: an admin in the slicing view, or a person through the app's control channel. */
export const SLICING_ORIGINS = ['admin', 'app'] as const;
export type SlicingOrigin = (typeof SLICING_ORIGINS)[number];
export const ACTIVE_SLICING_STATUSES = ['fetching', 'slicing', 'importing'] as const;

export function isActiveSlicing(status: SlicingStatus): boolean {
  return (ACTIVE_SLICING_STATUSES as readonly string[]).includes(status);
}

/** Why a slicing failed. A client acts on the code; `message` says the same for a person. */
export const SLICING_ERROR_CODES = [
  'app_unreachable',
  'model_not_found',
  'model_not_stl',
  'model_too_large',
  'model_invalid',
  'profile_missing',
  'job_refused',
  'preset_invalid',
  'settings_refused',
  'filament_plate_mismatch',
  'does_not_fit',
  'copies_do_not_fit',
  'too_complex',
  'timeout',
  'slicer_busy',
  'slicer_unavailable',
  'slicing_failed',
  'result_invalid',
  'interrupted',
  'internal',
  // Only for a slicing a person started through the app (docs/SLICING_CHANNEL.md of the main repository): what the
  // bridge refuses before it begins, answered on the channel instead of as an HTTP error.
  'already_released',
  'sliced_by_admin',
  'spool_unknown',
  'profile_unknown',
  'profile_wrong_nozzle',
  'nozzle_unknown',
  'no_machine_preset',
  'plate_unknown',
  'queue_full',
  // For a 3MF project (docs/SLICING_3MF.md of the main repository).
  'project_invalid',
  'project_unsupported',
  'project_sliced',
  'project_too_large',
  'plate_missing',
  'plate_unknown_in_project',
  'colours_missing',
  'materials_mixed',
  'too_many_filaments',
  'colours_lost',
] as const;
export type SlicingErrorCode = (typeof SLICING_ERROR_CODES)[number];

/** What a finished slicing has to say without having failed. */
export const SLICING_WARNING_CODES = [
  'filament_preset_fallback',
  'filament_preset_unverified',
  'slicer_warning',
  'no_preview',
  'replaced_job_kept',
  // For a 3MF project.
  'objects_set_down',
  'objects_arranged',
] as const;
export type SlicingWarningCode = (typeof SLICING_WARNING_CODES)[number];

/** Why the job a slicing was to replace stays: the `detail` of the warning `replaced_job_kept`. */
export const SLICING_REPLACED_KEPT_REASONS = ['released', 'started', 'ended', 'other_request'] as const;
export type SlicingReplacedKeptReason = (typeof SLICING_REPLACED_KEPT_REASONS)[number];

export const SlicingErrorSchema = z
  .object({
    code: z.enum(SLICING_ERROR_CODES).meta({
      description:
        '`app_unreachable`: the app could not be reached or refused the bridge’s token; `model_not_found`: the ' +
        'app has no such model file for the request (or is too old to hand it to the bridge); `model_not_stl`, ' +
        '`model_too_large`, `model_invalid` (not a readable STL); `profile_missing`: the profile or a preset file ' +
        'is gone; `job_refused`: the server refused the job before OrcaSlicer ran (`detail` says why, e.g. a ' +
        'preset it does not find); `preset_invalid`: OrcaSlicer could not load a preset, or the profile does not fit the printer ' +
        'preset; `settings_refused`: OrcaSlicer refused the settings; `filament_plate_mismatch`: the filament is ' +
        'not meant for the plate on the bed; `does_not_fit`: nothing of the model lies on the plate, or it ' +
        'reaches over its edge; `copies_do_not_fit`: not all of the `copies` fit on the plate (`detail` `4 of 6`: ' +
        'four do; with `others` `18 of 50 pieces`; `null`: not known how many); `too_complex`: memory, triangle count or OrcaSlicer’s own time limit; `timeout`; ' +
        '`slicer_busy`; `slicer_unavailable`: the server could not run the slicer; `slicing_failed`: any other ' +
        'error of OrcaSlicer; `result_invalid`: the result is missing or cannot be read; `interrupted`: the ' +
        'bridge was restarted, or the slicer was stopped on the server; `internal`. Only for a slicing started ' +
        'through the app, refused before it began: `already_released` (the earlier result to replace was released ' +
        'meanwhile), `sliced_by_admin` (an admin sliced this model, and that job has not ended), `spool_unknown`, ' +
        '`profile_unknown`, `profile_wrong_nozzle`, `nozzle_unknown`, ' +
        '`no_machine_preset`, `plate_unknown`, `queue_full`. For a 3MF project: `project_invalid` (no readable ' +
        'project), `project_unsupported` (it holds something the bridge does not know or cannot slice as asked; ' +
        '`detail` says what), `project_sliced` (sliced already: made for one printer, it belongs in the queue’s ' +
        'upload), `project_too_large` (unpacked, or by its number of entries), `plate_missing` (several plates and ' +
        'none named), `plate_unknown_in_project`, `colours_missing` (a colour the plate uses has no filament; ' +
        '`detail` lists them), `materials_mixed`, `too_many_filaments`, `colours_lost` (OrcaSlicer’s result does ' +
        'not use exactly the filaments given: nothing is queued; `detail` lists the project’s colours that left ' +
        'nothing in it, e.g. `2, 3`)',
    }),
    message: z.string().meta({ description: 'In the language of the request (or of the live connection)' }),
    detail: z.string().nullable().meta({
      description:
        'OrcaSlicer’s own error text, or the server’s reason for a refusal, in English, when one was given',
      example: 'The input model file to the slicer can not be parsed.',
    }),
    exit_code: z
      .number()
      .int()
      .nullable()
      .meta({
        description:
          'OrcaSlicer’s return code (negative, e.g. -6), or the server’s (124 time limit, 125 refused, 126 busy); ' +
          '`null` when the slicer did not run or did not say',
      }),
  })
  .meta({ id: 'SlicingError' });

export const SlicingWarningSchema = z
  .object({
    code: z.enum(SLICING_WARNING_CODES).meta({
      description:
        '`filament_preset_fallback`: the preset the slot asked for (by its spool or its filament ID) was not ' +
        'used – OrcaSlicer has none of that filament for the nozzle in the printer, the user’s preset is for ' +
        'another nozzle, or OrcaSlicer could not load it – and the preset of a later rule was (`detail`: `<the ' +
        'preset asked for> → <the preset used>`); `filament_preset_unverified`: the filament preset used says ' +
        'for no nozzle the bridge can tell, so it may be another nozzle’s (`detail`: the preset); `slicer_warning`: a warning of OrcaSlicer ' +
        '(`detail`, said once and with the name of the uploaded file); `no_preview`: the preview could not be ' +
        'built, the job is unaffected; `replaced_job_kept`: the job named by `replaces_job_id` was not deleted, ' +
        'the new job is in the queue beside it (`detail`: `released` – it was released meanwhile, `started` – ' +
        'it is on its way to the printer or printing, `ended`, or `other_request` – it belongs to another ' +
        'request or to none); `objects_set_down`: an object of a 3MF project floated above the bed or reached ' +
        'below it and was set onto it; `objects_arranged`: the author’s arrangement of the objects was given up, ' +
        'because it does not fit the bed or left the prime tower no room',
    }),
    message: z.string(),
    detail: z.string().nullable(),
  })
  .meta({ id: 'SlicingWarning' });

export const SlicingResultSchema = z
  .object({
    print_time_seconds: z.number().int().min(0).nullable().meta({
      description: 'The whole print time, the printer’s preparation included',
      example: 1783,
    }),
    filament_grams: z.number().min(0).nullable().meta({ description: 'Model and supports', example: 4.51 }),
    support_grams: z.number().min(0).nullable().meta({
      description: 'The supports’ share of `filament_grams`; `null` when the statistics do not say',
      example: 1.34,
    }),
    filament_meters: z.number().min(0).nullable().meta({ example: 1.49 }),
    layer_count: z.number().int().min(0).nullable().meta({ example: 175 }),
    preview: z.boolean().meta({
      description: 'Whether `GET /api/slicings/{id}/preview` has the layers of the result (a BLP v1 file)',
    }),
  })
  .meta({ id: 'SlicingResult' });
export type SlicingResult = z.infer<typeof SlicingResultSchema>;

export const SlicingFilamentSchema = z
  .object({
    preset: z.string().meta({
      description:
        'The OrcaSlicer filament preset the spool’s own preset builds on, the one for the nozzle it is sliced for',
      example: 'Bambu PETG Matte @BBL P2S 0.4 nozzle',
    }),
    preset_source: z.enum(['spool', 'filament_id', 'material']).meta({
      description:
        'How it was chosen: the preset named on the spool’s filament type in the app, the system preset of the ' +
        'spool’s filament ID, or the generic preset of its material – each as OrcaSlicer has it for the nozzle ' +
        'in the printer',
    }),
    filament_id: z.string().nullable().meta({ description: 'The filament ID of the slot', example: 'GFA00' }),
    material: z.string().nullable().meta({ example: 'PLA' }),
    color_hex: z
      .string()
      .nullable()
      .meta({ description: 'The colour the file is sliced with, `#RRGGBB`', example: '#FFFFFF' }),
  })
  .meta({ id: 'SlicingFilament' });
export type SlicingFilament = z.infer<typeof SlicingFilamentSchema>;

/** One filament of a finished or running slicing, with the colours of the project printed in it. */
export const SlicingUsedFilamentSchema = SlicingFilamentSchema.extend({
  colours: z.array(z.number().int().min(1)).meta({
    description: 'The colours of the project printed in it, by their filament numbers there; none for an STL',
    example: [1, 3],
  }),
  spool_id: z.number().int().positive().nullable(),
  target: FilamentTargetSchema.nullable().meta({
    description: 'The slot the job’s filament was given; `null`: the pre-flight finds one',
  }),
  grams: z.number().min(0).nullable().meta({
    description: 'Everything of it the print takes, `purged_grams` included; `null` until `done`',
  }),
  purged_grams: z.number().min(0).nullable().meta({
    description: 'How much of `grams` is purged at changes or goes into the prime tower',
  }),
}).meta({ id: 'SlicingUsedFilament' });
export type SlicingUsedFilament = z.infer<typeof SlicingUsedFilamentSchema>;

export const SlicingSchema = z
  .object({
    id: z.string().meta({ example: '0f8fad5b-d9cb-469f-a165-70867728950e' }),
    request_id: z.number().int().positive(),
    file_id: z.number().int().positive(),
    filename: z.string().nullable().meta({
      description: 'The name of the model file in the app; `null` until the bridge has asked for it',
      example: 'bracket.stl',
    }),
    plate: z.number().int().min(1).nullable().meta({
      description:
        'The plate of a 3MF project: the one asked for, or once the project is read its only one; `null` for an STL',
    }),
    status: z.enum(SLICING_STATUSES).meta({
      description:
        '`fetching`: the bridge fetches the model from the app; `slicing`: OrcaSlicer runs; `importing`: the ' +
        'result becomes a job and its preview is built; `done`: `job_id` names the job; `failed`: see `error`; ' +
        '`cancelled`: a person cancelled it',
    }),
    status_since: timestamp().meta({ description: 'When `status` was reached: count the seconds from it' }),
    created_at: timestamp(),
    ended_at: timestamp().nullable(),
    profile: z.object({ id: z.string(), name: z.string() }),
    nozzle: SlicingNozzleSchema.meta({
      description:
        'The nozzle the model is sliced for: the one in the printer when the slicing began. The job is for that ' +
        'nozzle alone; its pre-flight blocks it while another one is in the printer',
    }),
    target: FilamentTargetSchema.nullable().meta({
      description:
        'The slot the job is given; `null` for a slicing a person started through the app (`origin` `app`): it ' +
        'names a spool or a material, and the release pre-flight maps the slot',
    }),
    spool_id: z.number().int().positive().nullable().meta({
      description:
        'The spool of the app in that slot when the slicing began, or the one the person chose; `null` without one',
    }),
    origin: z.enum(SLICING_ORIGINS).meta({
      description:
        '`admin`: started in the slicing view (`POST /api/slicings`); `app`: a person with the permission to slice ' +
        'their own request started it through the app (the control channel)',
    }),
    filament: SlicingFilamentSchema.nullable().meta({
      description:
        'What the model is sliced with; `null` until the bridge has read the slot. With several, the first of ' +
        '`filaments`',
    }),
    filaments: z.array(SlicingUsedFilamentSchema).meta({
      description:
        'Every filament of the print, each once, in the order of the job’s filaments; one for an STL and for a ' +
        'project printed in one colour',
    }),
    filament_changes: z.number().int().min(0).nullable().meta({
      description:
        'How often the print changes the filament; `null` until `done` and where OrcaSlicer did not say',
    }),
    rotate: z.object({ x: z.number(), y: z.number(), z: z.number() }),
    orient: z.boolean(),
    copies: z.number().int().min(1).meta({
      description:
        'How often the model, or the plate of a project, lies on the bed. Time and grams are those of all of them',
    }),
    others: z
      .array(
        z.object({
          file_id: z.number().int().positive(),
          filename: z.string().nullable(),
          copies: z.number().int().min(1),
        }),
      )
      .meta({
        description:
          'The further STLs on the same plate (`others` of the start), with their names once the bridge has asked for ' +
          'them. Time and grams are those of everything on the plate',
      }),
    replaces_job_id: z
      .number()
      .int()
      .positive()
      .nullable()
      .meta({
        description:
          'The job this slicing replaces when its result enters the queue (`replaces_job_id` of the start); `null` ' +
          'for none, and for an id that was ignored: no job, or not the result of an earlier slicing of this model',
      }),
    plate_type: PlateTypeSchema.meta({ description: 'The plate on the bed when the slicing began' }),
    fetched_bytes: z
      .number()
      .int()
      .min(0)
      .nullable()
      .meta({
        description:
          'How much of the model has arrived: it grows while `fetching` and stays at the last count afterwards ' +
          '(the size of the model once it is fetched); `null` before the download began',
      }),
    total_bytes: z.number().int().min(0).nullable().meta({ description: 'The size of the model file' }),
    error: SlicingErrorSchema.nullable(),
    warnings: z.array(SlicingWarningSchema),
    job_id: z
      .number()
      .int()
      .positive()
      .nullable()
      .meta({
        description:
          'The job the result became: on hold, with its pre-flight, the filament given to `target`. `null` until ' +
          '`done`, and again once that job was deleted',
      }),
    result: SlicingResultSchema.nullable().meta({ description: 'With `done`' }),
  })
  .meta({ id: 'Slicing' });
export type Slicing = z.infer<typeof SlicingSchema>;

export const SlicingListSchema = z
  .object({
    slicings: z.array(SlicingSchema).meta({ description: 'The newest first' }),
    active_id: z.string().nullable().meta({
      description: 'The slicing under way, whatever the list was narrowed to: only one runs at a time',
    }),
  })
  .meta({ id: 'SlicingList' });

export const SlicingListQuerySchema = z.object({
  request_id: z.coerce
    .number()
    .int()
    .positive()
    .optional()
    .meta({ description: 'Only the slicings of this print request' }),
});

export const SlicingIdParamSchema = z.object({
  id: z.string().regex(SLICING_ID_PATTERN, { error: 'slicingId' }).meta({ description: 'Id of the slicing' }),
});

// --- The preview: BLP v1 -------------------------------------------------------------------------------------------

/**
 * The preview of a sliced result is a file in the format "bruno layer preview" (BLP v1): the paths the G-code
 * prints, per layer and by feature, quantised and packed. The app decodes it and draws it with its own three.js.
 *
 *   bytes 0–3    the magic `BLPV`
 *   byte  4      major version, 1 – a reader refuses another major
 *   byte  5      minor version, 0 – a minor only adds keys to the header or feature ids at the end
 *   bytes 6–7    reserved, 0
 *   bytes 8–11   H, the length of the header (uint32, little endian)
 *   then         H bytes of UTF-8 JSON: the header (`SlicingPreviewHeaderSchema`)
 *   then         one block per layer, in layer order; block i has `layers.bytes[i]` bytes
 *
 * A layer's block is its paths, one after the other until the block ends. A path: `kind` (uvarint: the feature id
 * plus 32 times the index of the filament, 0 for a print in one colour), the line width in steps of 0.01 mm
 * (uvarint), the number of points n ≥ 2 (uvarint), then n times `dx`, `dy` (svarint each) in steps of
 * `xy_quantum_mm` – the first point of a path relative to the last point of the path before it in the same layer,
 * the first path of a layer relative to (0, 0). Varints are LEB128, signed ones zigzag.
 */
export const BLP_MAGIC = 'BLPV';
export const BLP_MAJOR = 1;
export const BLP_MINOR = 0;
export const BLP_FORMAT = 'bruno-layer-preview';
/** One step of x and y, and of z and a layer's height, in mm. */
export const BLP_XY_QUANTUM_MM = 0.02;
export const BLP_Z_QUANTUM_MM = 0.01;
/** The bytes before the header: magic, versions, reserved, the header's length. */
export const BLP_PREAMBLE_BYTES = 12;

/**
 * The features by their id, the index in this list. Append only: an id never changes its meaning. `other` is what
 * the G-code names and the bridge does not know.
 */
export const BLP_FEATURES = [
  'other',
  'outer_wall',
  'inner_wall',
  'overhang_wall',
  'sparse_infill',
  'solid_infill',
  'top_surface',
  'bottom_surface',
  'bridge',
  'gap_fill',
  'skirt',
  'brim',
  'support',
  'support_interface',
  'support_transition',
  'prime_tower',
  'ironing',
] as const;
export type BlpFeature = (typeof BLP_FEATURES)[number];

export const SlicingPreviewHeaderSchema = z
  .object({
    format: z.literal(BLP_FORMAT),
    version: z.literal(BLP_MAJOR),
    source: z.string().meta({
      description: 'What wrote the G-code, as its first lines say',
      example: 'OrcaSlicer 2.5.4',
    }),
    filaments: z.array(z.string()).meta({
      description: 'The colours of the filaments by their index, `#RRGGBB`, from the G-code’s settings',
      example: ['#F2754E'],
    }),
    xy_quantum_mm: z.number().meta({ description: 'One step of x and y, in mm', example: BLP_XY_QUANTUM_MM }),
    z_quantum_mm: z.number().meta({
      description: 'One step of `layers.z` and `layers.h`, in mm',
      example: BLP_Z_QUANTUM_MM,
    }),
    features: z.array(z.string()).meta({
      description: 'The names of the features by their id; a reader draws an id it does not know as `other`',
    }),
    bbox_mm: z
      .array(z.number())
      .length(6)
      .meta({
        description:
          'The box around every path, `[xmin, ymin, zmin, xmax, ymax, zmax]` in mm, in the coordinates of the ' +
          'bed; all 0 for a preview without a path',
      }),
    layer_count: z.number().int().min(0),
    path_count: z.number().int().min(0),
    point_count: z.number().int().min(0).meta({
      description: 'All points; the segments to draw are `point_count - path_count`',
    }),
    reduced: z
      .literal(true)
      .optional()
      .meta({
        description:
          'Present when the print had more segments than the budget (2 million): the paths were simplified ' +
          'further, then sparse infill was thinned, and at last only walls and supports were kept',
      }),
    layers: z
      .object({
        z: z
          .array(z.number().int())
          .meta({ description: 'The top of each layer, in steps of `z_quantum_mm`' }),
        h: z.array(z.number().int()).meta({ description: 'The thickness of each layer, in the same steps' }),
        bytes: z.array(z.number().int()).meta({
          description:
            'The length of each layer’s block: block i starts at 12 + H + the sum of the lengths before it',
        }),
        paths: z.array(z.number().int()).meta({ description: 'The paths of each layer' }),
        points: z.array(z.number().int()).meta({ description: 'The points of each layer' }),
      })
      .meta({ description: 'Parallel lists, one entry per layer' }),
  })
  .meta({
    id: 'SlicingPreviewHeader',
    description:
      'The JSON header of a preview file (BLP v1, `GET /api/slicings/{id}/preview`): after the 12 bytes of the ' +
      'file’s start (`BLPV`, major 1, minor 0, two reserved bytes, the header’s length as uint32 LE), before ' +
      'the layers’ blocks',
  });
export type SlicingPreviewHeader = z.infer<typeof SlicingPreviewHeaderSchema>;
