// The touch panel's banner for the load window (the owner's variant A of 2026-12-19): which window it shows, what it
// says in each state, when its countdown stands still and which slots its "Choose slot" offers – the pure part in
// public/panel/logic.js.
import { describe, expect, it } from 'vitest';
import {
  LOAD_BANNER_CLOSE_MS,
  LOAD_COUNTDOWN_HELD_MS,
  loadBannerView,
  loadBannerWindow,
  loadCountdownHeld,
  loadSlotChoices,
  loadWindowKey,
  staleLoadState,
  TEXTS,
} from '../public/panel/logic.js';
import { SPOOL_LOAD_STATUSES } from '../src/shared/spool-load.ts';

const de = TEXTS.de as Record<string, unknown>;
const en = TEXTS.en as Record<string, unknown>;

const SPOOL = {
  id: 2,
  name: 'PETG Black',
  material: 'PETG',
  color_name: 'Schwarz',
  color_hex: '#1A1A1A',
  maker: 'Sunlu',
  quantity_g: 930,
  nominal_weight_g: 1000,
};

function win(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 7,
    mode: 'load',
    status: 'waiting',
    uid: '04A1B2C3D4E5F6',
    spool: SPOOL,
    opened_at: '2026-12-19T14:03:00Z',
    expires_in_seconds: 107,
    slot: null,
    candidates: [],
    source: null,
    k_profile: null,
    tray_uuid: null,
    teach: null,
    failure: null,
    cancel_reason: null,
    cancel_message: null,
    ...extra,
  };
}

const state = (window: Record<string, unknown> | null) => ({ enabled: true, window_seconds: 120, window });

