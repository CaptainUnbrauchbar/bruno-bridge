// A running print from slot A2 whose filament ran out, with the slots and spools around it.

import {
  followAssignment,
  markRunout,
  segmentsAtStart,
  type SegmentSpool,
} from '../../src/services/history/segments.ts';
import type { PrintRecord, RecordSegment } from '../../src/shared/history.ts';
import type { Slot } from '../../src/shared/slots.ts';
import type { Spool } from '../../src/shared/spools.ts';

export const A2 = { ams_id: 0, tray_id: 1 };
export const A4 = { ams_id: 0, tray_id: 3 };
export const T0 = '2026-12-22T13:00:00Z';
export const T1 = '2026-12-22T14:32:00Z';
export const T2 = '2026-12-22T15:27:00Z';

export const PLA_BLACK = { filament_id: 'GFL99', material: 'PLA', color_hex: '#161616FF' };

export const spool = (id: number, change: Partial<Spool> = {}): Spool => ({
  id,
  name: 'PLA Black',
  material: 'PLA',
  color_name: 'Black',
  color_hex: '#161616',
  maker: null,
  diameter_mm: 1.75,
  nozzle_temp_min: null,
  nozzle_temp_max: null,
  bed_temp_min: null,
  bed_temp_max: null,
  quantity_g: 106,
  nominal_weight_g: 1000,
  nfc_uid: null,
  bambu_tray_uuid: null,
  tray_info_idx: null,
  filament_id: 'GFL99',
  code: 'F004',
  updated_at: T0,
  synced_at: T0,
  ...change,
});

export const OLD = spool(7);
export const NEW = spool(9, { code: 'F009', quantity_g: 1000 });
export const BLUE = spool(11, {
  name: 'PLA Blue',
  code: 'F011',
  color_name: 'Blue',
  color_hex: '#0A2CA5',
  quantity_g: 740,
});

/** A slot with a spool that reports `PLA_BLACK`, unless told otherwise. */
export const slot = (tray: number, held: Spool | null, change: Partial<Slot> = {}): Slot => ({
  ams_id: 0,
  tray_id: tray,
  external: false,
  present: true,
  state: 11,
  in_use: false,
  reported: {
    tray_type: 'PLA',
    tray_info_idx: 'GFL99',
    color_hex: held?.color_hex ? `${held.color_hex}FF` : PLA_BLACK.color_hex,
    nozzle_temp_min: 190,
    nozzle_temp_max: 230,
    cali_idx: -1,
    bambu: false,
    tray_uuid: null,
    remain_percent: null,
  },
  assignment: held ? { spool_id: held.id, source: 'manual', assigned_at: T0, cali_idx: null } : null,
  spool: held,
  unverified: false,
  unknown_bambu_spool: false,
  ...change,
});
export const emptySlot = (tray: number): Slot =>
  slot(tray, null, { present: false, state: 10, reported: null });

/** The one open segment of a print of 100 g from A2. */
export const started = (spoolId: number | null): RecordSegment[] =>
  segmentsAtStart(
    [
      {
        filament_id: 1,
        type: 'PLA',
        color_hex: '#161616',
        grams: 100,
        meters: 30,
        slot: A2,
        spool_id: spoolId,
        spool_name: spoolId === null ? null : 'PLA Black',
      },
    ],
    T0,
    () => PLA_BLACK,
  );

const must = (next: RecordSegment[] | null): RecordSegment[] => {
  if (!next) throw new Error('nothing changed');
  return next;
};
/** The segments after A2 ran out at 62 %, layer 142, with what is assigned to A2 now. */
export function ranOut(assigned: SegmentSpool = null, spoolId: number | null = OLD.id): RecordSegment[] {
  const marked = must(
    markRunout(started(spoolId), A2, 62, T1, spoolId === null ? null : { id: spoolId, name: null }, 142),
  );
  const held =
    followAssignment(
      marked,
      () => null,
      62,
      T1,
      () => false,
      142,
      true,
    ) ?? marked;
  return assigned
    ? must(
        followAssignment(
          held,
          () => assigned,
          62,
          T1,
          () => false,
          142,
          true,
        ),
      )
    : held;
}

export const record = (segments: RecordSegment[], change: Partial<PrintRecord> = {}): PrintRecord => ({
  id: 41,
  source: 'queue',
  job_id: 5,
  request_id: 17,
  file_name: 'lampshade.gcode.3mf',
  plate: 1,
  sent_at: T0,
  started_at: T0,
  finished_at: null,
  duration_s: null,
  result: null,
  failure_reason: null,
  start_timed_out_at: null,
  outcome: null,
  outcome_at: null,
  progress_percent: 62,
  layer_current: 142,
  layer_total: 228,
  estimated_time_s: 9000,
  weight_grams: 100,
  filaments: [
    {
      filament_id: 1,
      type: 'PLA',
      color_hex: '#161616',
      grams: 100,
      meters: 30,
      slot: A2,
      spool_id: segments[0]?.spool_id ?? null,
      spool_name: segments[0]?.spool_name ?? null,
    },
  ],
  segments,
  energy_wh: null,
  energy_method: null,
  energy_power_wh: null,
  price_per_kwh: null,
  usage: null,
  ...change,
});
