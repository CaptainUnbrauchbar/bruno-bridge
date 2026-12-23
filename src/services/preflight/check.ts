// Pure pre-flight check (AP-23): verifies every condition required before starting a job on the printer.
// No I/O, no clock, no database, no Hono.
//
// Checked invariants:
//   1. Printer reachable and idle / ready (`idle`, `finished`, `failed`)
//   2. Plate confirmed `clear` (the plate rule: nothing starts unless the plate is confirmed clear)
//   3. USB stick present (addition 2)
//   4. Printer model matches the file
//   5. Nozzle matches the file: its diameter, and its kind – a standard or a high-flow one. A file for another
//      nozzle is never started (owner, 2026-12-20: it risks the hardware): a high-flow file asks a standard nozzle
//      of the same diameter for about twice the plastic it can melt. **Unknown is never taken for a match:** a file
//      that does not say its kind, or names one the bridge does not print with, blocks, and so does a printer whose
//      nozzle is of a kind the bridge cannot read. Every file of a slicer that knows the P2S says it (OrcaSlicer,
//      Bambu Studio), so only a file that was changed or is of an odd make waits there.
//   6. Plate type of the file matches the plate set on the bed (addition 20, B16)
//   7. Every used filament mapped cleanly by material and colour (not filament id) to a loaded AMS tray or the
//      external spool; anything ambiguous blocks and waits in the queue with a reason.
//
// 1-3 are of scope `moment` (can it start right now), 4-7 of scope `job` (does the job fit the printer). The phase
// `release` evaluates the job scope only, so a compatible job can be released while another one prints; the phase
// `start` evaluates everything, right before the start.

import type { ApiMessages } from '../../shared/i18n/api/index.ts';
import { normalizePlateType, plateTypeLabel, type PlateType } from '../../shared/plate.ts';
import type {
  AmsUnit,
  ExternalSpool,
  NozzleFlow,
  PrinterSnapshot,
  PrinterStateName,
} from '../../shared/printer.ts';
import type {
  ChosenSpool,
  FilamentTarget,
  ManualFilamentMapping,
  PreflightBlocker,
  PreflightNote,
  PreflightPhase,
  PreflightResult,
  PreflightWarning,
} from '../../shared/preflight.ts';
import type { ParsedFilament } from '../../shared/threemf.ts';
import type { PlateState } from '../queue/machine.ts';
import { slotLabel } from '../printer/kprofile.ts';
import { EXTERNAL_AMS_ID, type SlotDetail } from '../printer/model.ts';
import {
  mapFilaments,
  spoolIdKey,
  targetKey,
  type SpoolIds,
  type SpoolPlace,
  type SpoolRemainingInfo,
} from './mapping.ts';
import { canonicalPrinterModel } from './models.ts';
import { countsIn, scopeBlocker, type UnscopedBlocker } from './scope.ts';

const READY_PRINTER_STATES = new Set<PrinterStateName>(['idle', 'finished', 'failed']);
const NOZZLE_EPSILON = 0.005;

export type PreflightFileInfo = {
  printer_model_id: string | null;
  printer_model: string | null;
  nozzle_diameter: number | null;
  /** The kind of nozzle the file is sliced for; `null`: it does not say one clear kind. */
  nozzle_flow: NozzleFlow | null;
  plate_type: string | null;
  filaments: readonly ParsedFilament[];
};

export type PreflightPrinterInfo = {
  reachable: boolean;
  state: PrinterStateName;
  plate_state: PlateState;
  bed_plate_type: PlateType | null;
  usb_stick: boolean | null;
  printer_model: string | null;
  printer_model_id?: string | null;
  nozzle_diameter: number | null;
  /** The kind of nozzle in the printer; `null`: it reports none the bridge can read. */
  nozzle_flow: NozzleFlow | null;
  ams: readonly AmsUnit[];
  external_spool: ExternalSpool | null;
  /** The spools' tag ids per slot (`spoolIdsOfSlots`), for the job's `preflight_fingerprint`; none without. */
  spool_ids?: SpoolIds;
};

