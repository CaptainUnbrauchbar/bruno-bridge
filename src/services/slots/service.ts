// The spools in the AMS slots and the external holder (AP-33): which spool of the app sits where, putting a spool
// into a slot (writing the slot and selecting its K profile through the control service), forgetting one, and the
// watcher that ends assignments the printer's reports contradict and assigns original Bambu spools by their spool
// ID. Kept in SQLite (`slot_assignment`), so it survives a restart. No Hono.
//
// Rules (docs/ARCHITECTURE.md, "AMS slots and spool assignment"):
//   - A spool sits in one slot at most: assigning it elsewhere moves it.
//   - A slot with an original Bambu spool is never written; it takes only the spool of the copy with its spool ID.
//   - Any other slot is written first (`writeSlot`: confirmed by a report) and assigned only once that succeeded;
//     a K profile that could not be selected does not undo it.
//   - Forgetting an AMS slot's assignment sends nothing to the printer: the AMS reports its spool by itself.
//   - Releasing the external holder, which has no sensor, also resets its filament setting at the printer
//     (`clearExternalHolder`: once, read back from the next report), so that the printer, the panel and the app show it
//     empty – with or without an assignment. Refused (409, nothing forgotten) unless the printer is in a known idle
//     state and does not feed from the holder; 503 and nothing forgotten in the seconds after a reconnect
//     (`awaiting_slots`, try again). A printer that is unreachable or silent, or does not show the holder empty, does
//     not keep the assignment: the answer says so (`printer_reset`).
//   - During a print (owner, 2026-12-19, decision 3 of to-do `print-multi-spool-runout`): a slot the running print
//     feeds from – the one loaded while the printer works on a print, or one the print's record maps a filament to
//     (`printsFrom`) – is never written. A spool whose material and filament ID are the ones the slot is set to is
//     assigned all the same, without a word to the printer (`k_profile` `null`): the spool swapped in after a
//     run-out. Any other spool is refused (409) with what the slot is set to. Until the AMS reads such a slot again
//     (it reads no tag during a print, `unverified`) its tag fields are the spool's before and end no assignment.
//   - When the holder's spool is assigned to an AMS slot (it moves, `moved`, through the API, a scan or the watcher),
//     the holder is reset in the background by the same rules; the assignment never fails because of it, and a
//     refusal or `not_confirmed` is only logged.
//   - The load window after an NFC scan (../spool-load/) assigns through `assign` too, with the source `scan`: the
//     same rules, the same write.
//   - The feed check and the re-read of an AMS slot go through the control service (`checkSlotFeed`, `rereadSlot`).
//     A re-read is the way out for an unverified slot: the watcher sees its read states like those of a push, so the
//     slot is verified, an original Bambu spool the copy knows is assigned by its spool ID, and any other slot keeps
//     its assignment (released only by the rules below). A confirmed re-read verifies the slot even if a report of
//     it was missed (the simulation is polled), and the watcher looks at the latest report once more before the
//     answer, so that the answer shows the assignment.
//   - The watcher acts on fresh reports only (`rules.ts`), and keeps which slots the AMS has not read since they
//     were seen empty (`unverified`) – in the database (migration 0021, `slot_unverified`), so that a restart does
//     not take the stale tag fields of such a slot for a read: that would end an assignment made since without a
//     write and give the slot back to the spool before by its old spool ID. A slot the AMS read while the bridge was
//     down, or before its first report after the printer's boot, stays unverified until a re-read or the next push
//     – unless it shows a tag other than the one it showed before it was seen empty (kept with the mark): then it
//     was read (`retagged` in rules.ts; nothing is assigned by a tag that may be the spool's before).
//   - Read-only (the replay of a recording): no watcher, and no assignment changes through the API (503).
//   - Before a print starts, the control service selects the K profiles of the used slots again
//     (`assignedProfiles`): every slot with a spool the bridge wrote, never one with an original Bambu spool.
//   - The spool shown in a slot is the app's, read fresh by its tag ID (owner, 2026-12-19; `SpoolService.fresh`): an
//     assignment reads the app first and writes the slot from what it says; the list answers from the copy at once
//     (`spools_stale` says when that is all there is, the app being unreachable) and `freshen` – the panel opening
//     the AMS view, a live client connecting – asks the app in the background. Every assignment does too, and every
//     change of the copy sends the list again (event `null`), so the panel shows the app's values without waiting.

import { AppError, conflict, notFound, unavailable } from '../../lib/errors.ts';
import type { Logger } from '../../lib/log.ts';
import { isoNow } from '../../lib/time.ts';
import type {
  ExternalReset,
  Slot,
  SlotAssignResult,
  SlotEvent,
  SlotFeedCheckResult,
  SlotFreshness,
  SlotList,
  SlotListFreshness,
  SlotParam,
  SlotReleaseReason,
  SlotReleaseResult,
  SlotRereadResult,
} from '../../shared/slots.ts';
import type { Spool } from '../../shared/spools.ts';
import type { Database } from '../../db/database.ts';
import type { FilamentTarget } from '../../shared/preflight.ts';
import { validateAmsSlotAddress, validateSlotAddress } from '../printer/commands.ts';
import {
  findSlot,
  isSlotsAwaitedError,
  slotsAwaitedError,
  type PrinterControlService,
} from '../printer/control.ts';
import type { AssignedSlotProfile } from '../printer/kprofile.ts';
import { normalizeMaterial, type SpoolPlace, type SpoolRemainingInfo } from '../preflight/mapping.ts';
import { EXTERNAL_AMS_ID, EXTERNAL_TRAY_ID, TRAY_READY, type SlotDetail } from '../printer/model.ts';
import type { SlicerPresetLookup } from '../printer/snapshot.ts';
import type { SpoolService } from '../spools/service.ts';
import { bambuSpoolIdOf, releaseReason, retagged, shownTag, verificationOf } from './rules.ts';
import { slotSettingOfSpool } from './setting.ts';
import type { SlotObservation, SlotSource } from './source.ts';
import {
  createSlotAssignmentStore,
  createSlotUnverifiedStore,
  type AssignmentRow,
  type SlotTag,
} from './store.ts';

