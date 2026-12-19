// The touch panel's link sheet for a tag no spool has (to-do panel-spool-dialogs): when it opens, which spools it
// offers, the record written onto the tag and how the load window answered – the pure part in public/panel/logic.js.
import { describe, expect, it } from 'vitest';
import {
  formatUid,
  loadWindowEnd,
  loadWindowOutcome,
  materialChips,
  openSpoolRecord,
  parseLiveMessage,
  spoolWithTag,
  tagFacts,
  tagLinkCandidates,
  tagWritePlan,
  TEXTS,
  unknownTagUid,
  type PanelSpool,
} from '../public/panel/logic.js';
import { DEFAULT_NOZZLE_TEMPERATURES, defaultNozzleTemperatures } from '../src/services/slots/setting.ts';
import { NFC_REFUSALS, OpenSpoolRecordSchema } from '../src/shared/nfc.ts';

function spool(id: number, extra: Partial<PanelSpool> = {}): PanelSpool {
  return {
    id,
    name: `Spool ${id}`,
    material: 'PLA',
    color_hex: '#112233',
    maker: 'Sunlu',
    quantity_g: 500,
    nominal_weight_g: 1000,
    nfc_uid: null,
    bambu_tray_uuid: null,
    updated_at: '2026-12-19T10:00:00Z',
    ...extra,
  };
}