export type PreflightInput = {
  file: PreflightFileInfo;
  printer: PreflightPrinterInfo;
  overrides?: readonly ManualFilamentMapping[];
  spools?: readonly SpoolRemainingInfo[];
  /** The spools a person chose for the job's filaments, and where the spools are now. */
  chosenSpools?: readonly ChosenSpool[];
  spoolPlaces?: readonly SpoolPlace[];
};

export type PreflightOptions = {
  /** `release`: job-scope checks only (may the job be released?); `start` (default): every check. */
  phase?: PreflightPhase;
};

/** What `preflightPrinterFromSnapshot` reads: a snapshot, or a reading with the plate as the queue keeps it. */
export type PreflightSnapshot = Pick<
  PrinterSnapshot,
  | 'connection'
  | 'state'
  | 'usb_stick'
  | 'firmware'
  | 'nozzle_diameter'
  | 'nozzle_flow'
  | 'ams'
  | 'external_spool'
> & { plate: Pick<PrinterSnapshot['plate'], 'state' | 'type'> };

/** Extracts `PreflightPrinterInfo` from a live `PrinterSnapshot` (with optional fallbacks when reports omit fields). */
export function preflightPrinterFromSnapshot(
  snapshot: PreflightSnapshot,
  fallbacks: { printer_model?: string | null; nozzle_diameter?: number | null } = {},
): PreflightPrinterInfo {
  const otaProduct = snapshot.firmware.modules?.find((m) => m.name === 'ota')?.product ?? null;
  return {
    reachable: snapshot.connection.reachable,
    state: snapshot.state,
    plate_state: snapshot.plate.state,
    bed_plate_type: snapshot.plate.type,
    usb_stick: snapshot.usb_stick,
    printer_model: otaProduct ?? fallbacks.printer_model ?? null,
    nozzle_diameter: snapshot.nozzle_diameter ?? fallbacks.nozzle_diameter ?? null,
    // Never a fallback: only what the printer reports of its nozzle counts.
    nozzle_flow: snapshot.nozzle_flow ?? null,
    ams: snapshot.ams,
    external_spool: snapshot.external_spool,
  };
}

/** What `spoolIdsOfSlots` reads of a slot. */
export type SpoolIdSlot = Pick<SlotDetail, 'ams_id' | 'tray_id' | 'present' | 'tray_uuid'>;

/**
 * The tag id of the spool in each slot from the slot details of the printer's reports (the state store, the
 * simulation): a slot known to be empty has none. The ids stay inside the bridge (`SpoolIds`).
 */
export function spoolIdsOfSlots(slots: readonly SpoolIdSlot[] | null | undefined): SpoolIds {
  const ids = new Map<string, string>();
  for (const slot of slots ?? []) {
    if (slot.tray_uuid === null || slot.present === false) continue;
    const target =
      slot.ams_id === EXTERNAL_AMS_ID
        ? ({ kind: 'external' } as const)
        : ({ kind: 'ams', unit: slot.ams_id, slot: slot.tray_id } as const);
    ids.set(spoolIdKey(target), slot.tray_uuid);
  }
  return ids;
}

/** Whether the snapshot names a printer model the pre-flight can resolve (the answer to `get_version`). */
export function preflightKnowsPrinterModel(snapshot: PreflightSnapshot): boolean {
  const printer = preflightPrinterFromSnapshot(snapshot);
  return canonicalPrinterModel(printer.printer_model_id ?? null, printer.printer_model) !== null;
}