/** `event` is `null` when only the spools of the copy changed, not an assignment. */
export type SlotListener = (event: SlotEvent | null, list: SlotList) => void;

export interface SlotService {
  /** Every slot the printer reports and the external holder, with its assignment and spool. */
  list(): SlotList;
  /**
   * Asks the app for the spools' current data in the background (`SpoolService.fresh`), for a list about to be
   * shown: a copy that changes sends the list again. Never waits and never throws; nothing in the replay.
   */
  freshen(): void;
  /**
   * Puts a spool of the copy into a slot (see the rules above). `source` says how a written slot's assignment is
   * kept: `manual` (the default) or `scan` (the load window after an NFC scan); a slot with an original Bambu spool
   * is always kept as `bambu`.
   */
  assign(
    slot: SlotParam,
    spoolId: number,
    options?: { source?: 'manual' | 'scan' },
  ): Promise<SlotAssignResult>;
  /**
   * Forgets the assignment of a slot. Nothing is sent to the printer for an AMS slot; the external holder's filament
   * setting is reset as well (see the rules above), and `printer_reset` says how that ended.
   */
  release(slot: SlotParam): Promise<SlotReleaseResult>;
  /** The feed check of an AMS slot (`ams_select_slot`), with the slot afterwards. */
  checkFeed(slot: SlotParam): Promise<SlotFeedCheckResult>;
  /** Reads an AMS slot's spool again (`ams_get_rfid`), with the slot afterwards (see the rules above). */
  reread(slot: SlotParam): Promise<SlotRereadResult>;
  /**
   * The slots holding a spool the bridge wrote – never an original Bambu spool, whose profile the printer manages –
   * with the K profile it chose last and the filament ID it writes for the spool: the start checks those slots.
   * Empty for the replay.
   */
  assignedProfiles(): AssignedSlotProfile[];
  /**
   * Keeps the K profile the start chose again for a slot with a spool the bridge wrote, so that the next start finds
   * it (and sends nothing), with the nozzle diameter (mm) it was chosen for – a later nozzle change is noticed by it.
   * Nothing for another slot or the replay.
   */
  keepKProfile(
    address: { amsId: number; trayId: number },
    caliIdx: number,
    nozzleDiameter: number | null,
  ): void;
  /** Starts the watcher on the printer's reports. */
  start(): void;
  stop(): void;
  /** Every change of an assignment, with the list afterwards; while started, also every change of the copy. */
  subscribe(listener: SlotListener): () => void;
  /**
   * The OrcaSlicer preset names of the spools in the slots now, for the printer snapshot: per slot the
   * `slicer_preset` of the assigned spool's copy. `null` for a slot without an assignment, an AMS slot the latest
   * report does not show occupied (the external holder: one known empty), a spool whose material is not the one
   * the slot reports (or either is unknown), a spool without a name, whenever the slot values are not fresh
   * (`freshness()`: an old name could belong to a spool that left meanwhile), and always in the replay (its slots
   * are no printer's now). Only the name leaves the copy.
   */
  slicerPresets(): SlicerPresetLookup;
  /**
   * What is left on the spools in the slots now, for the pre-flight's low-filament warning: per slot the
   * `quantity_g` of the assigned spool's copy, by the same rules as `slicerPresets` (an occupied slot reporting the
   * spool's material, fresh slot values, never in the replay). A spool with 0 g or less is left out: the app gives a
   * spool entered without any weight 0 g, and an empty spool is not loaded, so on a loaded spool it means unknown.
   */
  spoolRemaining(): SpoolRemainingInfo[];
  /**
   * Where the spools are, for a job a spool was chosen for: each assigned spool with its slot, and each one whose tag a
   * slot shows – the same spool twice while two slots show it. `read` is `false` for a tag the AMS has not read since the
   * slot was seen empty, which may be the one of the spool before; a spool a person assigned there is certain. Not an assignment the next look of the watcher ends (`releaseReason`). As last known while the printer
   * is out of sight, like the trays the pre-flight maps to: the start looks again. None in the replay.
   */
  spoolPlaces(): SpoolPlace[];
  /** Whether the slot values are the printer's right now, and if not why and since when; `list()` carries the same. */
  freshness(): SlotListFreshness;
  /**
   * Whether a running print feeds from this slot so that `assign` writes nothing to it and takes only a spool with
   * the slot's material and filament ID (see the rules above, "During a print"). `false` without a fresh report of
   * the slot, and for a slot whose original Bambu spool the AMS has read: that one goes by its spool ID, as ever.
   */
  feedsPrint(slot: SlotParam): boolean;
  /**
   * Throws the refusal `assign` would give this spool of the copy for a slot a running print feeds from
   * (`feedsPrint`): its material or filament ID is not the slot's. Nothing for any other slot, and for a spool that
   * fits. For whoever sets a slot before the assignment (the load window's choice by hand).
   */
  requireFitsPrint(slot: SlotParam, spoolId: number): void;
}

