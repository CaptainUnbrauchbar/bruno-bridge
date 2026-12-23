// The spools a person chose for a job's filaments (to-do `slicing-spool-slot-at-release`): each is looked up where it is
// now, never where it was, and never guessed.

import { describe, expect, it } from 'vitest';
import {
  formatPreflightBlocker,
  formatPreflightNote,
  formatPreflightWarning,
  preflightInputFingerprint,
} from '../../src/services/preflight/check.ts';
import { compareSeen, preflightFingerprint } from '../../src/services/preflight/fingerprint.ts';
import {
  mapFilaments,
  type ChosenSpool,
  type FilamentMappingInput,
  type SpoolPlace,
} from '../../src/services/preflight/mapping.ts';
import { API_MESSAGES } from '../../src/shared/i18n/api/index.ts';
import type { FilamentTarget } from '../../src/shared/preflight.ts';
import type { AmsTray, ExternalSpool } from '../../src/shared/printer.ts';
import type { ParsedFilament } from '../../src/shared/threemf.ts';
import { readyP2sSource } from '../upload-fixtures.ts';

const BLACK = '#000000';
const WHITE = '#FFFFFF';
const at = (slot: number): FilamentTarget => ({ kind: 'ams', unit: 0, slot });
const HOLDER: FilamentTarget = { kind: 'external' };

const tray = (slot: number, color: string | null = BLACK, change: Partial<AmsTray> = {}): AmsTray => ({
  slot,
  present: color !== null,
  material: color === null ? null : 'PLA',
  name: null,
  color_hex: color,
  remain_percent: null,
  bambu_spool: false,
  in_use: false,
  filament_id: color === null ? null : 'GFL99',
  ...change,
});
const filament = (id: number, color = BLACK): ParsedFilament => ({
  id,
  type: 'PLA',
  color_hex: color,
  tray_info_idx: 'GFL99',
  used_grams: 10,
  used_meters: 3,
});
const holder = (change: Partial<ExternalSpool> = {}): ExternalSpool => ({
  present: null,
  material: 'PLA',
  name: null,
  color_hex: BLACK,
  remain_percent: null,
  bambu_spool: false,
  in_use: false,
  filament_id: 'GFL99',
  ...change,
});
/** Spool `F00<id>`, chosen for a filament while it was in `from`. */
const chosen = (filamentId: number, id: number, from: FilamentTarget | null = at(0)): ChosenSpool => ({
  filament_id: filamentId,
  spool_id: id,
  name: 'PLA Schwarz',
  code: `F00${id}`,
  tray_info_idx: 'GFL99',
  target: from,
});
const place = (id: number, target: FilamentTarget, read = true): SpoolPlace => ({
  spool_id: id,
  name: 'PLA Schwarz',
  code: `F00${id}`,
  target,
  read,
});

const map = (input: Partial<FilamentMappingInput> & { trays?: AmsTray[] }) => {
  const { trays = [tray(0), tray(1), tray(2), tray(3)], ...rest } = input;
  return mapFilaments({
    filaments: [filament(1)],
    ams: [{ id: 0, humidity_percent: null, temperature: null, firmware: null, trays }],
    external_spool: null,
    ...rest,
  });
};
const targets = (result: ReturnType<typeof map>) => result.entries.map((entry) => entry.target);