/**
 * Stable fingerprint of the inputs that affect release pre-flight (phase `release`): plate type, printer model,
 * nozzle diameter and kind, AMS trays and external spool (present, material, colour, filament id), the spools' tag ids
 * (`spoolIds`: the result keeps them for the job's `preflight_fingerprint`, so a tag that arrives a report after
 * the contents must bring a re-check too) and what the copy says is left on them (`spools`: it changes with a
 * booking, a weighing or an assignment, not with a status report, so the low-filament warning follows it) with
 * the colour of the spool assigned there (`spool_color_mismatch`), and which spool is in which slot (`places`: two
 * spools of one filament that change places are the same to the printer, and not to a job one was chosen for). Unrelated
 * fields (temperatures, progress, `in_use`, `remain_percent`, `plate.state`, `usb_stick`, `gcode_state`) are
 * excluded so routine status reports do not trigger re-checks: a Bambu spool's estimate follows the next re-check.
 */
export function preflightInputFingerprint(
  snapshot: PreflightSnapshot,
  spoolIds: SpoolIds,
  spools: readonly SpoolRemainingInfo[] = [],
  places: readonly SpoolPlace[] = [],
): string {
  const printerModel = snapshot.firmware.modules?.find((m) => m.name === 'ota')?.product ?? null;
  const ams = [...snapshot.ams]
    .sort((a, b) => a.id - b.id)
    .map((unit) => ({
      id: unit.id,
      trays: [...unit.trays]
        .sort((a, b) => a.slot - b.slot)
        .map((tray) => ({
          slot: tray.slot,
          present: tray.present,
          material: tray.material,
          color_hex: tray.color_hex,
          filament_id: tray.filament_id ?? null,
        })),
    }));
  const ext = snapshot.external_spool;
  const externalSpool = ext
    ? {
        present: ext.present,
        material: ext.material,
        color_hex: ext.color_hex,
        filament_id: ext.filament_id ?? null,
      }
    : null;
  return JSON.stringify({
    plate_type: snapshot.plate.type,
    printer_model: printerModel,
    nozzle_diameter: snapshot.nozzle_diameter ?? null,
    nozzle_flow: snapshot.nozzle_flow ?? null,
    ams,
    external_spool: externalSpool,
    spool_ids: [...spoolIds].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    spools: spools
      .map((spool): [string, number, string | null] => [
        targetKey(spool.target),
        spool.remaining_grams,
        spool.color_hex ?? null,
      ])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    places: places.map((place) => [place.spool_id, targetKey(place.target), place.read].join(' ')).sort(),
  });
}

/**
 * Runs the pre-flight checks of a phase and produces the proposed (or overridden) AMS / external-spool mapping.
 * Every blocker and warning carries its scope; phase `release` leaves out those of scope `moment`.
 */
