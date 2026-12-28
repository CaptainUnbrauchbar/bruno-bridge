// Slicing for users over the bridge's control channel (docs/SLICING_CHANNEL.md of the main repository): the messages
// of the area `slicing`, and the event `slicing_ended` the bridge writes into its outbox (BRIDGE_APP_CHANNEL.md,
// section 4.6). A side ignores what it does not know, so the area can grow without a new contract.

import { z } from 'zod';
import {
  coloursOnce,
  othersFit,
  SLICING_MAX_COLOUR,
  SLICING_MAX_COPIES,
  SLICING_MAX_PLATE,
  SlicingOthersSchema,
  type SlicingErrorCode,
  type SlicingWarningCode,
} from './slicing.ts';

/** The feature the bridge names in `hello` when it slices for the app. */
export const SLICING_FEATURE = 'slicing';

/** How many app slicings wait at the bridge at most; beyond, a start is refused (`queue_full`). */
export const SLICING_LINE_MAX = 8;
/** At most this many ids in one `slicing.sync`. */
export const SLICING_SYNC_MAX = 50;
/** How long an ended slicing is worth telling the app (`expires_at` of `slicing_ended`). */
export const SLICING_ENDED_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * The longest texts the app takes in `slicing_ended`; the bridge cuts what is longer. The app takes at most 64 KiB per
 * call as well, so the warnings are fewer and their details shorter than it would allow for each.
 */
export const SLICING_ENDED_MAX = {
  message: 500,
  detail: 2000,
  warnings: 10,
  warningDetail: 1000,
  filename: 255,
  preset: 300,
  material: 50,
  filaments: 16,
} as const;
/** The event type of an ended slicing. */
export const SLICING_ENDED_EVENT = 'slicing_ended';

const AppIdSchema = z.uuid();
const Degrees = z.number().min(-360).max(360);

/** What the app names for a colour, or for everything: a spool of the inventory, or a material with a colour. */
const FilamentSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('spool'), spool_id: z.number().int().positive() }),
  z.object({
    kind: z.literal('material'),
    material: z.string().min(1).max(50),
    color_hex: z
      .string()
      .regex(/^#[0-9A-Fa-f]{6}$/)
      .nullable(),
  }),
]);

export const SlicingStartMessageSchema = z
  .object({
    type: z.literal('slicing.start'),
    slicing_id: AppIdSchema,
    request_id: z.number().int().positive(),
    file_id: z.number().int().positive(),
    profile_id: z.string().min(1).max(300),
    /** The plate of a 3MF project; `null` or absent: the only one. */
    plate: z.number().int().min(1).max(SLICING_MAX_PLATE).nullable().optional(),
    /** Everything in this filament. Exactly one of `filament` and `filaments` is given. */
    filament: FilamentSchema.nullable().optional(),
    /** A filament per colour the plate uses, by the project's filament number, each colour once. */
    filaments: z
      .array(z.object({ colour: z.number().int().min(1).max(SLICING_MAX_COLOUR), filament: FilamentSchema }))
      .min(1)
      .max(SLICING_MAX_COLOUR)
      .refine(coloursOnce)
      .nullable()
      .optional(),
    rotate: z.object({ x: Degrees, y: Degrees, z: Degrees }).nullable().optional(),
    orient: z.boolean().default(false),
    /** How often the model or the plate lies on the bed; `null` or absent (an older app): once. */
    copies: z.number().int().min(1).max(SLICING_MAX_COPIES).nullable().optional(),
    /** Further STLs of the request on the same plate; `null` or absent (an older app): none. */
    others: SlicingOthersSchema.nullable().optional(),
    replaces_job_id: z.number().int().positive().nullable().optional(),
    user_id: z.number().int().positive(),
    /** The person is an admin; an app from before the field does not say so. */
    by_admin: z.boolean().default(false),
  })
  .refine((start) => (start.filament == null) !== (start.filaments == null))
  .refine(othersFit);
export type SlicingStartMessage = z.infer<typeof SlicingStartMessageSchema>;