describe('a chosen spool', () => {
  it('is printed from the slot it is in, though others look the same', () => {
    const result = map({
      chosen_spools: [chosen(1, 4, at(2))],
      spool_places: [place(4, at(2)), place(7, at(1))],
    });
    expect(result).toMatchObject({ blockers: [], warnings: [], notes: [] });
    expect(result.entries[0]).toMatchObject({ target: at(2), match_kind: 'spool', status: 'mapped' });
    expect(result.print_mapping?.ams_mapping).toEqual([2]);
  });

  it('is followed into another slot, and the pre-flight says so without a warning', () => {
    const result = map({ chosen_spools: [chosen(1, 4, at(0))], spool_places: [place(4, at(2))] });
    expect(targets(result)).toEqual([at(2)]);
    expect(result.warnings).toEqual([]);
    expect(result.notes).toEqual([
      {
        code: 'spool_moved',
        scope: 'job',
        filament_id: 1,
        spool: 'PLA Schwarz (F004)',
        from: at(0),
        target: at(2),
      },
    ]);
    expect(formatPreflightNote(result.notes[0]!, API_MESSAGES.de)).toBe(
      'PLA Schwarz (F004) liegt jetzt in Fach A3 statt A1. Der Druck nimmt sie von dort.',
    );
    expect(formatPreflightNote(result.notes[0]!, API_MESSAGES.en)).toBe(
      'PLA Schwarz (F004) is in slot A3 now instead of A1. The print takes it from there.',
    );
    // In no slot when it was chosen: there is nothing it moved from.
    expect(map({ chosen_spools: [chosen(1, 4, null)], spool_places: [place(4, at(2))] }).notes).toEqual([]);
  });

  it('keeps its filament when two spools change places, also of one filament and colour', () => {
    const filaments = [filament(1), filament(2)];
    const chosen_spools = [chosen(1, 4, at(0)), chosen(2, 7, at(1))];
    const before = map({ filaments, chosen_spools, spool_places: [place(4, at(0)), place(7, at(1))] });
    const after = map({ filaments, chosen_spools, spool_places: [place(4, at(1)), place(7, at(0))] });
    expect(before.print_mapping?.ams_mapping).toEqual([0, 1]);
    expect(after.print_mapping?.ams_mapping).toEqual([1, 0]);
    expect(after.blockers).toEqual([]);
    // What a person saw before the swap is no longer what a release would print.
    const shown = (result: typeof before) => ({ ...result, filaments: result.entries });
    expect(compareSeen(preflightFingerprint(shown(before)), shown(after))).toBe('mapping_changed');
  });

  it('that is in no slot blocks and names the spool, and no other is taken by itself', () => {
    const result = map({
      trays: [tray(0), tray(1, WHITE), tray(2, null), tray(3, BLACK, { filament_id: 'GFA00' })],
      chosen_spools: [chosen(1, 4)],
      spool_places: [place(7, at(0)), place(8, at(1)), place(9, at(3))],
    });
    expect(result.print_mapping).toBeNull();
    expect(result.entries[0]).toMatchObject({ target: null, status: 'unmapped' });
    expect(result.blockers).toEqual([
      {
        code: 'spool_not_loaded',
        scope: 'job',
        filament_id: 1,
        expected: 'PLA Schwarz (F004)',
        // Offered: the same filament in the same colour. Not the white one, nor another black PLA.
        substitutes: [{ spool_id: 7, name: 'PLA Schwarz', code: 'F007', target: at(0) }],
      },
    ]);
    const [blocker] = result.blockers;
    expect(formatPreflightBlocker(blocker!, API_MESSAGES.de)).toMatch(
      /^PLA Schwarz \(F004\) ist in keinem Fach\./,
    );
    expect(formatPreflightBlocker(blocker!, API_MESSAGES.en)).toMatch(
      /^PLA Schwarz \(F004\) is in no slot\./,
    );
    // Without one: no word of it.
    const alone = map({ chosen_spools: [chosen(1, 4)], spool_places: [] }).blockers[0]!;
    expect(alone.substitutes).toEqual([]);
    const load = {
      de: 'PLA Schwarz (F004) ist in keinem Fach. Leg sie ein und weise sie dem Fach zu (verknüpfte Bambu-Spulen erkennt das AMS selbst), oder ',
      en: 'PLA Schwarz (F004) is in no slot. Load it and assign it to the slot (the AMS recognises linked Bambu spools itself), or ',
    };
    expect(formatPreflightBlocker(blocker!, API_MESSAGES.de)).toBe(
      `${load.de}nimm eine gleiche, die schon geladen ist.`,
    );
    expect(formatPreflightBlocker(blocker!, API_MESSAGES.en)).toBe(
      `${load.en}take one of the same kind that is loaded.`,
    );
    expect(formatPreflightBlocker(alone, API_MESSAGES.de)).toBe(`${load.de}slice das Modell neu.`);
    expect(formatPreflightBlocker(alone, API_MESSAGES.en)).toBe(`${load.en}slice the model again.`);
  });

  it('is offered no spool another filament of the job has, and none of a slot the AMS has not read', () => {
    const result = map({
      filaments: [filament(1), filament(2), filament(3)],
      chosen_spools: [chosen(1, 4), chosen(2, 7, at(0))],
      overrides: [{ filament_id: 3, target: at(1) }],
      spool_places: [place(7, at(0)), place(8, at(1)), place(9, at(2), false), place(5, at(3))],
    });
    expect(result.blockers.map((b) => [b.code, b.substitutes?.map((s) => s.spool_id)])).toEqual([
      ['spool_not_loaded', [5]],
    ]);
  });

  it('is never guessed: in two slots, or in one the AMS has not read since it was empty', () => {
    const two = map({ chosen_spools: [chosen(1, 4)], spool_places: [place(4, at(1)), place(4, at(3))] });
    expect(two.print_mapping).toBeNull();
    expect(two.blockers).toMatchObject([
      { code: 'spool_in_two_slots', expected: 'PLA Schwarz (F004)', candidates: [at(1), at(3)] },
    ]);
    expect(formatPreflightBlocker(two.blockers[0]!, API_MESSAGES.de)).toContain('A2 und A4');

    const unread = map({ chosen_spools: [chosen(1, 4)], spool_places: [place(4, at(1), false)] });
    expect(unread.print_mapping).toBeNull();
    expect(unread.blockers).toMatchObject([{ code: 'spool_slot_unverified', target: at(1) }]);
    expect(formatPreflightBlocker(unread.blockers[0]!, API_MESSAGES.en)).toContain('slot A2');
  });

  it('in an AMS slot and on the external holder: only the slot can be read again', () => {
    const external = { kind: 'external' as const };
    const spool_places = [place(4, external), place(4, at(0), false)];
    const [blocker] = map({ chosen_spools: [chosen(1, 4)], spool_places }).blockers;
    expect(blocker).toMatchObject({ code: 'spool_in_two_slots', candidates: [external, at(0)] });
    expect(formatPreflightBlocker(blocker!, API_MESSAGES.de)).toBe(
      'PLA Schwarz (F004) wird an mehreren Stellen gemeldet: externer Halter und A1. Lies A1 im AMS neu ein.',
    );
    expect(formatPreflightBlocker(blocker!, API_MESSAGES.en)).toBe(
      'PLA Schwarz (F004) is reported in more than one place: the external holder and A1. Read A1 again in the AMS.',
    );
    // Nor is such a spool offered for another one: it could not be printed from either.
    const missing = map({
      chosen_spools: [chosen(1, 4)],
      spool_places: [place(7, at(0)), place(7, external)],
    }).blockers[0]!;
    expect(missing).toMatchObject({ code: 'spool_not_loaded', substitutes: [] });
  });

  it('waits while the AMS reads a slot: it may be the one', () => {
    const trays = [tray(0), tray(1, null, { present: true, reading: true })];
    const result = map({ trays, chosen_spools: [chosen(1, 4)], spool_places: [] });
    expect(result.blockers).toMatchObject([{ code: 'ams_reading', target: at(1) }]);
    // Found elsewhere, it does not wait.
    expect(map({ trays, chosen_spools: [chosen(1, 4)], spool_places: [place(4, at(0))] }).blockers).toEqual(
      [],
    );
  });

  it('is checked in its slot like any other: material, colour, what the slot reports', () => {
    const given = { chosen_spools: [chosen(1, 4)], spool_places: [place(4, at(0))] };
    expect(map({ ...given, trays: [tray(0, BLACK, { material: 'PETG' })] }).blockers).toMatchObject([
      { code: 'filament_material_mismatch', expected: 'PLA', actual: 'PETG' },
    ]);
    expect(map({ ...given, trays: [] }).blockers).toMatchObject([{ code: 'filament_target_empty' }]);
    expect(map({ ...given, trays: [tray(0, WHITE)] }).warnings).toMatchObject([{ code: 'color_mismatch' }]);
  });

  it('on the external holder prints alone from there, and never beside another filament', () => {
    const external = { external_spool: holder(), spool_places: [place(4, HOLDER)] };
    const alone = map({ ...external, chosen_spools: [chosen(1, 4, at(0))] });
    expect(alone.print_mapping).toMatchObject({ use_ams: false });
    expect(alone.warnings).toMatchObject([{ code: 'external_spool_unverified' }]);
    expect(formatPreflightNote(alone.notes[0]!, API_MESSAGES.de)).toContain(
      'auf dem externen Halter statt in Fach A1',
    );
    expect(
      formatPreflightNote({ ...alone.notes[0]!, from: HOLDER, target: at(1) }, API_MESSAGES.en),
    ).toContain('is in slot A2 now instead of on the external holder');
    const both = map({
      trays: [tray(1)],
      ...external,
      filaments: [filament(1), filament(2)],
      chosen_spools: [chosen(1, 4)],
    });
    expect(both.blockers).toMatchObject([{ code: 'external_spool_multi_filament', filament_id: 1 }]);
  });

  it('leaves the other filaments automatic, and its slot is not theirs', () => {
    const result = map({
      filaments: [filament(1), filament(2)],
      trays: [tray(0), tray(1)],
      chosen_spools: [chosen(1, 4)],
      spool_places: [place(4, at(0))],
    });
    expect(result.entries.map((entry) => entry.match_kind)).toEqual(['spool', 'auto_exact']);
    expect(targets(result)).toEqual([at(0), at(1)]);
  });

  it('may be the spool of two filaments, but shares its slot with no hand-set one unasked', () => {
    const filaments = [filament(1), filament(2)];
    const spool_places = [place(4, at(0))];
    const twice = map({ filaments, spool_places, chosen_spools: [chosen(1, 4), chosen(2, 4)] });
    expect(twice.print_mapping?.ams_mapping).toEqual([0, 0]);
    // The spool of filament 1 came into the slot that was set by hand for filament 2.
    const met = map({
      filaments,
      spool_places,
      chosen_spools: [chosen(1, 4, at(2))],
      overrides: [{ filament_id: 2, target: at(0) }],
    });
    expect(met.print_mapping).toBeNull();
    expect(met.blockers).toEqual([
      {
        code: 'spool_slot_taken',
        scope: 'job',
        filament_id: 1,
        expected: 'PLA Schwarz (F004)',
        actual: '2',
        target: at(0),
      },
    ]);
    expect(met.entries.map((entry) => entry.status)).toEqual(['unmapped', 'mapped']);
    // The true reason, and what a person can do: nothing sets another slot by hand today.
    const texts = (['de', 'en'] as const).map((l) =>
      formatPreflightBlocker(met.blockers[0]!, API_MESSAGES[l]),
    );
    expect(texts).toEqual([
      'PLA Schwarz (F004) liegt in Fach A1, aber das ist fest für Filament 2 gewählt. Leg sie in ein anderes Fach, oder slice das Modell neu.',
      'PLA Schwarz (F004) is in slot A1, but that is set for filament 2. Put it into another slot, or slice the model again.',
    ]);
  });

  it('counts for nothing at a filament the print does not use', () => {
    const unused = { ...filament(2), used_grams: 0, used_meters: 0 };
    const result = map({ filaments: [filament(1), unused], trays: [tray(0)], chosen_spools: [chosen(2, 9)] });
    expect(result.blockers).toEqual([]);
  });
});