export function runPreflight(
  { file, printer, overrides, spools, chosenSpools, spoolPlaces }: PreflightInput,
  { phase = 'start' }: PreflightOptions = {},
): PreflightResult {
  const blockers: UnscopedBlocker[] = [];

  // 1. Printer reachable and idle/ready
  if (!printer.reachable) {
    blockers.push({ code: 'printer_unreachable' });
  } else if (printer.state === 'unknown') {
    blockers.push({ code: 'printer_state_unknown' });
  } else if (!READY_PRINTER_STATES.has(printer.state)) {
    blockers.push({ code: 'printer_busy', actual: printer.state });
  }

  // 2. Plate confirmed clear (the plate safety rule)
  if (printer.plate_state === 'unknown') {
    blockers.push({ code: 'plate_not_confirmed' });
  } else if (printer.plate_state === 'occupied') {
    blockers.push({ code: 'plate_occupied' });
  }

  // 3. USB stick present (addition 2)
  if (printer.usb_stick === false) {
    blockers.push({ code: 'usb_stick_missing' });
  } else if (printer.usb_stick === null) {
    blockers.push({ code: 'usb_stick_unknown' });
  }

  // 4. Printer model match
  const fileModel = canonicalPrinterModel(file.printer_model_id, file.printer_model);
  const printerModel = canonicalPrinterModel(printer.printer_model_id ?? null, printer.printer_model);
  if (!fileModel) {
    blockers.push({ code: 'printer_model_unknown_in_file' });
  } else if (!printerModel) {
    blockers.push({ code: 'printer_model_unknown_on_printer' });
  } else if (fileModel.key !== printerModel.key) {
    blockers.push({
      code: 'printer_model_mismatch',
      expected: fileModel.label,
      actual: printerModel.label,
    });
  }

  // 5. Nozzle diameter match
  if (file.nozzle_diameter === null) {
    blockers.push({ code: 'nozzle_unknown_in_file' });
  } else if (printer.nozzle_diameter === null) {
    blockers.push({ code: 'nozzle_unknown_on_printer' });
  } else if (Math.abs(file.nozzle_diameter - printer.nozzle_diameter) >= NOZZLE_EPSILON) {
    blockers.push({
      code: 'nozzle_mismatch',
      expected: String(file.nozzle_diameter),
      actual: String(printer.nozzle_diameter),
    });
  }

  // 5b. The kind of nozzle, whatever the diameters say: each side has to name its kind, and they have to be the same.
  if (file.nozzle_flow === null) {
    blockers.push({ code: 'nozzle_flow_unknown_in_file' });
  } else if (printer.nozzle_flow === null) {
    blockers.push({ code: 'nozzle_flow_unknown_on_printer' });
  } else if (file.nozzle_flow !== printer.nozzle_flow) {
    blockers.push({ code: 'nozzle_flow_mismatch', expected: file.nozzle_flow, actual: printer.nozzle_flow });
  }

  // 6. Plate type on the bed vs plate type of the file (addition 20, B16)
  const filePlateType = normalizePlateType(file.plate_type);
  if (printer.bed_plate_type === null) {
    blockers.push({ code: 'bed_plate_type_unset' });
  } else if (filePlateType === null) {
    blockers.push({ code: 'file_plate_type_unknown' });
  } else if (filePlateType !== printer.bed_plate_type) {
    blockers.push({
      code: 'plate_type_mismatch',
      expected: filePlateType,
      actual: printer.bed_plate_type,
    });
  }

  // 7. Filament & AMS / external-spool mapping
  const mapping = mapFilaments({
    filaments: file.filaments,
    ams: printer.ams,
    external_spool: printer.external_spool,
    overrides,
    spools,
    chosen_spools: chosenSpools,
    spool_places: spoolPlaces,
    spool_ids: printer.spool_ids,
  });

  const scoped = [...blockers.map(scopeBlocker), ...mapping.blockers].filter((b) => countsIn(phase, b));
  return {
    phase,
    status: scoped.length === 0 ? 'passed' : 'blocked',
    blockers: scoped,
    warnings: mapping.warnings.filter((w) => countsIn(phase, w)),
    ...(mapping.notes.length > 0 ? { notes: mapping.notes } : {}),
    filaments: mapping.entries,
    // Keep the ready-to-send print_mapping whenever filament mapping succeeded, so the UI can show it even while
    // e.g. the plate still awaits confirmation. Only a `passed` result may be sent to the printer.
    print_mapping: mapping.print_mapping,
  };
}

/** A place in a sentence: `in slot A2`, `on the external holder`. */
const placeText = (target: FilamentTarget | undefined, m: ApiMessages): string =>
  target === undefined
    ? '?'
    : target.kind === 'external'
      ? m.preflight.onHolder
      : m.preflight.inSlot(slotLabel(target.unit, target.slot));

/** Formats a `PreflightNote` into a human-readable message in the requested language (`en` or `de`). */
export function formatPreflightNote(note: PreflightNote, m: ApiMessages): string {
  return m.preflight.notes.spool_moved(
    note.spool,
    placeText(note.target, m),
    // Both in the AMS: the slot alone, "in slot A3 now instead of A1".
    note.from.kind === 'ams' && note.target.kind === 'ams'
      ? slotLabel(note.from.unit, note.from.slot)
      : placeText(note.from, m),
  );
}