/** What the app sends in the area `slicing`; other types are ignored. */
export const SlicingAppMessageSchema = z.discriminatedUnion('type', [
  SlicingStartMessageSchema,
  z.object({ type: z.literal('slicing.cancel'), slicing_id: AppIdSchema }),
  z.object({ type: z.literal('slicing.discard'), slicing_id: AppIdSchema }),
  z.object({ type: z.literal('slicing.sync'), open: z.array(AppIdSchema).max(SLICING_SYNC_MAX) }),
]);
export type SlicingAppMessage = z.infer<typeof SlicingAppMessageSchema>;

export type SlicingChannelStatus =
  'waiting' | 'fetching' | 'slicing' | 'importing' | 'done' | 'failed' | 'cancelled' | 'unknown';

export type SlicingStateMessage = {
  type: 'slicing.state';
  slicing_id: string;
  status: SlicingChannelStatus;
  position: number | null;
  status_since: string | null;
  fetched_bytes: number | null;
  total_bytes: number | null;
};

export type SlicingCatalogMessage = {
  type: 'slicing.catalog';
  available: boolean;
  reason: 'nozzle_unknown' | 'no_machine_preset' | 'plate_unknown' | null;
  nozzle: { diameter_mm: number; flow: string } | null;
  plate_type: string | null;
  max_model_bytes: number;
  /** The model files a slicing takes, by their ending; absent from an older bridge: `["stl"]`. */
  model_formats: string[];
  /** How many different filaments one print may have; absent from an older bridge: 1. */
  max_filaments: number;
  /** How many copies of a model one slicing takes; absent from an older bridge, which ignores `copies`: 1. */
  max_copies: number;
  /** How many different STLs one slicing takes; absent from an older bridge, which ignores `others`: 1. */
  max_models: number;
  mock: boolean;
  profiles: {
    id: string;
    name: string;
    layer_height_mm: number | null;
    variant: string | null;
    tree_supports: boolean | null;
    supports: boolean;
  }[];
};

/**
 * The answer to every `slicing.discard`, once nothing of the slicing runs any more and its job, if it waited on hold,
 * is deleted. The app repeats a discard after every `hello` until it has this.
 */
export type SlicingDiscardedMessage = { type: 'slicing.discarded'; slicing_id: string };

export type SlicingBridgeMessage = SlicingStateMessage | SlicingCatalogMessage | SlicingDiscardedMessage;

/** A text in both languages of the app. */
export type BothLanguages = { en: string; de: string };

/** The error codes of `slicing_ended`: the bridge's failures and the refusals of an app slicing. */
export type SlicingEndedErrorCode = SlicingErrorCode | 'queue_full';

/** `data` of the event `slicing_ended`. */
export type SlicingEndedData = {
  slicing_id: string | null;
  app_slicing_id: string | null;
  origin: 'admin' | 'app';
  request_id: number;
  file_id: number;
  filename: string | null;
  status: 'done' | 'failed' | 'cancelled';
  error: { code: SlicingEndedErrorCode; message: BothLanguages; detail: string | null } | null;
  warnings: { code: SlicingWarningCode; message: BothLanguages; detail: string | null }[];
  result: {
    print_time_seconds: number | null;
    filament_grams: number | null;
    support_grams: number | null;
    filament_meters: number | null;
    layer_count: number | null;
    preview: boolean;
  } | null;
  profile: { id: string; name: string } | null;
  filament: {
    preset: string | null;
    material: string | null;
    color_hex: string | null;
    spool_id: number | null;
  } | null;
  /** The plate of a 3MF project; `null` for an STL and for a slicing that never read its project. */
  plate: number | null;
  /** Every filament of the print, each once; `filament` is the first. Empty for one that never began. */
  filaments: {
    /** The project's colours printed in it; none for an STL. */
    colours: number[];
    material: string | null;
    color_hex: string | null;
    spool_id: number | null;
    /** What the print takes of it, `purged_grams` (purged at changes, and the prime tower) included. */
    grams: number | null;
    purged_grams: number | null;
  }[];
  filament_changes: number | null;
  nozzle: { diameter_mm: number | null; flow: string | null } | null;
  plate_type: string | null;
  job_id: number | null;
  /**
   * The jobs that went from the queue when this slicing's own was added, also when that one was dropped since: what
   * the app shows as their result is gone.
   */
  replaced_job_ids: number[];
};