export type SlotServiceOptions = {
  db: Database;
  source: SlotSource;
  control: PrinterControlService;
  spools: SpoolService;
  log: Logger;
  now?: () => Date;
  /** The replay of a recording: its slots are no printer's now. No watcher; `assign` and `release` answer 503. */
  readOnly?: boolean;
  /**
   * Whether the print that runs feeds a filament from this slot, by its record (`PrintHistory.printsFrom`): such a
   * slot is not written (see the rules above). Without it only the slot the printer feeds from right now counts.
   */
  printsFrom?: (amsId: number, trayId: number) => boolean;
};

/** The filament ID the bridge wrote for a spool (`slotSettingOfSpool`); `null` for one it cannot write or not know. */
function filamentIdOf(spool: Spool | null): string | null {
  if (!spool) return null;
  try {
    return slotSettingOfSpool(spool).tray_info_idx;
  } catch {
    return null;
  }
}

/** A watcher's move of the holder's spool within this long after the holder was written skips the holder's reset. */
export const HOLDER_WRITE_SETTLE_MS = 10_000;

const isExternal = (amsId: number, trayId: number) =>
  amsId === EXTERNAL_AMS_ID && trayId === EXTERNAL_TRAY_ID;

/** A value of a spool or a slot as it is compared: trimmed, in upper case; `null` when there is none. */
const settingText = (value: string | null | undefined): string | null => {
  const text = value?.trim().toUpperCase() ?? '';
  return text === '' ? null : text;
};
const key = (amsId: number, trayId: number) => `${amsId}/${trayId}`;

/** A slot as the pre-flight names it. */
const targetOf = (amsId: number, trayId: number): FilamentTarget =>
  isExternal(amsId, trayId) ? { kind: 'external' } : { kind: 'ams', unit: amsId, slot: trayId };