describe('the load banner of the touch panel', () => {
  it('shows every open window, an ended one only while it showed it, and never one that was closed', () => {
    const seven = loadWindowKey(win());
    expect(seven).toBe('7@2026-12-19T14:03:00Z');
    for (const status of ['waiting', 'reading', 'writing']) {
      expect(loadBannerWindow(state(win({ status })), null, null)?.id, status).toBe(7);
    }
    // A new window replaces the banner of the one before.
    expect(loadBannerWindow(state(win({ id: 8 })), seven, null)?.id).toBe(8);
    for (const status of ['assigned', 'unknown_spool', 'expired', 'cancelled', 'failed']) {
      expect(loadBannerWindow(state(win({ status })), seven, null)?.id, status).toBe(7);
      // An ended window from before (the page loaded after it) does not show by itself.
      expect(loadBannerWindow(state(win({ status })), null, null), status).toBeNull();
    }
    expect(loadBannerWindow(state(win()), seven, seven)).toBeNull();
    expect(loadBannerWindow(state(null), seven, null)).toBeNull();
    expect(loadBannerWindow(null, null, null)).toBeNull();
    expect(loadWindowKey(null)).toBeNull();
    expect(loadWindowKey({ id: 'x' })).toBeNull();
  });

  it('takes window 1 after a restart of the bridge for a new window, not for the one closed before', () => {
    // The bridge counts its windows from its start: the window closed before the restart and the first one after it
    // have the same ID, and only the time they opened tells them apart.
    const before = win({ id: 1, status: 'cancelled', opened_at: '2026-12-19T14:03:00Z' });
    const after = win({ id: 1, status: 'waiting', opened_at: '2026-12-19T15:20:11Z' });
    expect(loadBannerWindow(state(after), null, loadWindowKey(before))?.opened_at).toBe(
      '2026-12-19T15:20:11Z',
    );
    // Its ended state shows while the banner shows it, and not the window closed before.
    const ended = { ...after, status: 'expired' };
    expect(loadBannerWindow(state(ended), loadWindowKey(after), loadWindowKey(before))?.status).toBe(
      'expired',
    );
    expect(loadBannerWindow(state(ended), loadWindowKey(before), null)).toBeNull();
  });

  it('leaves aside a state older than the end of its window it already showed', () => {
    const assigned = state(win({ status: 'assigned', slot: { ams_id: 0, tray_id: 1 } }));
    // The slot choice's answer, or a read of the state, that was under way while the live feed told the end.
    for (const status of ['waiting', 'reading', 'writing']) {
      expect(staleLoadState(assigned, state(win({ status }))), status).toBe(true);
    }
    // The end itself, and any other window, are taken: a new one, the same ID after a restart of the bridge.
    expect(staleLoadState(assigned, assigned)).toBe(false);
    expect(staleLoadState(assigned, state(win({ id: 8 })))).toBe(false);
    expect(staleLoadState(assigned, state(win({ opened_at: '2026-12-19T15:20:11Z' })))).toBe(false);
    expect(staleLoadState(assigned, state(null))).toBe(false);
    // An open window goes forward and back (a spool pulled out again waits again): never stale.
    expect(staleLoadState(state(win({ status: 'writing' })), state(win({ status: 'waiting' })))).toBe(false);
    expect(staleLoadState(null, assigned)).toBe(false);
    // The tag stored: an answer that still says it is being stored is older.
    const pending = { status: 'pending', verified: true, message: null };
    const linked = { status: 'linked', verified: true, message: null };
    expect(
      staleLoadState(
        state(win({ status: 'assigned', teach: linked })),
        state(win({ status: 'assigned', teach: pending })),
      ),
    ).toBe(true);
    expect(
      staleLoadState(
        state(win({ status: 'assigned', teach: pending })),
        state(win({ status: 'assigned', teach: linked })),
      ),
    ).toBe(false);
  });

  it('waits with the spool, the seconds left and a bar that drains, with Choose slot and Cancel', () => {
    const view = loadBannerView(win(), 120, de, 'de');
    expect(view).toMatchObject({
      status: 'waiting',
      led: { text: 'wartet', tone: 's-wait', live: true },
      uid: '04:A1:B2:C3:D4:E5:F6',
      spool: { name: 'PETG Black', meta: 'PETG · Schwarz · Sunlu', colorHex: '#1A1A1A' },
      countdown: { text: 'Spule in ein Fach schieben.', seconds: 107, percent: 89 },
      line: null,
      choose: true,
      cancel: true,
      close: false,
      autoClose: false,
    });
    expect(view?.spool.fill?.grams).toBe('930 g');
    expect(loadBannerView(win({ candidates: [{ ams_id: 0, tray_id: 1 }] }), 120, en, 'en')?.line).toEqual({
      tone: 'warn',
      text: 'Several slots filled at once: choose one.',
    });
    // Learn mode: an original Bambu spool the copy does not know by this tag yet.
    expect(loadBannerView(win({ mode: 'learn', spool: null }), 120, de, 'de')).toMatchObject({
      spool: { name: 'Bambu-Spule', meta: null, fill: null },
      countdown: { text: 'Bambu-Spule in ein AMS-Fach schieben.' },
    });
  });

  it('shows the reading and writing steps as one line each', () => {
    const slot = { ams_id: 0, tray_id: 1 };
    expect(loadBannerView(win({ status: 'reading', slot }), 120, de, 'de')).toMatchObject({
      led: { text: 'liest', live: true },
      countdown: null,
      line: { tone: 'muted', text: 'A2 · Das AMS liest die Spule.' },
      choose: false,
      cancel: true,
    });
    expect(loadBannerView(win({ status: 'writing', slot }), 120, de, 'de')).toMatchObject({
      led: { text: 'schreibt' },
      line: { text: 'A2 · Fach und K-Profil werden geschrieben.' },
      cancel: false,
      close: false,
    });
    expect(
      loadBannerView(
        win({ status: 'writing', slot, tray_uuid: 'A1B2C3D4E5F60718293A4B5C6D7E8F90' }),
        120,
        en,
        'en',
      )?.line?.text,
    ).toBe('A2 · Assigning the Bambu spool.');
  });

  it('says where the spool went and with which K profile, and closes by itself', () => {
    const view = loadBannerView(
      win({
        status: 'assigned',
        slot: { ams_id: 0, tray_id: 1 },
        source: 'scan',
        k_profile: { status: 'set', name: 'Generic PETG' },
      }),
      120,
      de,
      'de',
    );
    expect(view).toMatchObject({
      led: { text: 'zugeordnet', tone: 's-ready' },
      line: { tone: 'ok', text: 'A2 zugeordnet · K-Profil: Generic PETG' },
      hint: 'Schließt in 4 s.',
      close: true,
      autoClose: true,
    });
    expect(LOAD_BANNER_CLOSE_MS).toBe(4_000);
    expect(
      loadBannerView(
        win({ status: 'assigned', slot: { ams_id: 255, tray_id: 254 }, source: 'bambu' }),
        120,
        en,
        'en',
      )?.line?.text,
    ).toBe('Assigned to Ext · Bambu spool');
    // A note on the stored tag stays until it is closed.
    const taught = loadBannerView(
      win({
        status: 'assigned',
        slot: { ams_id: 0, tray_id: 1 },
        source: 'bambu',
        teach: { status: 'not_verified', verified: false, message: { en: 'Other tag', de: 'Anderer Tag' } },
      }),
      120,
      de,
      'de',
    );
    expect(taught).toMatchObject({ hint: 'Anderer Tag', autoClose: false });
    // While the tag is still being stored in the app the banner waits for the outcome: a note may come with it.
    const teaching = loadBannerView(
      win({
        status: 'assigned',
        mode: 'learn',
        slot: { ams_id: 0, tray_id: 1 },
        source: 'bambu',
        teach: { status: 'pending', verified: true, message: null },
      }),
      120,
      de,
      'de',
    );
    expect(teaching).toMatchObject({ hint: null, autoClose: false, close: true });
    const stored = loadBannerView(
      win({
        status: 'assigned',
        mode: 'learn',
        slot: { ams_id: 0, tray_id: 1 },
        source: 'bambu',
        teach: { status: 'linked', verified: true, message: null },
      }),
      120,
      de,
      'de',
    );
    expect(stored).toMatchObject({ hint: 'Schließt in 4 s.', autoClose: true });
  });

  it('says how a window ended otherwise, with Close', () => {
    const expired = loadBannerView(win({ status: 'expired' }), 120, de, 'de');
    expect(expired).toMatchObject({
      led: { text: 'abgelaufen' },
      line: { tone: 'warn' },
      close: true,
      cancel: false,
    });
    expect(loadBannerView(win({ status: 'cancelled', cancel_reason: 'user' }), 120, en, 'en')?.line).toEqual({
      tone: 'muted',
      text: 'Loading cancelled.',
    });
    expect(
      loadBannerView(win({ status: 'cancelled', cancel_reason: 'replaced' }), 120, en, 'en')?.line?.text,
    ).toBe('Another tag was scanned.');
    expect(
      loadBannerView(
        win({
          status: 'cancelled',
          cancel_reason: 'other_tag',
          cancel_message: { en: 'Clear the reader', de: 'Leser frei' },
        }),
        120,
        de,
        'de',
      )?.line,
    ).toEqual({ tone: 'warn', text: 'Leser frei' });
    expect(
      loadBannerView(
        win({
          status: 'failed',
          failure: {
            code: 'write_failed',
            error_code: 'conflict',
            message: { en: 'Slot in use', de: 'Fach belegt' },
          },
        }),
        120,
        de,
        'de',
      ),
    ).toMatchObject({
      led: { text: 'fehlgeschlagen', tone: 's-bad' },
      line: { tone: 'bad', text: 'Fach belegt' },
    });
    expect(loadBannerView(win({ status: 'failed', failure: null }), 120, en, 'en')?.line?.text).toBe(
      'Loading failed.',
    );
    expect(
      loadBannerView(
        win({ status: 'unknown_spool', mode: 'learn', spool: null, slot: { ams_id: 0, tray_id: 2 } }),
        120,
        en,
        'en',
      )?.line?.text,
    ).toBe('A3: Bambu spool not in the inventory. Link it in the slot details.');
    for (const status of SPOOL_LOAD_STATUSES) {
      for (const t of [de, en]) {
        const view = loadBannerView(win({ status }), 120, t, 'en');
        expect(view?.led?.text, status).toBeTruthy();
      }
    }
  });

  it('notices when the seconds left stand still', () => {
    let step = loadCountdownHeld(null, 100, 0);
    expect(step.held).toBe(false);
    step = loadCountdownHeld(step.track, 99, 1_000);
    expect(step).toEqual({ track: { seconds: 99, sinceMs: 1_000 }, held: false });
    step = loadCountdownHeld(step.track, 99, 1_000 + LOAD_COUNTDOWN_HELD_MS - 1);
    expect(step.held).toBe(false);
    step = loadCountdownHeld(step.track, 99, 1_000 + LOAD_COUNTDOWN_HELD_MS);
    expect(step.held).toBe(true);
    expect(loadCountdownHeld(step.track, 98, 9_000).held).toBe(false);
  });

  it('offers the slots to choose by hand: the candidates, or every slot with the empty ones disabled', () => {
    const slots = [
      { ams_id: 255, tray_id: 254, external: true, present: false },
      { ams_id: 0, tray_id: 1, present: true, in_use: false },
      { ams_id: 0, tray_id: 0, present: true, in_use: true },
      { ams_id: 0, tray_id: 3, present: false },
      { ams_id: 0, tray_id: 2, present: true },
    ];
    expect(loadSlotChoices(slots, win(), de)).toEqual([
      { amsId: 0, trayId: 0, code: 'A1', enabled: false },
      { amsId: 0, trayId: 1, code: 'A2', enabled: true },
      { amsId: 0, trayId: 2, code: 'A3', enabled: true },
      { amsId: 0, trayId: 3, code: 'A4', enabled: false },
      { amsId: 255, trayId: 254, code: 'Ext', enabled: true },
    ]);
    expect(
      loadSlotChoices(
        slots,
        win({
          candidates: [
            { ams_id: 0, tray_id: 2 },
            { ams_id: 0, tray_id: 1 },
          ],
        }),
        de,
      ).map((c) => c.code),
    ).toEqual(['A2', 'A3']);
    expect(loadSlotChoices(null, win(), de)).toEqual([]);
  });
});
