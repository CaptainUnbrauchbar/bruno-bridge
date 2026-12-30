// When an assignment ends by itself, and when the bridge assigns an original Bambu spool by itself (AP-33). Pure
// functions over one slot of a fresh report; the service applies them.
//
//   - The external holder has no sensor: its assignment ends only through the API.
//   - A slot the report does not name (an AMS unit missing from it) and a slot whose presence is unknown keep their
//     assignment: never released on `null`.
//   - An AMS slot reported empty (`present === false`) is released (`removed`).
//   - A slot assigned an original Bambu spool is released when it shows another Bambu spool ID or no Bambu spool
//     any more (`tray_changed`).
//   - A slot assigned any other spool is released when it now shows an original Bambu spool (`bambu_spool`).
//   - Both only once the AMS has read the slot (`state` 11, or 9 without a filament setting): while it reads, the
//     tag fields may be zeros for a moment, and an assignment would end and come back.
//   - An original Bambu spool in a slot without an assignment, whose spool ID a spool of the copy has, is assigned
//     to that spool (`source: 'bambu'`) – not while the slot is unverified.
//   - Unverified: a slot seen empty stays so until a report shows a read state (1, 5, 17, 21) for it – after a push,
//     or after a manual re-read (`ams_get_rfid`, the way out for an unverified slot). During a print
//     or with another slot loaded the AMS reads no tag (spike B): a slot filled again then comes back with the
//     values of the spool before, without a read state (`print-external` 00:15:04–00:15:14: 10 → 3 → 27 → 11).
//     A slot that shows a tag other than the one it showed before it was seen empty (`retagged`) was read too,
//     without a report saying so: the AMS reads every slot at the printer's boot, which may come before the bridge's
//     first report (the smart plug switches the printer off after a print, AP-44). Only once the AMS has read it
//     (state 11), and never when the bridge had not seen the tag before: a slot filled again during a print shows the
//     tag of the spool before, which the bridge then cannot tell from a new one. A slot that showed a Bambu tag and
//     now shows none, ready and with the tag fields reported as zeros (`bambu: false`), holds a third-party spool
//     the AMS has read: retagged too (a stale tag would still show, and a read in progress is no state 11).

import {
  EXTERNAL_AMS_ID,
  isTrayReady,
  TRAY_READ_STATES,
  TRAY_READY,
  type SlotDetail,
} from '../printer/model.ts';
import type { SlotReleaseReason } from '../../shared/slots.ts';
import type { AssignmentRow, SlotTag } from './store.ts';

/** Why the assignment of a slot ends after this report; `null`: it stays. */
export function releaseReason(
  assignment: Pick<AssignmentRow, 'ams_id' | 'source' | 'tray_uuid'>,
  slot: SlotDetail | undefined,
): Exclude<SlotReleaseReason, 'released' | 'moved' | 'replaced'> | null {
  if (assignment.ams_id === EXTERNAL_AMS_ID || !slot) return null;
  if (slot.present === false) return 'removed';
  if (!isTrayReady(slot)) return null;
  if (assignment.source === 'bambu') {
    if (slot.bambu === false) return 'tray_changed';
    if (slot.tray_uuid !== null && slot.tray_uuid !== assignment.tray_uuid) return 'tray_changed';
    return null;
  }
  return slot.bambu === true ? 'bambu_spool' : null;
}

/** Tray states in which the AMS reads a spool (spike B: 1 and 17 inserted, 5 and 21 reading); also `ams_get_rfid`. */
export { TRAY_READ_STATES };

/**
 * What a report says about whether the AMS read a slot's spool: `emptied` (seen empty: unverified from now on),
 * `read` (a read state or the slot's bit in `tray_reading_bits`: verified), `null` (nothing new). Never anything for the external holder, which has no
 * sensor and no reader.
 */
export function verificationOf(slot: SlotDetail): 'emptied' | 'read' | null {
  if (slot.ams_id === EXTERNAL_AMS_ID) return null;
  if (slot.present === false) return 'emptied';
  if (slot.reading === true) return 'read';
  return slot.state !== null && TRAY_READ_STATES.has(slot.state) ? 'read' : null;
}

/** The Bambu spool ID of a slot the bridge may assign by itself; `null` for any other slot. */
export function bambuSpoolIdOf(slot: SlotDetail): string | null {
  if (slot.ams_id === EXTERNAL_AMS_ID || slot.present === false || slot.bambu !== true) return null;
  return slot.tray_uuid;
}

/**
 * The tag a slot shows once the AMS has read it (state 11, not reading), to be compared after the slot was seen empty;
 * `null` while it says nothing about one (empty, reading, not reported). Both fields `null`: a spool without a tag.
 * A slot at 9 says nothing here either: what it shows after an insertion during a print, without a read, was never
 * recorded, so it stays unverified until a report shows the read.
 */
export function shownTag(slot: SlotDetail): SlotTag | null {
  if (slot.ams_id === EXTERNAL_AMS_ID || slot.present === false || slot.reading === true) return null;
  if (slot.state !== TRAY_READY || slot.bambu === null) return null;
  return { tray_uuid: slot.tray_uuid, tag_uid: slot.tag_uid };
}

/**
 * Whether an unverified slot shows a tag other than `before`, the one it showed before it was seen empty: then the
 * AMS has read it. Never when `before` is not known (`null`). A tag field that is `null` now counts only when
 * both are, the slot reports them as zeros (`bambu: false`: a spool without a tag) and `before` had one; never
 * on fields not reported, nor before the slot is ready (`shownTag`).
 */
export function retagged(slot: SlotDetail, before: SlotTag | null): boolean {
  if (before === null) return false;
  const shown = shownTag(slot);
  if (!shown) return false;
  const changed =
    (shown.tray_uuid !== null && shown.tray_uuid !== before.tray_uuid) ||
    (shown.tag_uid !== null && shown.tag_uid !== before.tag_uid);
  const vanished =
    slot.bambu === false &&
    shown.tray_uuid === null &&
    shown.tag_uid === null &&
    (before.tray_uuid !== null || before.tag_uid !== null);
  return changed || vanished;
}