describe('a slot set by hand', () => {
  const overrides = [{ filament_id: 1, target: at(1) }];

  it('stays as it was set, wherever the chosen spool is; another spool there is warned about', () => {
    const result = map({
      overrides,
      chosen_spools: [chosen(1, 4)],
      spool_places: [place(4, at(0)), place(7, at(1))],
    });
    expect(result.entries[0]).toMatchObject({ target: at(1), match_kind: 'manual' });
    expect(result.blockers).toEqual([]);
    expect(result.warnings).toEqual([
      {
        code: 'other_spool_in_slot',
        scope: 'job',
        filament_id: 1,
        target: at(1),
        expected: 'PLA Schwarz (F004)',
        actual: 'PLA Schwarz (F007)',
      },
    ]);
    for (const language of ['de', 'en'] as const) {
      const text = formatPreflightWarning(result.warnings[0]!, API_MESSAGES[language]);
      for (const part of ['A2', 'F004', 'F007']) expect(text).toContain(part);
    }
  });

  it('has no such warning with the chosen spool in it, an unknown one, or a job without a chosen spool', () => {
    const spool_places = [place(7, at(1))];
    expect(map({ overrides, chosen_spools: [chosen(1, 7)], spool_places }).warnings).toEqual([]);
    expect(map({ overrides, chosen_spools: [chosen(1, 4)], spool_places: [] }).warnings).toEqual([]);
    expect(map({ overrides, spool_places }).warnings).toEqual([]);
  });
});

describe('a job without a chosen spool', () => {
  it('is mapped as before, whatever the bridge knows of the spools', () => {
    const plain = map({ trays: [tray(0), tray(1, WHITE)] });
    const known = map({
      trays: [tray(0), tray(1, WHITE)],
      spool_places: [place(4, at(1)), place(7, at(0), false)],
    });
    expect(known).toEqual(plain);
    expect(plain.entries[0]).toMatchObject({ match_kind: 'auto_exact', target: at(0) });
  });
});

describe('the inputs of the automatic re-check', () => {
  it('change with the place of a spool, though its slot reports the same', () => {
    const snapshot = { ...readyP2sSource().current(), plate: { state: 'clear' as const, type: null } };
    const of = (places: SpoolPlace[]) => preflightInputFingerprint(snapshot, new Map(), [], places);
    expect(of([place(4, at(0)), place(7, at(1))])).toBe(of([place(7, at(1)), place(4, at(0))]));
    expect(of([place(4, at(0)), place(7, at(1))])).not.toBe(of([place(4, at(1)), place(7, at(0))]));
    expect(of([place(4, at(0))])).not.toBe(of([place(4, at(0), false)]));
  });
});