describe('the link sheet of the touch panel', () => {
  it('opens for the load window’s no_window event of an unknown tag only', () => {
    expect(unknownTagUid({ kind: 'no_window', reason: 'unknown_tag', uid: '04a1b2c3d4e5f6' })).toBe(
      '04A1B2C3D4E5F6',
    );
    for (const reason of ['already_on_reader', 'back_on_reader', 'busy', 'unsupported', 'unreadable']) {
      expect(unknownTagUid({ kind: 'no_window', reason, uid: '04A1B2C3D4E5F6' }), reason).toBeNull();
    }
    expect(unknownTagUid({ kind: 'opened', reason: 'unknown_tag', uid: '04A1B2C3D4E5F6' })).toBeNull();
    expect(unknownTagUid({ kind: 'no_window', reason: 'unknown_tag', uid: null })).toBeNull();
    expect(unknownTagUid(null)).toBeNull();
  });

  it('reads the nfc and spool_load messages of the live feed', () => {
    expect(
      parseLiveMessage(
        '{"type":"spool_load","event":{"kind":"no_window","reason":"unknown_tag","uid":"04A1B2C3D4E5F6"},"state":{"enabled":true}}',
      ),
    ).toEqual({
      type: 'spool_load',
      event: { kind: 'no_window', reason: 'unknown_tag', uid: '04A1B2C3D4E5F6' },
      state: { enabled: true },
    });
    expect(parseLiveMessage('{"type":"nfc","event":null,"state":{"tag":null}}')).toEqual({
      type: 'nfc',
      event: null,
      state: { tag: null },
    });
    expect(parseLiveMessage('{"type":"nfc","event":null,"state":null}')).toEqual({ type: 'invalid' });
  });

  it('offers spools without a tag, without a Bambu spool ID and with filament left, newest first', () => {
    const list = [
      spool(1, { name: 'Old', updated_at: '2026-12-01T10:00:00Z' }),
      spool(2, { name: 'Tagged', nfc_uid: '04A1B2C3D4E5F6' }),
      spool(3, { name: 'Bambu', bambu_tray_uuid: 'A1B2C3D4E5F60718293A4B5C6D7E8F90' }),
      spool(4, { name: 'Used up', quantity_g: 0 }),
      spool(5, { name: 'New', updated_at: '2026-12-19T12:00:00Z', material: ' petg ' }),
      spool(6, { name: 'Also old', updated_at: '2026-12-01T10:00:00Z', nfc_uid: '' }),
      spool(7, { name: 'No date', updated_at: undefined }),
    ];
    const candidates = tagLinkCandidates(list);
    expect(candidates.map((c) => c.spool.name)).toEqual(['New', 'Also old', 'Old', 'No date']);
    expect(candidates[0]).toMatchObject({ material: 'PETG', missing: [], current: false, heldBy: null });
    expect(materialChips(candidates, null)).toEqual([
      { material: 'PLA', count: 3 },
      { material: 'PETG', count: 1 },
    ]);
    expect(tagLinkCandidates(null)).toEqual([]);
  });

  it('finds a spool that has the tag already (linked in the app meanwhile)', () => {
    const list = [spool(1), spool(2, { nfc_uid: '04A1B2C3D4E5F6' })];
    expect(spoolWithTag(list, '04a1b2c3d4e5f6')?.id).toBe(2);
    expect(spoolWithTag(list, '04FFFFFFFFFFFF')).toBeNull();
  });

  it('writes the spool’s record in the form the bridge takes, with its nozzle range or the family default', () => {
    const record = openSpoolRecord(
      spool(1, { material: 'PLA+', color_hex: '#ffaa00', nozzle_temp_min: 205.4, nozzle_temp_max: 225 }),
    );
    expect(record).toEqual({
      type: 'PLA+',
      color_hex: 'FFAA00',
      brand: 'Sunlu',
      min_temp: 205,
      max_temp: 225,
    });
    expect(OpenSpoolRecordSchema.safeParse(record).success).toBe(true);

    for (const material of [...Object.keys(DEFAULT_NOZZLE_TEMPERATURES), 'PLA-CF', 'PA6-GF', 'HIPS', '']) {
      const r = openSpoolRecord(spool(1, { material, nozzle_temp_min: null, nozzle_temp_max: null }));
      const [min, max] = defaultNozzleTemperatures(material || 'PLA');
      expect([r.min_temp, r.max_temp], material).toEqual([min, max]);
    }

    const odd = openSpoolRecord(
      spool(1, {
        material: 'PLA/PHA – Silk Ultra Long Name',
        color_hex: null,
        maker: 'Ärger & Söhne – 3D',
        nozzle_temp_min: 240,
        nozzle_temp_max: 200,
      }),
    );
    expect(odd.type).toBe('PLA PHA SILK ULTRA L');
    expect(odd.color_hex).toBe('FFFFFF');
    expect(odd.brand).toBe('Arger & Sohne 3D');
    expect([odd.min_temp, odd.max_temp]).toEqual([190, 230]);
    expect(OpenSpoolRecordSchema.safeParse(odd).success).toBe(true);

    const bare = openSpoolRecord(spool(1, { material: null, maker: '日本', color_hex: 'zz' }));
    expect(bare).toMatchObject({ type: 'PLA', brand: 'Generic', color_hex: 'FFFFFF' });
    expect(OpenSpoolRecordSchema.safeParse(bare).success).toBe(true);
  });

  it('says what happens to the tag’s data', () => {
    expect(tagWritePlan({ kind: 'empty', writable: true })).toEqual({ write: true, replace: false });
    expect(tagWritePlan({ kind: 'openspool', writable: true })).toEqual({ write: true, replace: true });
    expect(tagWritePlan({ kind: 'ntag_other_content', writable: true })).toEqual({
      write: true,
      replace: true,
    });
    expect(tagWritePlan({ kind: 'empty', writable: false, refusal: 'not_formatted' })).toEqual({
      write: false,
      refusal: 'not_formatted',
    });
    expect(tagWritePlan(null)).toEqual({ write: true, replace: false });
    for (const lang of ['en', 'de'] as const) {
      const refusals = TEXTS[lang].tagRefusals as Record<string, string>;
      expect(Object.keys(refusals).sort()).toEqual([...NFC_REFUSALS].sort());
    }
  });

  it('shows the tag’s facts in the head line', () => {
    const t = TEXTS.de as Parameters<typeof tagFacts>[2];
    expect(formatUid('0483a7')).toBe('04:83:A7');
    expect(tagFacts({ uid: '0483A7', chip: 'ntag215', kind: 'empty' }, '0483A7', t)).toBe(
      'NTAG215 · 04:83:A7 · leer',
    );
    expect(
      tagFacts(
        {
          uid: '0483A7',
          chip: 'ntag_or_ultralight',
          kind: 'openspool',
          openspool: { type: 'PETG', brand: 'Sunlu' },
        },
        '0483A7',
        t,
      ),
    ).toBe('NTAG · 04:83:A7 · OpenSpool PETG · Sunlu');
    expect(tagFacts(null, '0483A7', t)).toBe('04:83:A7');
  });

  it('reads how the load window answered', () => {
    expect(
      loadWindowOutcome({
        opened: true,
        reason: null,
        state: { window_seconds: 60, window: { expires_in_seconds: 59 } },
      }),
    ).toEqual({ opened: true, seconds: 59, windowId: null });
    expect(loadWindowOutcome({ opened: true, state: { window_seconds: 120, window: null } })).toEqual({
      opened: true,
      seconds: 120,
      windowId: null,
    });
    expect(
      loadWindowOutcome({
        opened: true,
        state: { window_seconds: 120, window: { id: 7, expires_in_seconds: 120 } },
      }),
    ).toEqual({ opened: true, seconds: 120, windowId: 7 });
    expect(loadWindowOutcome({ opened: false, reason: 'busy', state: {} })).toEqual({
      opened: false,
      reason: 'busy',
    });
    expect(loadWindowOutcome(null)).toEqual({ opened: false, reason: null });
  });

  it('notices when the window it opened has ended, and how', () => {
    const state = (window: Record<string, unknown> | null) => ({
      enabled: true,
      window_seconds: 120,
      window,
    });
    expect(loadWindowEnd(state({ id: 7, status: 'waiting', slot: null, failure: null }), 7)).toBeNull();
    expect(loadWindowEnd(state({ id: 7, status: 'reading', slot: { ams_id: 0, tray_id: 1 } }), 7)).toBeNull();
    expect(loadWindowEnd(state({ id: 8, status: 'expired', slot: null, failure: null }), 7)).toBeNull();
    expect(loadWindowEnd(state({ id: 7, status: 'expired', slot: null, failure: null }), null)).toBeNull();
    expect(loadWindowEnd(state(null), 7)).toBeNull();
    expect(
      loadWindowEnd(state({ id: 7, status: 'assigned', slot: { ams_id: 0, tray_id: 1 }, failure: null }), 7),
    ).toEqual({ status: 'assigned', slot: { ams_id: 0, tray_id: 1 }, failure: null });
    expect(
      loadWindowEnd(
        state({
          id: 7,
          status: 'failed',
          slot: null,
          failure: { code: 'conflict', message: { en: 'E', de: 'D' } },
        }),
        7,
      ),
    ).toEqual({ status: 'failed', slot: null, failure: { en: 'E', de: 'D' } });
    for (const status of ['unknown_spool', 'expired', 'cancelled']) {
      expect(loadWindowEnd(state({ id: 7, status, slot: null, failure: null }), 7)?.status).toBe(status);
    }
  });
});