export function createSlotService(options: SlotServiceOptions): SlotService {
  const { db, source, control, spools, log } = options;
  const now = options.now ?? (() => new Date());
  const store = createSlotAssignmentStore(db);
  const listeners = new Set<SlotListener>();
  let unsubscribe: (() => void) | null = null;
  let unsubscribeSpools: (() => void) | null = null;
  /** The last watcher run failed: the next failure is not logged again. */
  let failing = false;
  /**
   * Slots seen empty that have not shown a read state since: their values may be the spool's before. Each with the
   * tag it showed before (`null`: not seen), which a tag other than it clears. Held in memory and kept in the
   * database (migration 0021), read back at the start; none in the replay, whose slots are no printer's now. A mark
   * the database cannot take stays in memory (logged once).
   */
  const unverified = (() => {
    const marks = createSlotUnverifiedStore(db);
    const held = new Map<string, SlotTag | null>(
      options.readOnly ? [] : marks.all().map((row) => [key(row.ams_id, row.tray_id), row.tag]),
    );
    let keepFailing = false;
    const keep = (write: () => void) => {
      if (options.readOnly) return;
      try {
        write();
        keepFailing = false;
      } catch (err) {
        if (!keepFailing) log.error('The unverified mark of a slot could not be kept', { err });
        keepFailing = true;
      }
    };
    return {
      has: (slotKey: string) => held.has(slotKey),
      /** Whether a marked slot shows a tag other than the one it showed before it was seen empty. */
      retagged: (slot: SlotDetail) =>
        held.has(key(slot.ams_id, slot.tray_id)) &&
        retagged(slot, held.get(key(slot.ams_id, slot.tray_id)) ?? null),
      add(amsId: number, trayId: number, tagBefore: SlotTag | null): void {
        if (held.has(key(amsId, trayId))) return;
        held.set(key(amsId, trayId), tagBefore);
        keep(() => marks.add(amsId, trayId, isoNow(now()), tagBefore));
      },
      delete(amsId: number, trayId: number): void {
        if (!held.delete(key(amsId, trayId))) return;
        keep(() => marks.remove(amsId, trayId));
      },
    };
  })();

  /**
   * The tag each slot showed in the latest fresh report that said something about one (`shownTag`): what the mark of
   * a slot seen empty keeps as the tag before. Not kept through a restart: a slot seen empty before the bridge saw its
   * tag gets a mark without one, which only a read clears.
   */
  const seenTags = new Map<string, SlotTag>();
  /** How often each AMS slot became empty since the start, for an assignment under way (`assign`). */
  const timesEmptied = new Map<string, number>();
  const emptyNow = new Set<string>();
  /** What the watcher last saw the external holder report (material and filament ID); `null` before a report. */
  let holderSeen: string | null = null;
  /** When the bridge last wrote the external holder for an assignment (ms); a watcher's move right after skips the reset. */
  let holderWrittenAtMs: number | null = null;

  function requireWritable(): void {
    if (options.readOnly) throw unavailable((m) => m.slots.readOnly);
  }

  function viewOf(
    amsId: number,
    trayId: number,
    slot: SlotDetail | undefined,
    row: AssignmentRow | null,
  ): Slot {
    const uuid = slot?.bambu === true ? slot.tray_uuid : null;
    // A Bambu spool's fill level as the AMS estimates it; -1 while it estimates, meaningless for any other spool.
    const remain =
      slot?.bambu === true && slot.remain !== null && slot.remain >= 0 ? Math.min(100, slot.remain) : null;
    const notRead = unverified.has(key(amsId, trayId));
    return {
      ams_id: amsId,
      tray_id: trayId,
      external: isExternal(amsId, trayId),
      present: slot?.present ?? null,
      state: slot?.state ?? null,
      in_use: slot?.in_use ?? false,
      reported: slot
        ? {
            tray_type: slot.tray_type,
            tray_info_idx: slot.tray_info_idx,
            color_hex: slot.tray_color === null ? null : `#${slot.tray_color}`,
            nozzle_temp_min: slot.nozzle_temp_min,
            nozzle_temp_max: slot.nozzle_temp_max,
            cali_idx: slot.cali_idx,
            bambu: slot.bambu,
            tray_uuid: slot.tray_uuid,
            remain_percent: remain,
          }
        : null,
      assignment: row
        ? {
            spool_id: row.spool_id,
            source: row.source,
            assigned_at: row.assigned_at,
            cali_idx: row.cali_idx,
          }
        : null,
      spool: row ? spools.find(row.spool_id) : null,
      unverified: notRead,
      unknown_bambu_spool:
        uuid !== null &&
        !notRead &&
        slot?.present !== false &&
        row === null &&
        spools.findByTrayUuid(uuid) === null,
    };
  }

  /**
   * The assigned spools whose copy may speak for their slot now (`slicerPresets`, `spoolRemaining`): none in the
   * replay or while the slot values are not fresh (an old value could belong to a spool that left meanwhile).
   */
  function spoolsInSlots(): { row: AssignmentRow; spool: Spool }[] {
    if (options.readOnly) return [];
    const observation = source.current();
    if (!observation || !freshnessOf(observation).fresh) return [];
    const found: { row: AssignmentRow; spool: Spool }[] = [];
    for (const row of store.all()) {
      const slot = findSlot(observation.slots, { amsId: row.ams_id, trayId: row.tray_id });
      // An AMS slot must be reported occupied. The external holder has no sensor (present only while it feeds,
      // else unknown) and its assignment is never released by a report: only a holder known empty has no spool.
      const empty = isExternal(row.ams_id, row.tray_id) ? slot?.present === false : slot?.present !== true;
      if (empty || !slot) continue;
      const spool = spools.find(row.spool_id);
      if (!spool) continue;
      // The slot must report the spool's material, as the pre-flight compares them: a stale assignment (above all
      // the holder's, which no report ends) must not hand on a preset or a weight of another material.
      const material = normalizeMaterial(spool.material);
      if (material === null || material !== normalizeMaterial(slot.tray_type)) continue;
      found.push({ row, spool });
    }
    return found;
  }

  /** Whether the slot values of an observation are the printer's now, as the API says it. */
  function freshnessOf(observation: SlotObservation | null): SlotFreshness {
    if (!observation) return { fresh: false, stale_since: null, stale_reason: 'no_report' };
    if (observation.fresh) return { fresh: true, stale_since: null, stale_reason: null };
    return {
      fresh: false,
      stale_since: observation.staleSince ?? null,
      stale_reason: observation.staleReason ?? 'printer_unreachable',
    };
  }

  function list(): SlotList {
    const observation = source.current();
    const observed = observation?.slots ?? [];
    const rows = new Map(store.all().map((row) => [key(row.ams_id, row.tray_id), row]));
    const addresses = new Map<string, { amsId: number; trayId: number }>();
    for (const slot of observed)
      addresses.set(key(slot.ams_id, slot.tray_id), { amsId: slot.ams_id, trayId: slot.tray_id });
    for (const row of rows.values())
      addresses.set(key(row.ams_id, row.tray_id), { amsId: row.ams_id, trayId: row.tray_id });
    addresses.set(key(EXTERNAL_AMS_ID, EXTERNAL_TRAY_ID), {
      amsId: EXTERNAL_AMS_ID,
      trayId: EXTERNAL_TRAY_ID,
    });
    const ordered = [...addresses.values()].sort((a, b) => a.amsId - b.amsId || a.trayId - b.trayId);
    const copy = spools.status();
    return {
      slots: ordered.map(({ amsId, trayId }) =>
        viewOf(amsId, trayId, findSlot(observed, { amsId, trayId }), rows.get(key(amsId, trayId)) ?? null),
      ),
      ...freshnessOf(observation),
      spools_stale: copy.stale,
      spools_synced_at: copy.syncedAt,
    };
  }

  function emit(event: SlotEvent | null): void {
    if (listeners.size === 0) return;
    const after = list();
    for (const listener of [...listeners]) {
      try {
        listener(event, after);
      } catch (err) {
        log.error('A listener of the slot assignment failed', { err });
      }
    }
  }

  function noteReleased(row: AssignmentRow, reason: SlotReleaseReason): void {
    log.info('Released the spool of a slot', {
      ams_id: row.ams_id,
      tray_id: row.tray_id,
      spool_id: row.spool_id,
      reason,
    });
    emit({
      kind: 'released',
      ams_id: row.ams_id,
      tray_id: row.tray_id,
      spool_id: row.spool_id,
      source: null,
      reason,
    });
  }

  function put(row: AssignmentRow, { byWatcher = false }: { byWatcher?: boolean } = {}): void {
    const { moved, replaced } = store.put(row);
    if (moved) noteReleased(moved, 'moved');
    if (replaced) noteReleased(replaced, 'replaced');
    log.info('Assigned a spool to a slot', {
      ams_id: row.ams_id,
      tray_id: row.tray_id,
      spool_id: row.spool_id,
      source: row.source,
    });
    emit({
      kind: 'assigned',
      ams_id: row.ams_id,
      tray_id: row.tray_id,
      spool_id: row.spool_id,
      source: row.source,
      reason: null,
    });
    refreshSpools();
    // The holder's spool went into an AMS slot: the holder, which has no sensor, would keep its values.
    if (moved && isExternal(moved.ams_id, moved.tray_id) && !isExternal(row.ams_id, row.tray_id)) {
      resetHolderAfterMove(moved.spool_id, byWatcher);
    }
  }

  /**
   * Resets the external holder in the background after its spool was assigned to an AMS slot (`moved`), by the rules
   * of its release (`clearExternalHolder`). The assignment is done and never fails because of it: a refusal (a print,
   * an unknown state, the holder loaded, a command waiting), a printer out of sight and `not_confirmed` are logged.
   */
  function resetHolderAfterMove(spoolId: number, byWatcher: boolean): void {
    if (options.readOnly) return;
    // The watcher taking an original Bambu spool back to the AMS slot that shows it, right after it was assigned to
    // the holder (and the holder written): the holder is written again by the next assignment anyway – one write and
    // one reset saved.
    if (
      byWatcher &&
      holderWrittenAtMs !== null &&
      now().getTime() - holderWrittenAtMs < HOLDER_WRITE_SETTLE_MS
    ) {
      log.info(
        'Kept the external holder as it is: its spool went back to the AMS right after it was written',
        {
          spool_id: spoolId,
        },
      );
      return;
    }
    // Never synchronously: a throw must not fail the assignment just stored.
    void Promise.resolve()
      .then(() => control.clearExternalHolder())
      .then(
        (cleared) => {
          if (cleared.status === 'cleared') {
            log.info('Reset the external holder after its spool moved to an AMS slot', { spool_id: spoolId });
          }
        },
        (error: unknown) => {
          log.info('Kept the external holder as it is after its spool moved to an AMS slot', {
            spool_id: spoolId,
            reason: error instanceof AppError ? error.code : 'unknown',
          });
        },
      );
  }

  /**
   * Reads the spools fresh from the app after an assignment, in the background: the spool may have been weighed or
   * changed in the app since (to-do `spool-copy-stale-weight`). An assignment through `assign` has just read them,
   * so this is the same read; one by the watcher asks anew. The copy's change sends the list again; a failure keeps
   * the copy and is logged by the spool service.
   */
  function refreshSpools(): void {
    if (options.readOnly || !spools.state().configured) return;
    void spools.fresh();
  }

  /**
   * Whether a running print feeds from a slot, as an observation shows it, so that the slot is not written and takes
   * a spool by its material and filament ID (see the rules above). A slot whose original Bambu spool the AMS has
   * read goes by its spool ID, as ever – that writes nothing either.
   */
  function printFeeds(observation: SlotObservation | null, slot: SlotDetail): boolean {
    if (slot.bambu === true && !unverified.has(key(slot.ams_id, slot.tray_id))) return false;
    if (observation?.printActive === true && slot.in_use) return true;
    return options.printsFrom?.(slot.ams_id, slot.tray_id) === true;
  }

  /**
   * Throws unless a spool has the material and the filament ID a slot a running print feeds from is set to. An AMS
   * slot reported empty takes none: the spool is pushed in first.
   */
  function requirePrintFit(slot: SlotDetail, spool: Spool): void {
    if (!isExternal(slot.ams_id, slot.tray_id) && slot.present === false) {
      throw conflict((m) => m.slots.slotEmpty);
    }
    const material = settingText(spool.material);
    if (material === null) throw conflict((m) => m.slots.spoolWithoutMaterial(spool.name));
    const filamentId = settingText(spool.filament_id);
    if (filamentId === null) throw conflict((m) => m.slots.spoolWithoutFilamentId(spool.name));
    const slotMaterial = settingText(slot.tray_type);
    const slotFilamentId = settingText(slot.tray_info_idx);
    if (slotMaterial === null || slotFilamentId === null) throw conflict((m) => m.slots.printFeedsUnknown);
    if (slotMaterial !== material || slotFilamentId !== filamentId) {
      throw conflict((m) =>
        m.slots.printFeedsMismatch(`${slotMaterial}, ${slotFilamentId}`, `${material}, ${filamentId}`),
      );
    }
  }

  /**
   * Assigns a spool to a slot a running print feeds from, without writing to the printer: only a spool with the
   * material and the filament ID the slot is set to (see the rules above).
   */
  function assignDuringPrint(slot: SlotDetail, spool: Spool, writtenAs: 'manual' | 'scan'): SlotAssignResult {
    const { ams_id: amsId, tray_id: trayId } = slot;
    requirePrintFit(slot, spool);
    // An original Bambu spool in a slot that shows one (the spool before, not read again yet) is kept as such, with
    // its own spool ID: the AMS shows it once it reads the slot. In any other slot the row is a written one's, which
    // the watcher ends and assigns anew by the spool ID once the AMS reads the tag.
    const bambu = spool.bambu_tray_uuid !== null && slot.bambu === true && !isExternal(amsId, trayId);
    put({
      ams_id: amsId,
      tray_id: trayId,
      spool_id: spool.id,
      source: bambu ? 'bambu' : writtenAs,
      tray_uuid: bambu ? spool.bambu_tray_uuid : null,
      assigned_at: isoNow(now()),
      cali_idx: null,
      cali_nozzle: null,
    });
    log.info('Assigned a spool to a slot a print feeds from; nothing was written to the printer', {
      ams_id: amsId,
      tray_id: trayId,
      spool_id: spool.id,
    });
    return { slot: currentView(amsId, trayId), k_profile: null };
  }

  function currentView(amsId: number, trayId: number): Slot {
    const observed = source.current()?.slots ?? [];
    return viewOf(amsId, trayId, findSlot(observed, { amsId, trayId }), store.get(amsId, trayId));
  }

  /**
   * The reset of the external holder for its release (`clearExternalHolder`). A refusal (409) is thrown on, and so is
   * the 503 of the seconds after a reconnect (`awaiting_slots`): the assignment stays and the person tries again. A
   * printer that is unreachable or silent (any other 503 before sending) is `not_sent`, and the assignment is forgotten.
   */
  async function resetExternalHolder(): Promise<ExternalReset> {
    try {
      // `not_confirmed` is logged by the control service, with what the holder still shows.
      return await control.clearExternalHolder();
    } catch (error) {
      if (error instanceof AppError && error.status === 503 && !isSlotsAwaitedError(error)) {
        log.warn('Released the external holder without resetting it at the printer', { reason: error.code });
        return { status: 'not_sent', at: null };
      }
      throw error;
    }
  }

  /**
   * What the printer reports of the external holder is in the list (the panel and the app offer "Clear holder" by
   * it), but a change of reported values sends no list by itself: the watcher sends it (event `null`, as for a change
   * of the copy) when the holder's material or filament ID changed – a reset, a write, a setting at the printer.
   */
  function noteHolder(observation: SlotObservation): void {
    const holder = findSlot(observation.slots, { amsId: EXTERNAL_AMS_ID, trayId: EXTERNAL_TRAY_ID });
    if (!holder) return;
    const seen = `${holder.tray_type ?? ''}|${holder.tray_info_idx ?? ''}`;
    const before = holderSeen;
    holderSeen = seen;
    if (before !== null && before !== seen) emit(null);
  }

  /** The watcher: one fresh report. */
  function observe(observation: SlotObservation): void {
    if (!observation.fresh) return;
    try {
      for (const slot of observation.slots) {
        const slotKey = key(slot.ams_id, slot.tray_id);
        const verification = verificationOf(slot);
        if (verification === 'emptied') {
          if (!emptyNow.has(slotKey)) timesEmptied.set(slotKey, (timesEmptied.get(slotKey) ?? 0) + 1);
          emptyNow.add(slotKey);
        } else emptyNow.delete(slotKey);
        if (verification === 'emptied')
          unverified.add(slot.ams_id, slot.tray_id, seenTags.get(slotKey) ?? null);
        if (verification === 'read' || (verification === null && unverified.retagged(slot)))
          unverified.delete(slot.ams_id, slot.tray_id);
        const tag = shownTag(slot);
        if (tag) seenTags.set(slotKey, tag);
      }
      for (const row of store.all()) {
        const reason = releaseReason(
          row,
          findSlot(observation.slots, { amsId: row.ams_id, trayId: row.tray_id }),
        );
        // The tag fields of a slot the AMS has not read since it was empty are the spool's before: they end no
        // assignment made since (one without a write, during a print). Only the empty slot does.
        if (reason && reason !== 'removed' && unverified.has(key(row.ams_id, row.tray_id))) continue;
        if (reason && store.remove(row.ams_id, row.tray_id)) noteReleased(row, reason);
      }
      for (const slot of observation.slots) {
        const uuid = bambuSpoolIdOf(slot);
        if (uuid === null || unverified.has(key(slot.ams_id, slot.tray_id))) continue;
        if (store.get(slot.ams_id, slot.tray_id)) continue;
        const spool = spools.findByTrayUuid(uuid);
        if (!spool) continue;
        // Still shown in the slot it sits in (a report between pulling and pushing): it stays there for now.
        const holder = store.all().find((row) => row.spool_id === spool.id);
        const holderSlot =
          holder && findSlot(observation.slots, { amsId: holder.ams_id, trayId: holder.tray_id });
        if (holderSlot && bambuSpoolIdOf(holderSlot) === uuid) continue;
        put(
          {
            ams_id: slot.ams_id,
            tray_id: slot.tray_id,
            spool_id: spool.id,
            source: 'bambu',
            tray_uuid: uuid,
            assigned_at: isoNow(now()),
            cali_idx: null,
            cali_nozzle: null,
          },
          { byWatcher: true },
        );
      }
      noteHolder(observation);
      failing = false;
    } catch (err) {
      if (!failing) log.error('The slot assignment could not take a printer report', { err });
      failing = true;
    }
  }

  return {
    list,

    freshen: refreshSpools,

    async assign({ ams_id: amsId, tray_id: trayId }, spoolId, { source: writtenAs = 'manual' } = {}) {
      requireWritable();
      validateSlotAddress({ amsId, trayId });
      // The spool named is the one in the slot now: one that comes into it while the app is asked or the slot is written
      // (several seconds) is not it, and an assignment made then would count as certain.
      const emptiedBefore = timesEmptied.get(key(amsId, trayId));
      const requireSameSpool = () => {
        if (timesEmptied.get(key(amsId, trayId)) !== emptiedBefore)
          throw conflict((m) => m.slots.slotEmptied);
      };
      // The slot is written from the app's current data of the spool, the copy only while the app cannot be reached.
      if (spools.state().configured) await spools.fresh();
      const observation = source.current();
      if (!observation?.fresh) {
        // Connected and reporting, but the slots have not been said since the connect: its own text.
        if (observation?.staleReason === 'awaiting_slots') throw slotsAwaitedError();
        throw unavailable((m) => m.slots.printerUnknown);
      }
      const slot = findSlot(observation.slots, { amsId, trayId });
      if (!slot) throw notFound((m) => m.slots.unknownSlot(amsId, trayId));
      if (!spools.state().configured) throw unavailable((m) => m.spools.off);
      const spool = spools.find(spoolId);
      if (!spool) throw notFound((m) => m.spools.notFound(spoolId));

      requireSameSpool();

      // A slot the running print feeds from is never written: the spool is taken as it is, if it fits the slot.
      if (printFeeds(observation, slot)) return assignDuringPrint(slot, spool, writtenAs);

      if (slot.bambu === true) {
        // A slot filled again without a read may still show the spool before it (`unverified`): its spool ID proves
        // nothing until the tag is read again.
        if (unverified.has(key(amsId, trayId))) throw conflict((m) => m.slots.bambuUnverified);
        // An original Bambu spool: never written, only recognised by its spool ID.
        if (slot.tray_uuid === null || spool.bambu_tray_uuid !== slot.tray_uuid) {
          throw conflict((m) => m.slots.bambuMismatch);
        }
        put({
          ams_id: amsId,
          tray_id: trayId,
          spool_id: spool.id,
          source: 'bambu',
          tray_uuid: slot.tray_uuid,
          assigned_at: isoNow(now()),
          cali_idx: null,
          cali_nozzle: null,
        });
        return { slot: currentView(amsId, trayId), k_profile: null };
      }

      // An original Bambu spool in an AMS slot is the AMS's to recognise: assigned by hand there, the watcher would
      // take it back to the slot that shows its spool ID. Only the external holder, which has no reader, takes it.
      if (spool.bambu_tray_uuid !== null && !isExternal(amsId, trayId)) {
        throw conflict((m) => m.slots.bambuSpoolElsewhere);
      }

      const setting = slotSettingOfSpool(spool);
      const written = await control.writeSlot({ amsId, trayId, setting });
      requireSameSpool();
      if (isExternal(amsId, trayId)) holderWrittenAtMs = now().getTime();
      // The choice and the nozzle it was made for are kept together: no choice (a failure), no nozzle.
      const chosen = written.k_profile.status !== 'failed' && written.k_profile.cali_idx !== null;
      put({
        ams_id: amsId,
        tray_id: trayId,
        spool_id: spool.id,
        source: writtenAs,
        tray_uuid: null,
        assigned_at: isoNow(now()),
        cali_idx: written.k_profile.status === 'failed' ? null : written.k_profile.cali_idx,
        cali_nozzle: chosen ? written.nozzle_diameter : null,
      });
      return { slot: currentView(amsId, trayId), k_profile: written.k_profile };
    },

    async release({ ams_id: amsId, tray_id: trayId }) {
      requireWritable();
      validateSlotAddress({ amsId, trayId });
      // The external holder first: a refusal (it feeds, a print may load it) keeps the assignment.
      const printerReset = isExternal(amsId, trayId) ? await resetExternalHolder() : null;
      const row = store.remove(amsId, trayId);
      if (row) noteReleased(row, 'released');
      const known =
        row !== null ||
        isExternal(amsId, trayId) ||
        findSlot(source.current()?.slots ?? [], { amsId, trayId }) !== undefined;
      if (!known) throw notFound((m) => m.slots.unknownSlot(amsId, trayId));
      return { ...currentView(amsId, trayId), printer_reset: printerReset };
    },

    async checkFeed({ ams_id: amsId, tray_id: trayId }) {
      validateAmsSlotAddress({ amsId, trayId });
      const checked = await control.checkSlotFeed({ amsId, trayId });
      return { ...checked, slot: currentView(amsId, trayId) };
    },

    async reread({ ams_id: amsId, tray_id: trayId }) {
      validateAmsSlotAddress({ amsId, trayId });
      const read = await control.rereadSlot({ amsId, trayId });
      if (!options.readOnly) {
        unverified.delete(amsId, trayId);
        const latest = source.current();
        if (latest) observe(latest);
      }
      return { started_at: read.started_at, finished_at: read.finished_at, slot: currentView(amsId, trayId) };
    },

    assignedProfiles() {
      if (options.readOnly) return [];
      return store
        .all()
        .filter((row) => row.source !== 'bambu')
        .map((row) => ({
          amsId: row.ams_id,
          trayId: row.tray_id,
          caliIdx: row.cali_idx,
          caliNozzle: row.cali_nozzle,
          filamentId: filamentIdOf(spools.find(row.spool_id)),
        }));
    },

    keepKProfile({ amsId, trayId }, caliIdx, nozzleDiameter) {
      if (options.readOnly) return;
      if (store.setCaliIdx(amsId, trayId, caliIdx, nozzleDiameter)) {
        log.info('Kept the K profile chosen again for a slot', {
          ams_id: amsId,
          tray_id: trayId,
          cali_idx: caliIdx,
          nozzle_diameter: nozzleDiameter,
        });
      }
    },

    slicerPresets() {
      const names = new Map<string, string>();
      for (const { row, spool } of spoolsInSlots()) {
        if (spool.slicer_preset) names.set(key(row.ams_id, row.tray_id), spool.slicer_preset);
      }
      return (amsId, trayId) => names.get(key(amsId, trayId)) ?? null;
    },

    spoolRemaining() {
      return spoolsInSlots()
        .filter(({ spool }) => spool.quantity_g > 0)
        .map(({ row, spool }) => ({
          target: targetOf(row.ams_id, row.tray_id),
          remaining_grams: spool.quantity_g,
          // The pre-flight warns when the slot reports another colour (a spool assigned without a write).
          color_hex: spool.color_hex,
        }));
    },

    spoolPlaces() {
      const observation = source.current();
      if (options.readOnly || !observation) return [];
      const places = new Map<string, SpoolPlace>();
      const add = (amsId: number, trayId: number, spoolId: number, spool: Spool | null, read: boolean) =>
        places.set(`${spoolId}@${key(amsId, trayId)}`, {
          spool_id: spoolId,
          name: spool?.name ?? `#${spoolId}`,
          code: spool?.code ?? null,
          target: targetOf(amsId, trayId),
          read,
        });
      // An assignment ends once its slot is seen empty, and the watcher makes none in a slot that was not read since: one
      // in such a slot is what a person said is there, and counts like a read.
      const assigned = new Set<string>();
      for (const row of store.all()) {
        const slotKey = key(row.ams_id, row.tray_id);
        const reason = releaseReason(
          row,
          findSlot(observation.slots, { amsId: row.ams_id, trayId: row.tray_id }),
        );
        // As the watcher does (`observe`): the tag fields of a slot that was not read end nothing.
        if (reason === 'removed' || (reason && !unverified.has(slotKey))) continue;
        assigned.add(slotKey);
        add(row.ams_id, row.tray_id, row.spool_id, spools.find(row.spool_id), true);
      }
      const notRead: { slot: SlotDetail; spool: Spool }[] = [];
      for (const slot of observation.slots) {
        const uuid = slot.state === TRAY_READY && slot.reading !== true ? bambuSpoolIdOf(slot) : null;
        const spool = uuid === null ? null : spools.findByTrayUuid(uuid);
        if (!spool) continue;
        const slotKey = key(slot.ams_id, slot.tray_id);
        if (!unverified.has(slotKey)) add(slot.ams_id, slot.tray_id, spool.id, spool, true);
        else if (!assigned.has(slotKey)) notRead.push({ slot, spool });
      }
      // A tag not read since the slot was empty may be the one of the spool before: a place in doubt, and none at all for
      // a spool that is certainly in another slot. The external holder is not certain: it has no sensor, and its
      // assignment stays when the spool is taken off it.
      const certain = new Set(
        [...places.values()].filter((place) => place.target.kind === 'ams').map((place) => place.spool_id),
      );
      for (const { slot, spool } of notRead)
        if (!certain.has(spool.id)) add(slot.ams_id, slot.tray_id, spool.id, spool, false);
      return [...places.values()];
    },

    start() {
      if (unsubscribe || options.readOnly) return;
      unsubscribe = source.subscribe(observe);
      // Only the spools of the copy changed: worth the list only while a slot shows one.
      unsubscribeSpools = spools.subscribe(() => {
        if (store.all().length > 0) emit(null);
      });
      const first = source.current();
      if (first) observe(first);
    },

    stop() {
      unsubscribe?.();
      unsubscribe = null;
      unsubscribeSpools?.();
      unsubscribeSpools = null;
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    freshness: () => {
      const copy = spools.status();
      return {
        ...freshnessOf(source.current()),
        spools_stale: copy.stale,
        spools_synced_at: copy.syncedAt,
      };
    },

    feedsPrint({ ams_id: amsId, tray_id: trayId }) {
      if (options.readOnly) return false;
      const observation = source.current();
      const slot = findSlot(observation?.slots ?? [], { amsId, trayId });
      return slot !== undefined && observation?.fresh === true && printFeeds(observation, slot);
    },

    requireFitsPrint({ ams_id: amsId, tray_id: trayId }, spoolId) {
      if (options.readOnly) return;
      const observation = source.current();
      const slot = findSlot(observation?.slots ?? [], { amsId, trayId });
      if (!slot || observation?.fresh !== true || !printFeeds(observation, slot)) return;
      const spool = spools.find(spoolId);
      if (spool) requirePrintFit(slot, spool);
    },
  };
}