/** Formats a `PreflightBlocker` into a human-readable message in the requested language (`en` or `de`). */
export function formatPreflightBlocker(blocker: PreflightBlocker, m: ApiMessages): string {
  const t = m.preflight.blockers;
  switch (blocker.code) {
    case 'printer_model_mismatch':
      return t.printer_model_mismatch(blocker.expected ?? '?', blocker.actual ?? '?');
    case 'nozzle_mismatch':
      return t.nozzle_mismatch(blocker.expected ?? '?', blocker.actual ?? '?');
    case 'nozzle_flow_mismatch':
      return t.nozzle_flow_mismatch(blocker.expected === 'high_flow', blocker.actual === 'high_flow');
    case 'plate_type_mismatch':
      return t.plate_type_mismatch(
        plateTypeLabel(blocker.expected ?? '?'),
        plateTypeLabel(blocker.actual ?? '?'),
      );
    case 'filament_no_matching_material':
      return t.filament_no_matching_material(String(blocker.filament_id ?? '?'), blocker.expected ?? '?');
    case 'filament_ambiguous':
      return t.filament_ambiguous(String(blocker.filament_id ?? '?'), blocker.expected ?? '?');
    case 'filament_material_mismatch':
      return t.filament_material_mismatch(
        String(blocker.filament_id ?? '?'),
        blocker.expected ?? '?',
        blocker.actual ?? '?',
      );
    case 'filament_target_empty':
      return t.filament_target_empty(String(blocker.filament_id ?? '?'));
    case 'ams_reading':
      return t.ams_reading(String(blocker.filament_id ?? '?'));
    case 'spool_not_loaded':
      return t.spool_not_loaded(blocker.expected ?? '?', (blocker.substitutes ?? []).length > 0);
    case 'spool_in_two_slots': {
      const labels = (targets: readonly FilamentTarget[]) =>
        targets
          .map((target) =>
            target.kind === 'ams' ? slotLabel(target.unit, target.slot) : m.preflight.holderShort,
          )
          .reduce((one, other) => (one === '' ? other : m.preflight.both(one, other)), '') || '?';
      const places = blocker.candidates ?? [];
      // The external holder has no reader: only the slots of the AMS can be read again.
      return t.spool_in_two_slots(
        blocker.expected ?? '?',
        labels(places),
        labels(places.filter((target) => target.kind === 'ams')),
      );
    }
    case 'spool_slot_taken':
      return t.spool_slot_taken(blocker.expected ?? '?', placeText(blocker.target, m), blocker.actual ?? '?');
    case 'spool_slot_unverified':
      return t.spool_slot_unverified(blocker.expected ?? '?', placeText(blocker.target, m));
    default:
      return t[blocker.code];
  }
}

/** Formats a `PreflightWarning` into a human-readable message in the requested language (`en` or `de`). */
export function formatPreflightWarning(warning: PreflightWarning, m: ApiMessages): string {
  const t = m.preflight.warnings;
  switch (warning.code) {
    case 'color_mismatch':
      return t.color_mismatch(
        String(warning.filament_id ?? '?'),
        warning.expected ?? '?',
        warning.actual ?? '?',
      );
    case 'color_unknown':
      return t.color_unknown(String(warning.filament_id ?? '?'), warning.expected ?? '?');
    case 'low_filament':
      return (warning.tight === true ? t.low_filament_tight : t.low_filament)(
        String(warning.required_grams ?? '?'),
        String(warning.remaining_grams ?? '?'),
      );
    case 'external_spool_unverified':
      return t.external_spool_unverified;
    case 'external_spool_loaded':
      return t.external_spool_loaded;
    case 'override_filament_not_used':
      return t.override_filament_not_used(String(warning.filament_id ?? '?'));
    case 'spool_color_mismatch':
      return t.spool_color_mismatch(
        warning.target === undefined
          ? '?'
          : warning.target.kind === 'external'
            ? t.externalHolder
            : t.amsSlot(slotLabel(warning.target.unit, warning.target.slot)),
        warning.expected ?? '?',
        warning.actual ?? '?',
      );
    case 'other_spool_in_slot':
      return t.other_spool_in_slot(
        String(warning.filament_id ?? '?'),
        warning.expected ?? '?',
        placeText(warning.target, m),
        warning.actual ?? '?',
      );
  }
}
