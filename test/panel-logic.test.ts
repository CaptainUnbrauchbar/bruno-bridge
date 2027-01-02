import { describe, expect, it } from 'vitest';
import {
  absorbUntil,
  BUILD_CHECK_MS,
  activeFilamentInfo,
  actualPrintDurationSeconds,
  cardAction,
  checkVersion,
  CLICK_AFTER_UP_MS,
  createTapGuard,
  createTouchStandIns,
  cssColor,
  DEFAULT_IDLE_DIM_S,
  DEFAULT_IDLE_OFF_S,
  derivePanelMode,
  describePrintWarning,
  expectedEnd,
  EXTERNAL_AMS_ID,
  EXTERNAL_TRAY_ID,
  extruderLoaded,
  failureReasonText,
  filterCandidates,
  findSlot,
  formatClock,
  formatDuration,
  formatElapsed,
  formatGrams,
  formatMappingTarget,
  formatPercent,
  formatPrintErrorCode,
  formatSeconds,
  formatTemperature,
  HISTORY_LIMIT,
  HOLD_CANCEL_MS,
  holdProgress,
  holdReasonText,
  isDarkColor,
  JOB_ACTION_TIMEOUT_MS,
  jobActionFailure,
  jobAnswerTarget,
  jobDisplayName,
  jobFilamentChips,
  kProfileLabel,
  kProfileOutcome,
  layoutChanged,
  layoutKey,
  LOW_FILL_PERCENT,
  materialChips,
  materialFamily,
  moveOptions,
  normalMaterial,
  pageBuildFromHtml,
  parseLiveMessage,
  pickIdleTimeouts,
  pickLanguage,
  PLATE_HOLD_MS,
  PLUG_HOLD_MS,
  holdHintText,
  PLATE_TYPES as PANEL_PLATE_TYPES,
  plateConfirmOutcome,
  plateHoldBlock,
  streamLossView,
  SELF_WAKE_ABSORB_MS,
  wokeByItself,
  DISPLAY_HOLD_MAX_MS,
  DISPLAY_HOLD_RENEW_MS,
  DISPLAY_HOLD_SECONDS,
  displayHeld,
  NFC_RETAP_EMPTY_MS,
  personTap,
  plateTypeName,
  preflightKey,
  preflightWarnings,
  PRINT_ERROR_PLATE_MARKER_MISSING,
  PRINT_ERROR_PLATE_MISMATCH,
  printActive,
  printerDisplayName,
  recheckKey,
  reconnectDelay,
  releaseAction,
  releaseReasonText,
  releaseConfirmText,
  releaseDoneText,
  holderShowsFilament,
  releaseBody,
  releaseRefusal,
  refusedReleaseJob,
  runoutRefusal,
  runoutLines,
  runoutTitle,
  RELEASE_REFUSED_INERT_MS,
  releaseInert,
  jobRetry,
  canRequeue,
  withJob,
  phaseView,
  dryingView,
  printErrorView,
  firmwareWord,
  slotFreshness,
  slotSpoolsStale,
  slotsStaleWord,
  amsHeadWord,
  amsRefreshEnabled,
  isAwaitingSlots,
  RELOAD_IDLE_MS,
  RELOAD_RECHECK_MS,
  reloadDecision,
  reloadAsleepState,
  rereadOutcome,
  selectActiveJob,
  selectHistoryJobs,
  selectLastJob,
  selectNextJob,
  selectQueuedJobs,
  SILENCE_MS,
  slotActions,
  slotCode,
  slotDisplayLines,
  STAND_IN_POINTER_ID,
  slotFeederActions,
  slotLabel,
  slotReasonText,
  slotSpoolView,
  SNAPSHOT_VERSION,
  spoolCandidates,
  spoolFill,
  spoolMissing,
  startOutlook,
  spoolPlacesKey,
  summarizePreflightChecks,
  TAP_ABSORB_MS,
  TRAY_READY,
  TRAY_READY_UNSET,
  TEXTS,
  unitLabel,
  validBuild,
  WARM_BED_C,
  waitsForPlate,
  plateCheckDone,
  plateCheckHoldBlock,
  plateCheckHolds,
  plateCheckOpens,
  plateCheckOpensAfterRefresh,
  willStartAfterConfirm,
  type PanelJob,
  type PanelSlot,
  type PanelSpool,
} from '../public/panel/logic.js';
import {
  FAILURE_REASONS,
  HOLD_REASONS,
  JOB_STATUSES,
  PLATE_STATES,
  PREFLIGHT_STATES,
  WAIT_REASONS,
} from '../src/services/queue/machine.ts';
import {
  EXTERNAL_AMS_ID as BRIDGE_EXTERNAL_AMS_ID,
  EXTERNAL_TRAY_ID as BRIDGE_EXTERNAL_TRAY_ID,
  TRAY_READY as BRIDGE_TRAY_READY,
  TRAY_READY_UNSET as BRIDGE_TRAY_READY_UNSET,
} from '../src/services/printer/model.ts';
import { PLATE_TYPES } from '../src/shared/plate.ts';
import { SLOT_RELEASE_REASONS } from '../src/shared/slots.ts';
import { PRINTER_SNAPSHOT_VERSION, PRINTER_STATES } from '../src/shared/printer.ts';
import { testPrinter } from './helpers.ts';

function keysOf(catalog: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(catalog).flatMap(([key, value]) =>
    value !== null && typeof value === 'object'
      ? keysOf(value as Record<string, unknown>, `${prefix}${key}.`)
      : [`${prefix}${key}`],
  );
}

describe('the texts and constants of the touch panel', () => {
  it('exist in English and German with identical keys', () => {
    expect(keysOf(TEXTS.de).sort()).toEqual(keysOf(TEXTS.en).sort());
  });

  it('cover every printer state, plate state, plate type, job status, preflight state, hold reason and wait reason', () => {
    expect([...PANEL_PLATE_TYPES].sort()).toEqual([...PLATE_TYPES].sort());
    for (const lang of ['en', 'de'] as const) {
      const t = TEXTS[lang];
      expect(Object.keys(t.states as object).sort()).toEqual([...PRINTER_STATES].sort());
      expect(Object.keys(t.plates as object).sort()).toEqual([...PLATE_STATES].sort());
      expect(Object.keys(t.plateTypes as object).sort()).toEqual([...PLATE_TYPES].sort());
      expect(Object.keys(t.plateTypesShort as object).sort()).toEqual([...PLATE_TYPES].sort());
      expect(Object.keys(t.jobStatus as object).sort()).toEqual([...JOB_STATUSES].sort());
      expect(Object.keys(t.preflightState as object).sort()).toEqual([...PREFLIGHT_STATES].sort());
      expect(Object.keys(t.holdReasons as object).sort()).toEqual([...HOLD_REASONS].sort());
      expect(Object.keys(t.waitReasons as object).sort()).toEqual([...WAIT_REASONS].sort());
    }
  });

  it('keep safe defaults for hold-to-cancel, idle timers, silence watchdog and warm bed threshold', () => {
    expect(HOLD_CANCEL_MS).toBeGreaterThanOrEqual(1_000);
    expect(SILENCE_MS).toBe(60_000);
    expect(WARM_BED_C).toBe(45);
    expect(DEFAULT_IDLE_DIM_S).toBe(30);
    expect(DEFAULT_IDLE_OFF_S).toBe(60);
  });
});

describe('language, idle timeouts, live messages, version and reconnects', () => {
  it.each([
    ['?lang=de', ['en-US'], 'de'],
    ['?lang=en', ['de-DE'], 'en'],
    ['?lang=fr', ['de-DE'], 'de'],
    ['', ['de-DE', 'en'], 'de'],
    ['', ['fr-FR'], 'en'],
    ['', undefined, 'en'],
  ] as const)('pickLanguage(%s, %j) === %s', (search, languages, expected) => {
    expect(pickLanguage(search, languages)).toBe(expected);
  });

  it('parses ?dim= and ?off= idle timeouts cleanly with 30 s / 60 s defaults', () => {
    expect(pickIdleTimeouts('')).toEqual({ dimSeconds: 30, offSeconds: 60 });
    expect(pickIdleTimeouts('?lang=de&dim=45&off=120')).toEqual({ dimSeconds: 45, offSeconds: 120 });
    expect(pickIdleTimeouts('?dim=0&off=0')).toEqual({ dimSeconds: 0, offSeconds: 0 });
    expect(pickIdleTimeouts('?dim=-5&off=abc')).toEqual({ dimSeconds: 30, offSeconds: 60 });
  });

  it('parses snapshot, heartbeat, ignored and invalid live messages', () => {
    expect(parseLiveMessage('{"type":"snapshot","snapshot":{"schema_version":1}}')).toEqual({
      type: 'snapshot',
      snapshot: { schema_version: 1 },
    });
    expect(parseLiveMessage('{"type":"heartbeat"}')).toEqual({ type: 'heartbeat' });
    const fresh = { fresh: true, since: null, reason: null };
    const current = { stale: false, since: null };
    expect(parseLiveMessage('{"type":"slots","event":null,"slots":[{"ams_id":0}]}')).toEqual({
      type: 'slots',
      slots: [{ ams_id: 0 }],
      event: null,
      freshness: fresh,
      spools: current,
    });
    expect(
      parseLiveMessage('{"type":"slots","event":{"kind":"released","reason":"removed"},"slots":[]}'),
    ).toEqual({
      type: 'slots',
      slots: [],
      event: { kind: 'released', reason: 'removed' },
      freshness: fresh,
      spools: current,
    });
    expect(
      parseLiveMessage(
        '{"type":"slots","event":null,"slots":[],"spools_stale":true,"spools_synced_at":"2026-12-18T18:42:00Z"}',
      ),
    ).toMatchObject({ spools: { stale: true, since: '2026-12-18T18:42:00Z' } });
    expect(
      parseLiveMessage(
        '{"type":"slots","event":null,"slots":[],"fresh":false,"stale_since":"2026-12-18T18:42:00Z","stale_reason":"awaiting_slots"}',
      ),
    ).toMatchObject({ freshness: { fresh: false, since: '2026-12-18T18:42:00Z', reason: 'awaiting_slots' } });
    expect(parseLiveMessage('{"type":"slots","slots":null}')).toEqual({ type: 'invalid' });
    expect(parseLiveMessage('{"type":"future"}')).toEqual({ type: 'ignored' });
    for (const bad of ['{', 'null', '{}', '{"type":"snapshot","snapshot":null}']) {
      expect(parseLiveMessage(bad), bad).toEqual({ type: 'invalid' });
    }
  });

  it('matches the bridge snapshot schema version', () => {
    expect(SNAPSHOT_VERSION).toBe(PRINTER_SNAPSHOT_VERSION);
    expect(checkVersion(testPrinter().snapshot())).toBe('ok');
    expect(checkVersion({ schema_version: SNAPSHOT_VERSION + 1 })).toBe('newer');
    expect(checkVersion({ schema_version: 0 })).toBe('invalid');
  });

  it('backs off from 1 s to 30 s', () => {
    expect([0, 1, 2, 3, 4, 5, 10].map(reconnectDelay)).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  });
});

describe('formatting, slot display and filament chips', () => {
  it('formats durations, seconds, grams, temperatures, percentages and clocks', () => {
    expect([0, 45, 60, 80].map(formatDuration)).toEqual(['0 min', '45 min', '1 h', '1 h 20 min']);
    expect(formatSeconds(30)).toBe('< 1 min');
    expect(formatSeconds(7500)).toBe('2 h 5 min');
    expect(formatSeconds(null)).toBeNull();
    expect(formatGrams(38.4, 'de')).toBe('38 g');
    expect(formatGrams(4.25, 'de')).toBe('4,3 g');
    expect(formatGrams(4.25, 'en')).toBe('4.3 g');
    expect(formatGrams(null, 'en')).toBeNull();
    expect(formatTemperature({ current: 244.6, target: 245 })).toBe('245 / 245 °C');
    expect(formatTemperature({ current: 23.2, target: 0 })).toBe('23 °C');
    expect(formatTemperature({ current: null, target: 0 })).toBeNull();
    expect(formatPercent(64, 'de')).toBe('64 %');

    const now = new Date('2026-12-17T10:00:00Z');
    expect(formatClock('2026-12-17T14:35:00Z', now, 'de', 'UTC')).toBe('14:35');
    expect(formatClock('2026-12-20T14:35:00Z', now, 'de', 'UTC')).toBe('20.12. 14:35');
    expect(expectedEnd('2026-12-17T12:00:00Z', 80)?.toISOString()).toBe('2026-12-17T13:20:00.000Z');
  });

  it('labels standard AMS, AMS HT and mapping targets cleanly', () => {
    expect(slotLabel(0, 0)).toBe('A1');
    expect(slotLabel(1, 3)).toBe('B4');
    expect(slotLabel(128, 0)).toBe('HT1');
    expect(slotLabel(129, 0)).toBe('HT2');
    expect(unitLabel(0, 1, TEXTS.de)).toBe('AMS');
    expect(unitLabel(0, 2, TEXTS.de)).toBe('AMS 1');
    expect(unitLabel(128, 2, TEXTS.de)).toBe('HT 1');
    expect(formatMappingTarget({ ams_id: 0, slot_id: 2 }, TEXTS.de)).toBe('A3');
    expect(formatMappingTarget({ ams_id: 128, slot_id: 0 }, TEXTS.de)).toBe('HT1');
    expect(formatMappingTarget({ ams_id: 255, slot_id: 0 }, TEXTS.de)).toBe('Ext');
    expect(formatMappingTarget({ ams_id: 255, slot_id: 255 }, TEXTS.de)).toBeNull();
  });

  it('validates colours and detects dark spools for rim contrast', () => {
    expect(cssColor('#1A1A1A')).toBe('#1A1A1A');
    expect(cssColor('#FFAA00FF')).toBe('#FFAA00FF');
    expect(cssColor('javascript:alert(1)')).toBeNull();
    expect(isDarkColor('#1A1A1A')).toBe(true);
    expect(isDarkColor('#FFFFFF')).toBe(false);
    expect(isDarkColor('#F57C00')).toBe(false);
    expect(isDarkColor(null)).toBe(false);
  });

  it('derives printer name, job display name, plate names, duration and AMS slot details', () => {
    expect(
      printerDisplayName({
        firmware: { modules: [{ name: 'ota', product: 'Bambu Lab P2S', version: '01.03' }] },
      }),
    ).toBe('P2S');
    expect(printerDisplayName({})).toBe('bruno');

    expect(jobDisplayName({ filename: 'bracket.gcode.3mf', plate: 1 }, TEXTS.de)).toBe('bracket');
    expect(jobDisplayName({ filename: 'bracket.gcode.3mf', plate: 2 }, TEXTS.de)).toBe('bracket · Platte 2');
    expect(jobDisplayName({ filename: 'part.3mf', plate: 3 }, TEXTS.en)).toBe('part · Plate 3');

    // The plates keep their English original names in German too (owner, 2026-12-19).
    expect(plateTypeName('textured_plate', TEXTS.de, false)).toBe('Textured PEI Plate');
    expect(plateTypeName('textured_plate', TEXTS.de, true)).toBe('Textured PEI');
    expect((TEXTS.de.nozzleShort as (mm: number) => string)(0.4)).toBe('0,4 mm');
    expect((TEXTS.en.nozzleShort as (mm: number) => string)(0.4)).toBe('0.4 mm');
    expect(TEXTS.de.plateTypes).toEqual(TEXTS.en.plateTypes);
    expect(TEXTS.de.plateTypesShort).toEqual(TEXTS.en.plateTypesShort);
    expect(plateTypeName('future_plate', TEXTS.de, true)).toBe('future_plate');
    expect(plateTypeName(null, TEXTS.de, true)).toBeNull();

    expect(
      actualPrintDurationSeconds({
        started_at: '2026-12-17T10:00:00Z',
        finished_at: '2026-12-17T11:30:00Z',
        estimated_time_s: 3600,
      }),
    ).toBe(5400);
    expect(
      actualPrintDurationSeconds({
        started_at: '2026-12-17T10:00:00Z',
        finished_at: '2026-12-17T10:00:00Z',
        estimated_time_s: 3600,
      }),
    ).toBe(3600);
    expect(actualPrintDurationSeconds({ started_at: null, finished_at: null, estimated_time_s: 3600 })).toBe(
      3600,
    );

    expect(
      slotDisplayLines(
        {
          material: 'PETG',
          name: 'PETG Schwarz',
          remain_percent: 93,
          bambu_spool: true,
          filament_id: 'GFG00',
        },
        TEXTS.de,
        'de',
      ),
    ).toEqual({
      title: 'PETG Schwarz',
      meta: 'Bambu RFID · GFG00',
      remainPercent: 93,
      remainText: '93 %',
      low: false,
    });
    expect(
      slotDisplayLines(
        {
          material: 'PLA',
          name: 'PLA Orange',
          remain_percent: 16,
          bambu_spool: false,
          filament_id: null,
        },
        TEXTS.de,
        'de',
      ),
    ).toEqual({
      title: 'PLA Orange',
      meta: 'Drittanbieter',
      remainPercent: 16,
      remainText: '16 %',
      low: true,
    });
    expect(
      slotDisplayLines(
        {
          material: 'PETG',
          name: 'Galaxy Black',
          remain_percent: null,
          bambu_spool: null,
          filament_id: null,
        },
        TEXTS.de,
        'de',
      ),
    ).toEqual({
      title: 'Galaxy Black',
      meta: 'PETG',
      remainPercent: null,
      remainText: null,
      low: false,
    });
  });

  it('builds filament mapping chips for used filaments and skips unused 0 g slots', () => {
    const chips = jobFilamentChips(
      {
        filaments: [
          { id: 1, type: 'PLA', color_hex: '#FFFFFF', used_grams: 38, used_meters: 12 },
          { id: 2, type: 'PETG', color_hex: '#1A1A1A', used_grams: 0, used_meters: 0 },
          { id: 3, type: 'PLA', color_hex: '#FFAA00', used_grams: 5.5, used_meters: 2 },
        ],
        preflight_result: {
          print_mapping: {
            use_ams: true,
            ams_mapping: [1, -1, 2],
            ams_mapping2: [
              { ams_id: 0, slot_id: 1 },
              { ams_id: 255, slot_id: 255 },
              { ams_id: 0, slot_id: 2 },
            ],
          },
        },
      },
      TEXTS.de,
      'de',
    );
    expect(chips).toEqual([
      {
        material: 'PLA',
        colorHex: '#FFFFFF',
        grams: '38 g',
        slot: 'A2',
        slotColorHex: null,
        slotMaterial: null,
      },
      {
        material: 'PLA',
        colorHex: '#FFAA00',
        grams: '5,5 g',
        slot: 'A3',
        slotColorHex: null,
        slotMaterial: null,
      },
    ]);
  });

  it('draws the colour the mapped slot held beside the file colour, when the pre-flight kept it', () => {
    const job = {
      filaments: [
        { id: 1, type: 'PLA', color_hex: '#00AE42', used_grams: 38, used_meters: 12 },
        { id: 2, type: 'PETG', color_hex: '#1A1A1A', used_grams: 9, used_meters: 3 },
        { id: 3, type: 'PLA', color_hex: '#FFFFFF', used_grams: 2, used_meters: 1 },
      ],
      preflight_result: {
        print_mapping: {
          use_ams: true,
          ams_mapping: [0, 1, -1],
          ams_mapping2: [
            { ams_id: 0, slot_id: 0 },
            { ams_id: 0, slot_id: 1 },
            { ams_id: 255, slot_id: 255 },
          ],
        },
        filaments: [
          // By the file's filament id, not by position.
          {
            filament_id: 2,
            target: { ams_id: 0, slot_id: 1 },
            target_material: 'PETG',
            target_color_hex: '#000000FF',
          },
          {
            filament_id: 1,
            target: { ams_id: 0, slot_id: 0 },
            target_material: 'PLA',
            target_color_hex: '#1F8F3A',
          },
          { filament_id: 3, target: null, target_material: null, target_color_hex: null },
        ],
      },
    };
    expect(jobFilamentChips(job, TEXTS.en, 'en')).toMatchObject([
      { colorHex: '#00AE42', slot: 'A1', slotColorHex: '#1F8F3A', slotMaterial: 'PLA' },
      { colorHex: '#1A1A1A', slot: 'A2', slotColorHex: '#000000FF', slotMaterial: 'PETG' },
      { colorHex: '#FFFFFF', slot: null, slotColorHex: null, slotMaterial: null },
    ]);
    // A result stored before the bridge kept it: the file's colour only.
    const old = { ...job, preflight_result: { print_mapping: job.preflight_result.print_mapping } };
    expect(jobFilamentChips(old, TEXTS.en, 'en').map((chip) => chip.slotColorHex)).toEqual([
      null,
      null,
      null,
    ]);
  });
});

describe('panel mode derivation and queue selectors', () => {
  const baseSnapshot = (overrides: Record<string, unknown> = {}) => ({
    schema_version: 1,
    connection: { reachable: true, since: '2026-12-17T10:00:00Z', last_report_at: '2026-12-17T10:01:00Z' },
    state: 'idle',
    plate: { state: 'clear', since: '2026-12-17T10:00:00Z', type: 'textured_plate' },
    ...overrides,
  });

  it('derives loading, offline, printing, plate_clearance and idle safely', () => {
    expect(derivePanelMode(null, null)).toBe('loading');
    expect(derivePanelMode(baseSnapshot({ connection: { reachable: false } }), null)).toBe('offline');
    expect(derivePanelMode(baseSnapshot({ state: 'unknown' }), null)).toBe('offline');

    for (const state of ['preparing', 'printing', 'paused']) {
      expect(derivePanelMode(baseSnapshot({ state }), null), state).toBe('printing');
    }

    for (const status of ['UPLOADING', 'STARTING']) {
      expect(
        derivePanelMode(baseSnapshot({ state: 'idle', plate: { state: 'occupied' } }), {
          plate: { state: 'occupied' },
          jobs: [{ id: 1, status }],
        }),
        status,
      ).toBe('printing');
    }

    expect(
      derivePanelMode(baseSnapshot({ state: 'finished', plate: { state: 'occupied' } }), {
        plate: { state: 'occupied' },
        jobs: [],
      }),
    ).toBe('plate_clearance');
    expect(
      derivePanelMode(baseSnapshot({ state: 'idle', plate: { state: 'unknown' } }), {
        plate: { state: 'unknown' },
        jobs: [],
      }),
    ).toBe('plate_clearance');
    expect(
      derivePanelMode(baseSnapshot({ state: 'idle', plate: { state: 'clear' } }), {
        plate: { state: 'clear' },
        jobs: [],
      }),
    ).toBe('idle');
  });

  it('selects active, next, willStartAfterConfirm and last jobs in the right priority', () => {
    const queue = {
      plate: { state: 'occupied', last_job_id: 9 },
      jobs: [
        { id: 1, status: 'QUEUED', queue_position: 1, on_hold: true, preflight: 'passed' },
        { id: 2, status: 'QUEUED', queue_position: 2, on_hold: false, preflight: 'passed' },
        { id: 3, status: 'QUEUED', queue_position: 3, on_hold: false, preflight: 'passed' },
        { id: 9, status: 'COMPLETED', queue_position: null, on_hold: false, preflight: 'passed' },
      ],
    };

    expect(selectActiveJob(queue)).toBeNull();
    expect(selectQueuedJobs(queue).map((j) => j.id)).toEqual([1, 2, 3]);
    expect(selectNextJob(queue)?.id).toBe(2);
    expect(willStartAfterConfirm(queue)?.id).toBe(2);
    expect(selectLastJob(queue)?.id).toBe(9);
  });

  it('finds the active filament from AMS or external spool', () => {
    expect(
      activeFilamentInfo(
        {
          ams: [{ id: 0, trays: [{ slot: 2, material: 'PETG', color_hex: '#1A1A1A', in_use: true }] }],
          external_spool: { in_use: false },
        },
        TEXTS.de,
      ),
    ).toEqual({ slot: 'A3', material: 'PETG', colorHex: '#1A1A1A' });

    expect(
      activeFilamentInfo(
        {
          ams: [],
          external_spool: { material: 'TPU', color_hex: '#FF0000', in_use: true },
        },
        TEXTS.de,
      ),
    ).toEqual({ slot: 'Ext', material: 'TPU', colorHex: '#FF0000' });
  });

  it('names the chosen spools, says calmly that one moved, and offers a loaded one for one that is not', () => {
    const spools = [
      { filament_id: 1, spool_id: 4, name: 'PLA Schwarz', code: 'F004' },
      { filament_id: 2, spool_id: 5, name: 'PLA Weiß', code: null },
    ];
    const filaments = [
      { id: 1, type: 'PLA', color_hex: '#000000' },
      { id: 2, type: 'PLA', color_hex: '#FFFFFF' },
    ];
    const moved = 'PLA Schwarz (F004) liegt jetzt in Fach A3 statt A1. Der Druck nimmt sie von dort.';
    const passed = (kinds: string[]) =>
      summarizePreflightChecks(
        {
          filaments,
          filament_spools: spools,
          preflight_result: {
            status: 'passed',
            blockers: [],
            warnings: [{ code: 'low_filament', message: 'Wenig.' }],
            notes: [{ code: 'spool_moved', message: moved }],
            filaments: kinds.map((match_kind, index) => ({ filament_id: index + 1, match_kind })),
            print_mapping: {
              use_ams: true,
              ams_mapping: [2, 1],
              ams_mapping2: [
                { ams_id: 0, slot_id: 2 },
                { ams_id: 0, slot_id: 1 },
              ],
            },
          },
        },
        null,
        TEXTS.de,
      ).slice(1);
    expect(passed(['spool', 'spool'])).toEqual([
      { tone: 'pass', text: 'PLA Schwarz (F004) → A3', colorHex: '#000000' },
      { tone: 'pass', text: 'PLA Weiß → A2', colorHex: '#FFFFFF' },
      { tone: 'note', text: moved, colorHex: null },
      { tone: 'warn', text: 'Wenig.', colorHex: null },
    ]);
    // A slot set by hand: the chosen spool may not be the one in it.
    expect(passed(['manual', 'spool'])[0]).toMatchObject({ text: 'PLA → A3' });

    const substitute = (spool_id: number, slot: number) => ({
      spool_id,
      name: 'PLA Schwarz',
      code: `F00${spool_id}`,
      target: { kind: 'ams', unit: 0, slot },
    });
    // Below what passed: the printer and the nozzle.
    const blocked = (substitutes: unknown) =>
      summarizePreflightChecks(
        {
          preflight_result: {
            status: 'blocked',
            blockers: [{ code: 'spool_not_loaded', message: 'Fehlt.', filament_id: 1, substitutes }],
          },
        },
        null,
        TEXTS.de,
      ).slice(1);
    expect(blocked([substitute(7, 2), { ...substitute(8, 0), target: { kind: 'external' } }])).toEqual([
      {
        tone: 'fail',
        text: 'Fehlt.',
        colorHex: null,
        takes: [
          { filamentId: 1, spoolId: 7, label: 'PLA Schwarz (F007) aus A3 nehmen' },
          { filamentId: 1, spoolId: 8, label: 'PLA Schwarz (F008) aus Ext nehmen' },
        ],
      },
    ]);
    for (const none of [[], undefined, 'x', [{ spool_id: 'x' }]])
      expect(blocked(none)).toEqual([{ tone: 'fail', text: 'Fehlt.', colorHex: null }]);
  });

  it('shows each filament by itself and what passed, while only a chosen spool is missing', () => {
    const job = (blockers: { code: string; message: string }[], print_mapping: unknown = null) => ({
      plate_type: 'textured_plate',
      filaments: [
        { id: 1, type: 'PLA', color_hex: '#000000', used_grams: 12 },
        { id: 2, type: 'PLA', color_hex: '#FFFFFF', used_grams: 0.6 },
      ],
      filament_spools: [
        { filament_id: 1, spool_id: 4, name: 'PLA Schwarz', code: 'F004' },
        { filament_id: 2, spool_id: 5, name: 'PLA Weiß', code: 'F005' },
      ],
      preflight_result: {
        status: 'blocked',
        blockers,
        warnings: [],
        filaments: [
          { filament_id: 1, status: 'unmapped', match_kind: 'unmapped', target: null },
          {
            filament_id: 2,
            status: 'mapped',
            match_kind: 'spool',
            target: { kind: 'ams', unit: 0, slot: 0 },
            target_color_hex: '#FFFFFFFF',
            target_material: 'PLA',
          },
        ],
        print_mapping,
      },
    });
    const missing = { code: 'spool_not_loaded', message: 'PLA Schwarz (F004) ist in keinem Fach.' };
    const slots = (blockers: { code: string; message: string }[]) =>
      jobFilamentChips(job(blockers), TEXTS.de, 'de').map((chip) => [chip.slot, chip.slotColorHex]);

    for (const code of [
      'spool_not_loaded',
      'spool_in_two_slots',
      'spool_slot_unverified',
      'spool_slot_taken',
    ]) {
      expect(slots([{ ...missing, code }])).toEqual([
        [null, null],
        ['A1', '#FFFFFFFF'],
      ]);
    }
    expect(summarizePreflightChecks(job([missing]), null, TEXTS.de)).toEqual([
      { tone: 'pass', text: 'Drucker und Düse passen', colorHex: null },
      { tone: 'pass', text: 'Platte: Textured PEI', colorHex: null },
      { tone: 'pass', text: 'PLA Weiß (F005) → A1', colorHex: '#FFFFFF' },
      { tone: 'fail', text: missing.message, colorHex: null },
    ]);

    // Any other blocker, also beside it: only the blockers, as before – what they say may be what did not pass.
    const nozzle = { code: 'nozzle_mismatch', message: 'Falsche Düse.' };
    expect(slots([missing, nozzle])).toEqual([
      [null, null],
      [null, null],
    ]);
    expect(summarizePreflightChecks(job([missing, nozzle]), null, TEXTS.de).map((item) => item.tone)).toEqual(
      ['fail', 'fail'],
    );
  });

  it('reads the queue again when a spool is assigned elsewhere, which no report of the printer tells', () => {
    const slot = (tray_id: number, spool_id: number | null, unverified = false) => ({
      ams_id: 0,
      tray_id,
      unverified,
      assignment: spool_id === null ? null : { spool_id },
    });
    const key = spoolPlacesKey([slot(0, 4), slot(1, 7)]);
    expect(spoolPlacesKey([slot(1, 7), slot(0, 4)])).toBe(key);
    expect(spoolPlacesKey([slot(0, 7), slot(1, 4)])).not.toBe(key);
    expect(spoolPlacesKey([slot(0, 4, true), slot(1, 7)])).not.toBe(key);
    expect(spoolPlacesKey([slot(0, 4), slot(1, null)])).not.toBe(key);
    expect(spoolPlacesKey(null)).toBe(spoolPlacesKey([]));
  });

  it('summarizes passed and blocked preflight results concisely', () => {
    const passed = summarizePreflightChecks(
      {
        plate_type: 'textured_plate',
        filaments: [{ id: 1, type: 'PLA', color_hex: '#FFFFFF' }],
        preflight_result: {
          status: 'passed',
          blockers: [],
          warnings: [{ code: 'color_mismatch', message: 'Farbe weicht ab.' }],
          print_mapping: { use_ams: true, ams_mapping: [1], ams_mapping2: [{ ams_id: 0, slot_id: 1 }] },
        },
      },
      'textured_plate',
      TEXTS.de,
    );
    expect(passed).toEqual([
      { tone: 'pass', text: 'Drucker und Düse passen', colorHex: null },
      { tone: 'pass', text: 'Platte: Textured PEI', colorHex: null },
      { tone: 'pass', text: 'PLA → A2', colorHex: '#FFFFFF' },
      { tone: 'warn', text: 'Farbe weicht ab.', colorHex: null },
    ]);

    const blocked = summarizePreflightChecks(
      {
        preflight_result: {
          status: 'blocked',
          blockers: [
            { code: 'a', message: 'Blocker 1' },
            { code: 'b', message: 'Blocker 2' },
            { code: 'c', message: 'Blocker 3' },
            { code: 'd', message: 'Blocker 4' },
            { code: 'e', message: 'Blocker 5' },
          ],
          warnings: [],
          print_mapping: null,
        },
      },
      null,
      TEXTS.en,
    );
    expect(blocked).toEqual([
      { tone: 'fail', text: 'Blocker 1', colorHex: null },
      { tone: 'fail', text: 'Blocker 2', colorHex: null },
      { tone: 'fail', text: 'Blocker 3', colorHex: null },
      { tone: 'fail', text: 'Blocker 4', colorHex: null },
      { tone: 'fail', text: '+1 more', colorHex: null },
    ]);
  });

  it('formats Bambu print_error codes and describes ignorable build-plate warnings in EN and DE', () => {
    expect(formatPrintErrorCode(PRINT_ERROR_PLATE_MISMATCH)).toBe('0500-8051');
    expect(formatPrintErrorCode(PRINT_ERROR_PLATE_MARKER_MISSING)).toBe('0500-8062');
    expect(formatPrintErrorCode(0)).toBeNull();
    expect(formatPrintErrorCode(null)).toBeNull();

    // Non-paused or error-free snapshots return null.
    expect(
      describePrintWarning({ state: 'printing', print_error: PRINT_ERROR_PLATE_MISMATCH }, TEXTS.en),
    ).toBeNull();
    expect(describePrintWarning({ state: 'paused', print_error: null }, TEXTS.en)).toBeNull();
    expect(describePrintWarning({ state: 'paused', print_error: 0 }, TEXTS.en)).toBeNull();

    // 0500-8051 mismatch with detected plate (ignorable)
    const mismatchDe = describePrintWarning(
      { state: 'paused', print_error: PRINT_ERROR_PLATE_MISMATCH, detected_plate_type: 'eng_plate' },
      TEXTS.de,
    );
    expect(mismatchDe).toEqual({
      codeText: '0500-8051',
      text: 'Platte passt nicht (0500-8051): erkannt Engineering. Platte wechseln und fortsetzen, oder ignorieren.',
      ignorable: true,
    });
    const mismatchEnNoPlate = describePrintWarning(
      { state: 'paused', print_error: PRINT_ERROR_PLATE_MISMATCH, detected_plate_type: null },
      TEXTS.en,
    );
    expect(mismatchEnNoPlate).toEqual({
      codeText: '0500-8051',
      text: 'Build plate mismatch (0500-8051). Swap plate and resume, or ignore.',
      ignorable: true,
    });

    // 0500-8062 marker missing (ignorable)
    expect(
      describePrintWarning(
        { state: 'paused', print_error: PRINT_ERROR_PLATE_MARKER_MISSING, detected_plate_type: null },
        TEXTS.de,
      ),
    ).toEqual({
      codeText: '0500-8062',
      text: 'Plattenmarker nicht erkannt (0500-8062). Platte prüfen und fortsetzen, oder ignorieren.',
      ignorable: true,
    });

    // Other paused warning codes are shown but not marked ignorable.
    expect(describePrintWarning({ state: 'paused', print_error: 0x0500_0001 }, TEXTS.en)).toEqual({
      codeText: '0500-0001',
      text: 'Paused with warning 0500-0001.',
      ignorable: false,
    });
  });

  it('names spaghetti in short words of its own, as the printer reported it on 2026-12-23', () => {
    const snapshot = {
      state: 'paused',
      print_error: 50_364_419,
      print_error_message: 'A long text of the printer.',
    };
    expect(describePrintWarning(snapshot, TEXTS.en)).toEqual({
      codeText: '0300-8003',
      title: 'Spaghetti detected',
      text: 'Check the print, then resume or cancel (0300-8003).',
      ignorable: false,
    });
    expect(describePrintWarning(snapshot, TEXTS.de)?.title).toBe('Spaghetti erkannt');
    for (const code of [0x0c00_8042, 0x0c00_c004]) {
      expect(describePrintWarning({ ...snapshot, print_error: code }, TEXTS.en)?.title).toBe(
        'Spaghetti detected',
      );
    }
  });

  it('says what the bridge says any other code means, the code alone only without a text', () => {
    const snapshot = {
      state: 'paused',
      print_error: 0x0c00_803f,
      print_error_message: ' The nozzle clumps. ',
    };
    expect(describePrintWarning(snapshot, TEXTS.en)).toEqual({
      codeText: '0C00-803F',
      text: 'The nozzle clumps. (0C00-803F)',
      ignorable: false,
    });
    expect(describePrintWarning({ ...snapshot, print_error_message: '  ' }, TEXTS.de)?.text).toBe(
      'Pausiert mit Warnung 0C00-803F.',
    );
  });
});

describe('confirming the plate on a hold', () => {
  it('fills over 1 s for the plate and 2 s for the plug, from the timestamps', () => {
    expect(PLATE_HOLD_MS).toBe(1_000);
    expect(PLUG_HOLD_MS).toBe(2_000);
    // The plate: let go at 0.9 s, nothing is done; at 1.0 s it is (the panel sends one confirm then).
    expect(holdProgress(1_000, 1_000, PLATE_HOLD_MS)).toBe(0);
    expect(holdProgress(1_000, 1_500, PLATE_HOLD_MS)).toBe(0.5);
    expect(holdProgress(1_000, 1_900, PLATE_HOLD_MS)).toBeLessThan(1);
    expect(holdProgress(1_000, 2_000, PLATE_HOLD_MS)).toBe(1);
    expect(holdProgress(1_000, 2_000)).toBe(1); // the default is the plate's
    // The plug's switches: 2 s.
    expect(holdProgress(1_000, 2_000, PLUG_HOLD_MS)).toBe(0.5);
    expect(holdProgress(1_000, 2_999, PLUG_HOLD_MS)).toBeLessThan(1);
    expect(holdProgress(1_000, 3_000, PLUG_HOLD_MS)).toBe(1);
    expect(holdProgress(1_000, 9_000, PLUG_HOLD_MS)).toBe(1);
    // A clock that went back, a hold not started, a zero length: nothing is done.
    expect(holdProgress(5_000, 4_000)).toBe(0);
    expect(holdProgress(Number.NaN, 4_000)).toBe(0);
    expect(holdProgress(0, 4_000, 0)).toBe(0);
    expect(holdProgress(0, 750, 1_500)).toBe(0.5);
  });

  it('names the duration of each button under it', () => {
    expect(holdHintText(PLATE_HOLD_MS, TEXTS.de, 'de')).toBe('1 s halten');
    expect(holdHintText(PLATE_HOLD_MS, TEXTS.en, 'en')).toBe('hold for 1 s');
    expect(holdHintText(PLUG_HOLD_MS, TEXTS.de, 'de')).toBe('2 s halten');
    expect(holdHintText(1_500, TEXTS.de, 'de')).toBe('1,5 s halten');
  });

  it('keeps a display that was off or in standby behind the shield when the kiosk state stream breaks', () => {
    // It may still be dark: the first touch only reveals the page.
    expect(streamLossView('off')).toBe('shield');
    expect(streamLossView('standby')).toBe('shield');
    // Someone can read it: it works on.
    expect(streamLossView('active')).toBe('awake');
    expect(streamLossView('dimmed')).toBe('awake');
    expect(streamLossView(undefined)).toBe('awake');
    expect(streamLossView('bogus')).toBe('awake');
  });

  it('swallows taps for 1.5 s after the display woke out of standby or off without a touch on the shield', () => {
    // A wake event, or a touch on the black screen the page never saw: the picture may follow the page (HDMI sync).
    expect(wokeByItself('standby')).toBe(true);
    expect(wokeByItself('off')).toBe(true);
    // A touch on the shield set the page to `active` itself; from `dimmed` the page was in sight all along.
    expect(wokeByItself('active')).toBe(false);
    expect(wokeByItself('dimmed')).toBe(false);
    expect(wokeByItself(undefined)).toBe(false);
    expect(SELF_WAKE_ABSORB_MS).toBe(1_500);
    expect(SELF_WAKE_ABSORB_MS).toBeGreaterThan(TAP_ABSORB_MS);
  });

  it("counts a tag a person held to the reader as activity, by the kiosk helper's rule", () => {
    const placed = { kind: 'tag_placed', already_on_reader: false, back_on_reader: false, empty_ms: null };
    expect(personTap(placed)).toBe(true);
    // Tapped again after it was taken away: the reader was empty for 1.5 s or more.
    expect(NFC_RETAP_EMPTY_MS).toBe(1_500);
    expect(personTap({ ...placed, back_on_reader: true, empty_ms: 1_500 })).toBe(true);
    expect(personTap({ ...placed, back_on_reader: true, empty_ms: 1_499 })).toBe(false);
    expect(personTap({ ...placed, back_on_reader: true, empty_ms: null })).toBe(false);
    // On the reader when it came up, a bridge that does not set the flags, and every other event: no activity.
    expect(personTap({ ...placed, already_on_reader: true })).toBe(false);
    expect(personTap({ ...placed, already_on_reader: true, back_on_reader: true, empty_ms: 5_000 })).toBe(
      false,
    );
    expect(personTap({ kind: 'tag_placed' })).toBe(false);
    for (const event of [
      null,
      undefined,
      'tag_placed',
      {},
      { kind: 'tag_removed' },
      { kind: 'write_finished' },
    ]) {
      expect(personTap(event)).toBe(false);
    }
  });

  it('holds the display while the link sheet is open or a load window is, for at most 5 minutes after the last touch or tag', () => {
    const now = 1_000_000;
    const recent = { lastPersonMs: now - 10_000, nowMs: now };
    expect(displayHeld({ sheetOpen: true, loadLive: false, ...recent })).toBe(true);
    expect(displayHeld({ sheetOpen: false, loadLive: true, ...recent })).toBe(true);
    expect(displayHeld({ sheetOpen: true, loadLive: true, ...recent })).toBe(true);
    // Nothing open (an ended window's banner included): the display dims as usual.
    expect(displayHeld({ sheetOpen: false, loadLive: false, ...recent })).toBe(false);
    // Left alone: 5 minutes after the last touch or tag the display dims, the sheet still open.
    expect(DISPLAY_HOLD_MAX_MS).toBe(300_000);
    expect(displayHeld({ sheetOpen: true, loadLive: false, lastPersonMs: now - 299_999, nowMs: now })).toBe(
      true,
    );
    expect(displayHeld({ sheetOpen: true, loadLive: true, lastPersonMs: now - 300_000, nowMs: now })).toBe(
      false,
    );
    expect(displayHeld({ sheetOpen: true, loadLive: false, lastPersonMs: -Infinity, nowMs: now })).toBe(
      false,
    );
    // Each hold lasts three renewals, within what the proxy takes (1 to 120 s).
    expect(DISPLAY_HOLD_SECONDS * 1000).toBeGreaterThanOrEqual(DISPLAY_HOLD_RENEW_MS * 2);
    expect(DISPLAY_HOLD_SECONDS).toBeLessThanOrEqual(120);
  });

  it('starts only at the open gate, never from a touch that wakes a covered or black display, and stops with the gate', () => {
    const open = { mode: 'plate_clearance', stopped: false, busy: false, powerState: 'active' };
    expect(plateHoldBlock(open)).toBeNull();
    expect(plateHoldBlock({ ...open, powerState: null })).toBeNull();
    // The display dims 30 s after the last touch: the press that follows taking the part off holds (and wakes it).
    expect(plateHoldBlock({ ...open, powerState: 'dimmed' }, 'start')).toBeNull();
    expect(plateHoldBlock({ ...open, powerState: 'dimmed' }, 'keep')).toBeNull();
    // Covered by the standby image or black: the touch only wakes it.
    for (const powerState of ['standby', 'off']) {
      expect(plateHoldBlock({ ...open, powerState }, 'start'), powerState).toBe('waking');
      // Once it runs, the display it woke does not stop it.
      expect(plateHoldBlock({ ...open, powerState }, 'keep'), powerState).toBeNull();
    }
    // The bridge refuses the confirmation while it cannot see the printer or a job is active: the gate is gone then.
    for (const mode of ['offline', 'printing', 'idle', 'loading']) {
      expect(plateHoldBlock({ ...open, mode }, 'start'), mode).toBe('gate_closed');
      expect(plateHoldBlock({ ...open, mode }, 'keep'), mode).toBe('gate_closed');
    }
    expect(plateHoldBlock({ ...open, busy: true }, 'keep')).toBe('busy');
    expect(plateHoldBlock({ ...open, stopped: true })).toBe('stopped');
    expect(plateHoldBlock(null)).toBe('gate_closed');
  });

  it('records good after a completed print, bad from Print failed, nothing otherwise', () => {
    expect(plateConfirmOutcome({ status: 'COMPLETED' }, 'clear')).toBe('good');
    expect(plateConfirmOutcome({ status: 'COMPLETED' }, 'failed')).toBe('bad');
    for (const status of ['FAILED', 'CANCELLED']) {
      expect(plateConfirmOutcome({ status }, 'clear'), status).toBeNull();
      expect(plateConfirmOutcome({ status }, 'failed'), status).toBe('bad');
    }
    // A print the bridge did not start (no job on the plate) has no outcome to record.
    expect(plateConfirmOutcome(null, 'clear')).toBeNull();
    expect(plateConfirmOutcome(null, 'failed')).toBeNull();
  });
});

describe('running the queue from the panel', () => {
  const snapshot = (overrides: Record<string, unknown> = {}) => ({
    schema_version: 1,
    connection: { reachable: true },
    state: 'idle',
    plate: { state: 'clear', type: 'textured_plate' },
    ...overrides,
  });
  const held = (id: number, position: number, overrides: Record<string, unknown> = {}): PanelJob => ({
    id,
    status: 'QUEUED',
    queue_position: position,
    on_hold: true,
    preflight: 'passed',
    preflight_result: { status: 'passed', blockers: [], warnings: [] },
    hold_reason: null,
    ...overrides,
  });
  const ready = (jobs: PanelJob[], overrides: Record<string, unknown> = {}) => ({
    plate: { state: 'clear', last_job_id: null },
    decision: { action: 'wait', reason: 'nothing_released' },
    jobs,
    ...overrides,
  });

  it('cover every failure reason and every reason a release waits', () => {
    for (const lang of ['en', 'de'] as const) {
      const t = TEXTS[lang];
      expect(Object.keys(t.failureReasons as object).sort()).toEqual([...FAILURE_REASONS].sort());
      expect(Object.keys(t.holdReasonsLong as object).sort()).toEqual([...HOLD_REASONS].sort());
      // Every wait reason of the queue that keeps a job from starting, plus a released job ahead of it.
      expect(Object.keys(t.startWaits as object).sort()).toEqual(
        [
          ...WAIT_REASONS.filter((reason) => reason !== 'queue_empty' && reason !== 'nothing_released'),
          'other_job_next',
          'usb_stick_missing',
        ].sort(),
      );
    }
  });

  it('start a job on hold right away only when nothing keeps the queue from starting it', () => {
    const job = held(1, 1);
    expect(startOutlook(job, ready([job]), snapshot())).toEqual({ startsNow: true, reason: null });
    expect(releaseAction(job, startOutlook(job, ready([job]), snapshot()))).toBe('start');
    // An ended last print with the plate confirmed clear counts as ready, as in the bridge.
    expect(startOutlook(job, ready([job]), snapshot({ state: 'finished' })).startsNow).toBe(true);
    // A decision of an older overview that names this job does not hold it back.
    expect(
      startOutlook(job, ready([job], { decision: { action: 'start', job_id: 1 } }), snapshot()).startsNow,
    ).toBe(true);
  });

  it('know when a released job waits for the plate alone: the plate check after a release and the waiting mark', () => {
    const released = held(1, 1, { on_hold: false });
    const occupied = { plate: { state: 'occupied', last_job_id: null } };
    const waiting = ready([released], {
      ...occupied,
      decision: { action: 'wait', reason: 'plate_occupied' },
    });
    expect(waitsForPlate(released, waiting, snapshot())).toBe(true);
    // An unknown plate (after a restart) is the plate as well; the live snapshot alone says so too.
    expect(waitsForPlate(released, ready([released], { plate: { state: 'unknown' } }), snapshot())).toBe(
      true,
    );
    expect(waitsForPlate(released, ready([released], occupied), snapshot())).toBe(true);

    // A clear plate: the job starts, nothing to check.
    expect(waitsForPlate(released, ready([released]), snapshot())).toBe(false);
    // Still on hold (released with nothing: the release was refused), or not queued at all.
    expect(waitsForPlate(held(1, 1), ready([held(1, 1)], occupied), snapshot())).toBe(false);
    expect(waitsForPlate({ ...released, status: 'PRINTING' }, ready([released], occupied), snapshot())).toBe(
      false,
    );
    expect(waitsForPlate(null, waiting, snapshot())).toBe(false);
    // Something else comes first: the printer busy or out of sight, a job active.
    expect(waitsForPlate(released, ready([released], occupied), snapshot({ state: 'printing' }))).toBe(false);
    expect(
      waitsForPlate(released, ready([released], occupied), snapshot({ connection: { reachable: false } })),
    ).toBe(false);
    const active = { id: 9, status: 'PRINTING', queue_position: null };
    expect(waitsForPlate(released, ready([released, active], occupied), snapshot())).toBe(false);
    // Another released job ahead starts on the confirmation, not this one.
    const ahead = held(2, 1, { on_hold: false });
    const second = held(1, 2, { on_hold: false });
    expect(waitsForPlate(second, ready([ahead, second], occupied), snapshot())).toBe(false);
    expect(waitsForPlate(ahead, ready([ahead, second], occupied), snapshot())).toBe(true);
  });

  it('open the plate check from the release’s answer only where the person is and the plate is the wait', () => {
    const released = held(1, 1, { on_hold: false });
    const occupied = ready([released], { plate: { state: 'occupied', last_job_id: null } });
    const base = { job: released, queue: occupied, snapshot: snapshot() };
    expect(plateCheckOpens(base)).toBe(true);
    // Another sheet open, no panel token: nothing opens.
    expect(plateCheckOpens({ ...base, otherSheetOpen: true })).toBe(false);
    expect(plateCheckOpens({ ...base, stopped: true })).toBe(false);
    // The plate clear (the job starts), a released job ahead, the printer busy.
    expect(plateCheckOpens({ ...base, queue: ready([released]) })).toBe(false);
    const ahead = held(2, 1, { on_hold: false });
    const second = held(1, 2, { on_hold: false });
    expect(
      plateCheckOpens({
        ...base,
        job: second,
        queue: ready([ahead, second], { plate: { state: 'occupied', last_job_id: null } }),
      }),
    ).toBe(false);
    expect(plateCheckOpens({ ...base, snapshot: snapshot({ state: 'printing' }) })).toBe(false);
  });

  it('open the plate check once more on the fresh queue when the release’s answer met a stale wait', () => {
    const released = held(1, 1, { on_hold: false });
    const fresh = ready([released], {
      plate: { state: 'occupied', last_job_id: null },
      decision: { action: 'wait', reason: 'plate_occupied' },
    });
    const base = {
      jobId: 1,
      released: true,
      shown: false,
      inspectedJobId: null,
      queue: fresh,
      snapshot: snapshot(),
    };
    // The queue from before the release still said `printer_busy` (a print had just ended): no check then.
    const stale = ready([released], {
      plate: { state: 'occupied', last_job_id: null },
      decision: { action: 'wait', reason: 'printer_busy' },
    });
    expect(plateCheckOpens({ job: released, queue: stale, snapshot: snapshot() })).toBe(false);
    // The fresh queue waits for the plate: now it opens.
    expect(plateCheckOpensAfterRefresh(base)).toBe(true);
    // Once only: shown already, no release, or details opened meanwhile.
    expect(plateCheckOpensAfterRefresh({ ...base, shown: true })).toBe(false);
    expect(plateCheckOpensAfterRefresh({ ...base, released: false })).toBe(false);
    expect(plateCheckOpensAfterRefresh({ ...base, inspectedJobId: 2 })).toBe(false);
    // The rules of the first look hold: another sheet, no token, the fresh queue still not waiting for the plate.
    expect(plateCheckOpensAfterRefresh({ ...base, otherSheetOpen: true })).toBe(false);
    expect(plateCheckOpensAfterRefresh({ ...base, stopped: true })).toBe(false);
    expect(plateCheckOpensAfterRefresh({ ...base, queue: stale })).toBe(false);
    // The job no longer in the queue (started, deleted).
    expect(plateCheckOpensAfterRefresh({ ...base, queue: ready([]) })).toBe(false);
  });

  it('close the plate check by itself once the plate is no longer the wait, never during its own work', () => {
    const released = held(1, 1, { on_hold: false });
    const occupied = ready([released], { plate: { state: 'occupied', last_job_id: null } });
    const work = { kind: 'plate-check' };
    const base = { work, job: released, queue: occupied, snapshot: snapshot() };
    expect(plateCheckDone(base)).toBe(false);
    // Confirmed elsewhere, the job held, the printer gone.
    expect(plateCheckDone({ ...base, queue: ready([released]) })).toBe(true);
    expect(plateCheckDone({ ...base, job: held(1, 1) })).toBe(true);
    expect(plateCheckDone({ ...base, snapshot: snapshot({ connection: { reachable: false } }) })).toBe(true);
    // Not while its own confirmation runs, nor before the queue after the release was read.
    expect(plateCheckDone({ ...base, queue: ready([released]), confirming: true })).toBe(false);
    expect(plateCheckDone({ ...base, job: held(1, 1), settling: true })).toBe(false);
    // Another work view is none of its business.
    expect(plateCheckDone({ ...base, work: { kind: 'confirm-delete' }, queue: ready([released]) })).toBe(
      false,
    );
  });

  it('tie a hold in the plate check to the check and job it began on', () => {
    const released = held(1, 1, { on_hold: false });
    const queue = ready([released], { plate: { state: 'occupied', last_job_id: null } });
    const ctx = {
      mode: 'plate_clearance',
      stopped: false,
      busy: false,
      powerState: 'on',
      workKind: 'plate-check',
      inspectedJobId: 1,
      queue,
    };
    expect(plateCheckHoldBlock(ctx, 'start', 1)).toBeNull();
    expect(plateCheckHoldBlock(ctx, 'keep', 1)).toBeNull();
    // The gate's own reasons first.
    expect(plateCheckHoldBlock({ ...ctx, busy: true }, 'keep', 1)).toBe('busy');
    expect(plateCheckHoldBlock({ ...ctx, mode: 'printing' }, 'keep', 1)).toBe('gate_closed');
    // The check closed or another job's details under the finger.
    expect(plateCheckHoldBlock({ ...ctx, workKind: null }, 'keep', 1)).toBe('not_shown');
    expect(plateCheckHoldBlock({ ...ctx, inspectedJobId: 2 }, 'keep', 1)).toBe('not_shown');
    expect(plateCheckHoldBlock(ctx, 'start', null)).toBe('not_shown');
    // Its job no longer the one a confirmation starts (held, another one released ahead).
    expect(plateCheckHoldBlock({ ...ctx, queue: ready([held(1, 1)]) }, 'keep', 1)).toBe('not_next');
    const ahead = held(2, 1, { on_hold: false });
    expect(
      plateCheckHoldBlock({ ...ctx, queue: ready([ahead, { ...released, queue_position: 2 }]) }, 'keep', 1),
    ).toBe('not_next');
  });

  it('offer “Print failed” in the plate check after a print of the queue only, as the gate does', () => {
    const last = { id: 5, status: 'COMPLETED', queue_position: null };
    expect(
      plateCheckHolds(ready([], { plate: { state: 'occupied', last_job_id: 5 }, jobs: [last] })),
    ).toEqual({
      clear: true,
      failed: true,
    });
    expect(plateCheckHolds(ready([], { plate: { state: 'occupied', last_job_id: null } }))).toEqual({
      clear: true,
      failed: false,
    });
    expect(plateCheckHolds(null)).toEqual({ clear: true, failed: false });
    // What each hold records: "Plate is clear" good after a completed print, "Print failed" bad.
    expect(plateConfirmOutcome(last, 'clear')).toBe('good');
    expect(plateConfirmOutcome(last, 'failed')).toBe('bad');
  });

  it('word the plate check after a release and the waiting mark in both languages', () => {
    expect((TEXTS.en.plateCheckReleased as (name: string) => string)('bracket')).toBe(
      '“bracket” is released and starts once the plate is clear.',
    );
    expect((TEXTS.de.plateCheckReleased as (name: string) => string)('bracket')).toBe(
      '„bracket“ ist freigegeben und startet, sobald die Platte frei ist.',
    );
    expect(TEXTS.de.plateCheckLater).toBe('Später');
    expect(TEXTS.de.plateWaitsCard).toBe('Wartet auf die Platte: oben „Platte ist frei“ halten');
    // The card names the hold of the gate by its own label.
    expect(TEXTS.en.plateWaitsCard).toContain(`“${TEXTS.en.plateClearBtn}”`);
    expect(TEXTS.de.plateWaitsCard).toContain(`„${TEXTS.de.plateClearBtn}“`);
  });

  it('say why a release would wait: the queue’s reason, the live snapshot, a released job ahead', () => {
    const job = held(2, 2);
    const wait = (reason: string) => ({ startsNow: false, reason });

    for (const reason of [
      'plate_occupied',
      'plate_unknown',
      'printer_busy',
      'printer_offline',
      'job_active',
      'reports_awaited',
    ]) {
      const queue = ready([job], { decision: { action: 'wait', reason } });
      expect(startOutlook(job, queue, snapshot()), reason).toEqual(wait(reason));
      expect(releaseAction(job, startOutlook(job, queue, snapshot()))).toBe('release');
    }
    expect(startOutlook(job, ready([job]), snapshot({ connection: { reachable: false } }))).toEqual(
      wait('printer_offline'),
    );
    expect(startOutlook(job, ready([job]), null)).toEqual(wait('printer_offline'));
    for (const state of ['preparing', 'printing', 'paused', 'unknown']) {
      expect(startOutlook(job, ready([job]), snapshot({ state })), state).toEqual(wait('printer_busy'));
    }
    expect(startOutlook(job, ready([job], { plate: { state: 'occupied' } }), snapshot())).toEqual(
      wait('plate_occupied'),
    );
    expect(startOutlook(job, ready([job], { plate: { state: 'unknown' } }), snapshot())).toEqual(
      wait('plate_unknown'),
    );
    expect(
      startOutlook(job, ready([job, { id: 7, status: 'PRINTING', queue_position: null }]), snapshot()),
    ).toEqual(wait('job_active'));

    // A released job ahead starts first; one behind does not (releasing this one puts it first).
    const ahead = held(1, 1, { on_hold: false });
    expect(startOutlook(job, ready([ahead, job]), snapshot())).toEqual(wait('other_job_next'));
    const behind = held(3, 3, { on_hold: false });
    expect(startOutlook(job, ready([job, behind]), snapshot()).startsNow).toBe(true);
    // The queue already starting another job.
    expect(startOutlook(job, ready([job], { decision: { action: 'start', job_id: 9 } }), snapshot())).toEqual(
      wait('other_job_next'),
    );
  });

  it('never promise a start while the printer reports no USB stick', () => {
    const wait = { startsNow: false, reason: 'usb_stick_missing' };
    const noStick = snapshot({ usb_stick: false });
    // A job on hold: the release wording, and the line why it will not start.
    const job = held(1, 1);
    expect(startOutlook(job, ready([job]), noStick)).toEqual(wait);
    expect(releaseAction(job, startOutlook(job, ready([job]), noStick))).toBe('release');
    expect(cardAction(job, startOutlook(job, ready([job]), noStick))).toBe('release');
    expect((TEXTS.de.startWaits as Record<string, string>).usb_stick_missing).toBe(
      'Wartet: kein USB-Stick im Drucker',
    );
    // An already released job is not the one that "starts next" either.
    const released = held(2, 1, { on_hold: false });
    expect(startOutlook(released, ready([released]), noStick)).toEqual(wait);
    expect(releaseAction(released, startOutlook(released, ready([released]), noStick))).toBeNull();
    // A stick the printer has not reported yet (`null`) is left to the start's own pre-flight.
    expect(startOutlook(job, ready([job]), snapshot({ usb_stick: null })).startsNow).toBe(true);
    expect(startOutlook(job, ready([job]), snapshot({ usb_stick: true })).startsNow).toBe(true);
    // Printer offline or busy still say so first.
    expect(startOutlook(job, ready([job]), snapshot({ usb_stick: false, state: 'printing' })).reason).toBe(
      'printer_busy',
    );
  });

  it('offer the release button on the card only for a passed job on hold, and the details with warnings', () => {
    const outlook = { startsNow: true, reason: null };
    const later = { startsNow: false, reason: 'plate_occupied' as const };
    expect(cardAction(held(1, 1), outlook)).toBe('start');
    expect(cardAction(held(1, 1), later)).toBe('release');
    const warned = held(1, 1, {
      preflight_result: {
        status: 'passed',
        blockers: [],
        warnings: [{ code: 'low_filament', message: 'Low' }],
      },
    });
    expect(preflightWarnings(warned)).toHaveLength(1);
    expect(cardAction(warned, outlook)).toBe('review');
    expect(releaseAction(warned, outlook)).toBe('start');
    for (const job of [
      held(1, 1, { on_hold: false }),
      held(1, 1, { preflight: 'blocked' }),
      held(1, 1, { preflight: 'pending' }),
      held(1, 1, { status: 'COMPLETED' }),
    ]) {
      expect(cardAction(job, outlook)).toBeNull();
      expect(releaseAction(job, outlook)).toBeNull();
    }
    expect(cardAction(null, outlook)).toBeNull();
    expect(preflightWarnings(held(1, 1, { preflight_result: null }))).toEqual([]);
  });

  it('move a job up or down except at the ends of the queue', () => {
    const jobs = [held(1, 1), held(2, 2), held(3, 3), { id: 4, status: 'COMPLETED', queue_position: null }];
    const queue = ready(jobs);
    expect(moveOptions(jobs[0], queue)).toEqual({ up: false, down: true });
    expect(moveOptions(jobs[1], queue)).toEqual({ up: true, down: true });
    expect(moveOptions(jobs[2], queue)).toEqual({ up: true, down: false });
    expect(moveOptions(jobs[3], queue)).toEqual({ up: false, down: false });
    expect(moveOptions(held(1, 1), ready([held(1, 1)]))).toEqual({ up: false, down: false });
  });

  it('word why the bridge put a job back on hold, and why a job failed, also for reasons added later', () => {
    const t = TEXTS.en;
    expect(holdReasonText('mapping_changed', t)).toBe('Back on hold: the filaments now map to other slots');
    expect(holdReasonText('mapping_changed', t, true)).toContain('Check and release again.');
    expect(holdReasonText('printer_was_cold', t)).toBe('Back on hold: the start did not go through');
    expect(holdReasonText('printer_was_cold', TEXTS.de, true)).toBe(
      'Wieder zurückgehalten: Der Start hat nicht geklappt. Es wurde nichts gestartet.',
    );
    expect(holdReasonText(null, t)).toBeNull();
    expect(holdReasonText('__proto__', t)).toBe('Back on hold: the start did not go through');
    expect(failureReasonText('start_timeout', TEXTS.de)).toBe('Drucker hat den Start nicht bestätigt');
    expect(failureReasonText('nozzle_clog', t)).toBe('Ended without a finished print');
    expect(failureReasonText(null, t)).toBeNull();
  });

  it('list the latest ended jobs first, at most 20', () => {
    const ended = Array.from({ length: 25 }, (_, i) => ({
      id: i + 1,
      status: ['COMPLETED', 'FAILED', 'CANCELLED'][i % 3] as string,
      queue_position: null,
      finished_at: `2026-12-${String(1 + i).padStart(2, '0')}T10:00:00Z`,
    }));
    const queue = { jobs: [held(30, 1), { id: 31, status: 'PRINTING' }, ...ended] };
    const history = selectHistoryJobs(queue);
    expect(HISTORY_LIMIT).toBe(20);
    expect(history).toHaveLength(20);
    expect(history[0]?.id).toBe(25);
    expect(history.every((job) => ['COMPLETED', 'FAILED', 'CANCELLED'].includes(job.status))).toBe(true);
    // Without an end time the change time counts, then the id.
    expect(
      selectHistoryJobs({
        jobs: [
          { id: 1, status: 'CANCELLED', finished_at: null, updated_at: '2026-12-18T09:00:00Z' },
          { id: 2, status: 'COMPLETED', finished_at: '2026-12-18T08:00:00Z' },
          { id: 3, status: 'FAILED', finished_at: '2026-12-18T08:00:00Z' },
        ],
      }).map((job) => job.id),
    ).toEqual([1, 3, 2]);
    expect(selectHistoryJobs(null)).toEqual([]);
  });

  it('tell a blocked release, a changed mapping, a job that is gone and any other error apart', () => {
    const blockedDetails = {
      status: 409,
      message: 'A job can only be released once its pre-flight check has passed.',
      details: [
        { path: 'preflight.plate_type_mismatch', message: 'The file needs a Textured PEI Plate.' },
        { path: 'other', message: 'not a blocker' },
      ],
    };
    expect(releaseRefusal(blockedDetails, held(1, 1, { preflight: 'blocked' }))).toEqual({
      kind: 'blocked',
      message: blockedDetails.message,
      blockers: ['The file needs a Textured PEI Plate.'],
    });
    // Without details the fresh result of the job names the blockers.
    expect(
      releaseRefusal(
        { status: 409, message: 'Refused.' },
        held(1, 1, {
          preflight: 'blocked',
          preflight_result: { status: 'blocked', blockers: [{ code: 'no_stick', message: 'No USB stick.' }] },
        }),
      ),
    ).toEqual({ kind: 'blocked', message: 'Refused.', blockers: ['No USB stick.'] });
    expect(releaseRefusal({ status: 409, message: 'Mapping changed.' }, held(1, 1))).toEqual({
      kind: 'mapping_changed',
      message: 'Mapping changed.',
      blockers: [],
    });
    expect(releaseRefusal({ status: 409, message: 'Gone.' }, held(1, 1, { status: 'UPLOADING' })).kind).toBe(
      'gone',
    );
    expect(releaseRefusal({ status: 404, message: 'Not found.' }, null).kind).toBe('gone');
    expect(releaseRefusal({ status: 504, message: 'Timeout.' }, held(1, 1))).toEqual({
      kind: 'error',
      message: 'Timeout.',
      blockers: [],
    });
    expect(releaseRefusal({ status: 0, message: null }, held(1, 1))).toEqual({
      kind: 'error',
      message: null,
      blockers: [],
    });
  });

  it('keep a refusal note only while the job’s pre-flight says the same', () => {
    const blocked = held(1, 1, {
      preflight: 'blocked',
      preflight_result: { status: 'blocked', blockers: [{ code: 'plate_type_mismatch' }], warnings: [] },
    });
    const key = preflightKey(blocked);
    // The same result read again (another check time, another wording) keeps it.
    expect(
      preflightKey({
        ...blocked,
        preflight_result: {
          status: 'blocked',
          checked_at: '2026-12-18T10:00:00Z',
          blockers: [{ code: 'plate_type_mismatch', message: 'Andere Platte.' }],
          warnings: [],
        },
      }),
    ).toBe(key);
    // Another result, another blocker or another mapping clears it.
    expect(preflightKey(held(1, 1))).not.toBe(key);
    expect(
      preflightKey({
        ...blocked,
        preflight_result: { status: 'blocked', blockers: [{ code: 'usb_stick_missing' }], warnings: [] },
      }),
    ).not.toBe(key);
    const mapped = (ams: number[]) =>
      preflightKey(
        held(1, 1, {
          preflight_result: { status: 'passed', blockers: [], warnings: [], print_mapping: { ams } },
        }),
      );
    expect(mapped([0, 1])).not.toBe(mapped([0, 2]));
    expect(preflightKey(null)).toBe(preflightKey(undefined));
  });

  it('read the queue again when a spool goes in, out or changes, or the plate type or nozzle, not on other reports', () => {
    const tray = (slot: number, extra: Record<string, unknown> = {}) => ({
      slot,
      present: true,
      material: 'PLA',
      color_hex: '#FFFFFF',
      filament_id: 'GFA00',
      remain_percent: 80,
      in_use: false,
      ...extra,
    });
    const snap = (trays: unknown[], external: unknown = null) => ({
      ams: [{ id: 0, humidity_percent: 20, trays }],
      external_spool: external,
    });
    const key = recheckKey(snap([tray(0), tray(1)]));
    // Order, fill level, feeding and humidity do not count.
    expect(recheckKey(snap([tray(1, { remain_percent: 10, in_use: true }), tray(0)]))).toBe(key);
    // A spool out, another colour, material or filament id, or the external spool does.
    expect(recheckKey(snap([tray(0), tray(1, { present: false })]))).not.toBe(key);
    expect(recheckKey(snap([tray(0), tray(1, { color_hex: '#0000FF' })]))).not.toBe(key);
    expect(recheckKey(snap([tray(0), tray(1, { material: 'PETG' })]))).not.toBe(key);
    expect(recheckKey(snap([tray(0), tray(1, { filament_id: 'GFG00' })]))).not.toBe(key);
    expect(recheckKey(snap([tray(0), tray(1)], { present: true, material: 'TPU' }))).not.toBe(key);
    expect(
      recheckKey({ ...snap([tray(0), tray(1)]), plate: { type: 'cool_plate', state: 'clear' } }),
    ).not.toBe(key);
    expect(recheckKey({ ...snap([tray(0), tray(1)]), nozzle_diameter: 0.6 })).not.toBe(key);
    // The kind of nozzle, standard or high flow, is one too: a job for the other kind is blocked.
    expect(recheckKey({ ...snap([tray(0), tray(1)]), nozzle_flow: 'high_flow' })).not.toBe(key);
    // The plate's state is not an input of the re-check.
    expect(recheckKey({ ...snap([tray(0), tray(1)]), plate: { state: 'occupied' } })).toBe(key);
    expect(recheckKey(null)).toBe(recheckKey({}));
  });
});

describe('the taps after a layout change and a job action that never answers', () => {
  it('swallow taps for 0.4 s after the layout changed, never shortening a running window', () => {
    expect(TAP_ABSORB_MS).toBe(400);
    expect(absorbUntil(0, 1_000)).toBe(1_400);
    // A second change inside the window extends it; an earlier end is kept when a shorter window starts.
    expect(absorbUntil(1_400, 1_200)).toBe(1_600);
    expect(absorbUntil(1_600, 1_300, 100)).toBe(1_600);
    expect(absorbUntil(Number.NaN, 1_000, -5)).toBe(1_000);
  });

  it('keep a pointer the shield took swallowed until its click, also after the window ended', () => {
    const guard = createTapGuard();
    // Soenke's 350 ms tap: down on the shield, the shield ends, the lift's click is hit-tested on a card.
    guard.pointerDown(7, true);
    guard.pointerUp(7, 557);
    expect(guard.click(7, 557)).toBe(true);
    // A pointer clicks once: the next click of the same id is not swallowed.
    expect(guard.click(7, 600)).toBe(false);
    // A tap the shield did not take acts.
    guard.pointerDown(8);
    guard.pointerUp(8, 900);
    expect(guard.click(8, 900)).toBe(false);
    // Down on the shield and lifted long before a click: forgotten after CLICK_AFTER_UP_MS.
    guard.pointerDown(9, true);
    guard.pointerUp(9, 1_000);
    expect(guard.click(9, 1_000 + CLICK_AFTER_UP_MS + 1)).toBe(false);
    // A cancelled pointer (a scroll) never clicks; nothing is kept for it.
    guard.pointerDown(10, true);
    guard.pointerCancel(10);
    expect(guard.swallowedIds()).toEqual([]);
  });

  it('forget a lifted pointer whose click can no longer come at the next press', () => {
    const guard = createTapGuard();
    // A finger on the shield that moved and never clicked, and one that lifted a moment ago.
    guard.pointerDown(5, true, 0);
    guard.pointerUp(5, 100);
    guard.pointerDown(6, true, 200);
    guard.pointerUp(6, 400);
    // A finger still down on the shield stays, whenever it went down.
    guard.pointerDown(11, true, 300);
    expect(guard.swallowedIds()).toEqual([5, 6, 11]);
    guard.pointerDown(12, false, 100 + CLICK_AFTER_UP_MS + 1);
    expect(guard.swallowedIds()).toEqual([6, 11]);
    // Its click, if it still came, would not be swallowed anyway.
    expect(guard.click(5, 100 + CLICK_AFTER_UP_MS + 2)).toBe(false);
    // Without a time nothing is pruned (the tests above).
    guard.pointerDown(13, false);
    expect(guard.swallowedIds()).toEqual([6, 11]);
  });

  it('swallow the click of a finger that was down while the layout changed under it', () => {
    const guard = createTapGuard();
    // A finger on Start in the details; the sheet closes before it lifts.
    guard.pointerDown(3);
    guard.layoutChanged();
    guard.pointerUp(3, 100);
    expect(guard.click(3, 101)).toBe(true);
    // A tap that ended before the change (the one that caused it) is not touched.
    guard.pointerDown(4);
    guard.pointerUp(4, 200);
    guard.layoutChanged();
    expect(guard.click(4, 201)).toBe(false);
    // A mouse reuses its id: a new press the shield did not take clicks again.
    guard.pointerDown(1, true);
    guard.pointerUp(1, 300);
    guard.pointerDown(1);
    guard.pointerUp(1, 900);
    expect(guard.click(1, 900)).toBe(false);
    expect(guard.swallowedIds()).toEqual([]);
  });

  it('count a closed sheet, a switched view or a gone gate as a layout change, not new content', () => {
    const details = layoutKey({ top: 'top-plate', sheets: ['modal-job'], jobId: 2, jobView: 'details' });
    expect(layoutChanged(null, details)).toBe(false);
    expect(layoutChanged(details, details)).toBe(false);
    // The same parts in another order are the same layout.
    expect(layoutKey({ sheets: ['modal-job', 'modal-slot'] })).toBe(
      layoutKey({ sheets: ['modal-slot', 'modal-job'] }),
    );
    for (const next of [
      layoutKey({ top: 'top-plate' }), // the details closed after a start
      layoutKey({ top: 'top-plate', sheets: ['modal-job'], jobId: 2, jobView: 'confirm-delete' }), // the confirm
      layoutKey({ top: 'top-plate', sheets: ['modal-job'], jobId: 1, jobView: 'details' }), // another job
      layoutKey({ top: 'top-idle', sheets: ['modal-job'], jobId: 2, jobView: 'details' }), // the gate went away
      layoutKey({ top: 'top-plate', sheets: ['modal-job'], jobId: 2, jobView: 'details', view: 'history' }),
    ]) {
      expect(layoutChanged(details, next), next).toBe(true);
    }
  });

  it('count the link sheet turning from "Write again" to the write that waits as a layout change', () => {
    // A failed write offers Done and Write again; Write again turns the sheet to the write that waits for the tag,
    // whose Cancel stands full-width where Write again was: the second tap of a double tap must not cancel it.
    const failed = layoutKey({
      sheets: ['modal-tag'],
      tagView: 'write_failed:mt-work-hint,btn-tag-work-back,btn-tag-work-main',
    });
    const waiting = layoutKey({ sheets: ['modal-tag'], tagView: 'writing:mt-work-hint,btn-tag-work-back' });
    const writing = layoutKey({ sheets: ['modal-tag'], tagView: 'writing:' });
    const list = layoutKey({ sheets: ['modal-tag'], tagView: 'list:mt-view-list' });
    expect(layoutChanged(failed, waiting)).toBe(true);
    // The bridge writes the tag: Cancel goes.
    expect(layoutChanged(waiting, writing)).toBe(true);
    expect(layoutChanged(list, layoutKey({ sheets: ['modal-tag'], tagView: 'linking:' }))).toBe(true);
    expect(layoutChanged(waiting, waiting)).toBe(false);
  });

  it('let an answer change only the details of its own job, and none once it was given up', () => {
    const run = { id: 2, action: 'start' };
    expect(jobAnswerTarget(run, run, 2)).toBe('details');
    // A card's action with no details open opens them for a failure.
    expect(jobAnswerTarget(run, run, null)).toBe('details');
    // Another job's details are open: the banner.
    expect(jobAnswerTarget(run, run, 1)).toBe('banner');
    // Given up by closing the details, or another action under way since: nowhere.
    expect(jobAnswerTarget(run, null, null)).toBe('ignore');
    expect(jobAnswerTarget(run, { id: 2, action: 'start' }, 2)).toBe('ignore');
    expect(jobAnswerTarget(null, null, null)).toBe('ignore');
  });

  it('give up waiting after 15 s and say so, and keep the bridge’s own refusal otherwise', () => {
    expect(JOB_ACTION_TIMEOUT_MS).toBe(15_000);
    const refused = { status: 409, apiMessage: 'Refused.', details: [{ path: 'preflight.x', message: 'X' }] };
    expect(jobActionFailure(refused, false, TEXTS.en)).toEqual({
      status: 409,
      message: 'Refused.',
      details: refused.details,
      job: null,
    });
    // Timed out: whatever the aborted request threw, the time-out text.
    expect(jobActionFailure(refused, true, TEXTS.de)).toEqual({
      status: 0,
      message:
        'Die Bridge hat nicht innerhalb von 15 s geantwortet. Vielleicht führt sie die Aktion noch aus.',
      details: null,
      job: null,
    });
    expect(jobActionFailure(new Error('network'), false, TEXTS.en)).toEqual({
      status: 0,
      message: null,
      details: null,
      job: null,
    });
    // A time-out of a release reads as an error with "Try again", never as a refusal.
    const answer = jobActionFailure(null, true, TEXTS.en);
    expect(
      releaseRefusal({ status: answer.status, message: answer.message }, { id: 1, status: 'QUEUED' }).kind,
    ).toBe('error');
  });
});

describe('the spools in the slots (AP-33)', () => {
  const t = TEXTS.en as Parameters<typeof slotCode>[2];
  const spool = (id: number, name: string, material: string | null, extra: Partial<PanelSpool> = {}) =>
    ({
      id,
      name,
      material,
      color_hex: '#112233',
      maker: 'Maker',
      quantity_g: 500,
      nominal_weight_g: 1000,
      bambu_tray_uuid: null,
      filament_id: 'GFL99',
      ...extra,
    }) as PanelSpool;
  const slot = (extra: Partial<PanelSlot> = {}): PanelSlot => ({
    ams_id: 0,
    tray_id: 1,
    external: false,
    present: true,
    state: TRAY_READY,
    in_use: false,
    reported: { tray_type: 'PETG', bambu: false, tray_uuid: null, cali_idx: -1 },
    assignment: null,
    spool: null,
    unknown_bambu_spool: false,
    ...extra,
  });
  const ready = { slotsAvailable: true, reachable: true, appConfigured: true };

  it('match the bridge: the external holder, the ready state and every release reason (and `replaced`)', () => {
    expect(EXTERNAL_AMS_ID).toBe(BRIDGE_EXTERNAL_AMS_ID);
    expect(EXTERNAL_TRAY_ID).toBe(BRIDGE_EXTERNAL_TRAY_ID);
    expect(TRAY_READY).toBe(BRIDGE_TRAY_READY);
    expect(TRAY_READY_UNSET).toBe(BRIDGE_TRAY_READY_UNSET);
    for (const lang of ['en', 'de'] as const) {
      const texts = TEXTS[lang];
      for (const reason of [...SLOT_RELEASE_REASONS, 'replaced']) {
        expect(Object.keys(texts.releaseReasons as object), `${lang} ${reason}`).toContain(reason);
      }
      expect(Object.keys(texts.kReasons as object).sort()).toEqual(['ambiguous', 'none']);
    }
    expect(releaseReasonText('removed', t)).toBe('Slot reported empty: assignment removed.');
    expect(releaseReasonText('future_reason', t)).toBe('Assignment removed.');
  });

  it('say that removing the external holder’s assignment resets it at the printer, and how that ended', () => {
    expect(releaseConfirmText(0, 2, 'PETG Black', 'A3', t)).toBe(
      'The bridge forgets PETG Black in A3. Nothing changes at the printer.',
    );
    expect(releaseConfirmText(255, 254, 'PLA Red', 'Ext', t)).toContain('resets the holder at the printer');
    expect(releaseConfirmText(255, 254, 'PLA Red', 'Ext', TEXTS.de)).toContain(
      'setzt den Halter am Drucker auf leer zurück',
    );
    for (const status of ['cleared', 'already_empty', undefined]) {
      expect(releaseDoneText({ printer_reset: status ? { status, at: null } : null }, t)).toBe(
        'Assignment removed.',
      );
    }
    expect(releaseDoneText(null, t)).toBe('Assignment removed.');
    expect(releaseDoneText({ printer_reset: { status: 'not_confirmed', at: null } }, t)).toContain(
      'still shows the filament',
    );
    expect(releaseDoneText({ printer_reset: { status: 'not_sent', at: null } }, TEXTS.de)).toContain(
      'nicht erreichbar',
    );
    // "Clear holder" without an assignment.
    expect(releaseDoneText({ printer_reset: { status: 'cleared', at: null } }, t, true)).toBe(
      'External holder cleared.',
    );
    expect(releaseDoneText({ printer_reset: { status: 'already_empty', at: null } }, TEXTS.de, true)).toBe(
      'Externer Halter geleert.',
    );
    expect(releaseDoneText({ printer_reset: { status: 'not_confirmed', at: null } }, t, true)).toContain(
      'still shows the filament',
    );
  });

  it('find a slot, name it and normalise materials as the bridge writes them', () => {
    const slots = [slot(), slot({ ams_id: 255, tray_id: 254, external: true })];
    expect(findSlot(slots, 0, 1)).toBe(slots[0]);
    expect(findSlot(slots, 0, 2)).toBeNull();
    expect(findSlot(null, 0, 1)).toBeNull();
    expect(slotCode(0, 1, t)).toBe('A2');
    expect(slotCode(255, 254, t)).toBe('Ext');
    expect(normalMaterial(' pla-cf ')).toBe('PLA-CF');
    expect(materialFamily('PLA-CF')).toBe('PLA');
    expect(materialFamily('PA6-CF')).toBe('PA');
    expect(materialFamily(null)).toBe('');
  });

  it('show the fill level from quantity and nominal weight, low at 20 %', () => {
    expect(spoolFill({ quantity_g: 800, nominal_weight_g: 1000 }, 'de')).toEqual({
      grams: '800 g',
      total: '1.000 g',
      percent: 80,
      low: false,
    });
    expect(spoolFill({ quantity_g: 200, nominal_weight_g: 1000 }, 'en')?.low).toBe(true);
    expect(LOW_FILL_PERCENT).toBe(20);
    expect(spoolFill({ quantity_g: 1200, nominal_weight_g: 1000 }, 'en')?.percent).toBe(100);
    expect(spoolFill({ quantity_g: 300, nominal_weight_g: null }, 'en')).toEqual({
      grams: '300 g',
      total: null,
      percent: null,
      low: false,
    });
    expect(spoolFill(null, 'en')).toBeNull();
  });

  it('name what a spool lacks for writing a slot', () => {
    expect(spoolMissing(spool(1, 'ok', 'PLA'))).toEqual([]);
    expect(spoolMissing(spool(1, 'bare', ' ', { filament_id: null, color_hex: null }))).toEqual([
      'material',
      'filament_id',
      'color',
    ]);
    expect(spoolMissing(spool(1, 'short colour', 'PLA', { color_hex: '#FFF' }))).toEqual(['color']);
  });

  describe('offer the actions the bridge allows', () => {
    it('assigns a ready AMS slot and releases an assigned one', () => {
      expect(slotActions(slot(), ready)).toEqual({
        primary: 'assign',
        enabled: true,
        reason: null,
        release: false,
        clear: false,
      });
      const assigned = slot({ assignment: { spool_id: 2, source: 'manual', cali_idx: 1 } });
      expect(slotActions(assigned, ready).release).toBe(true);
    });

    it.each([
      ['the slot feeding the printer', { in_use: true }, 'in_use'],
      ['an empty slot', { present: false, state: 10 }, 'empty'],
      ['a slot the AMS still reads', { state: 5 }, 'reading'],
      [
        'a ready slot without tag fields',
        { reported: { tray_type: 'PLA', bambu: null, tray_uuid: null, cali_idx: -1 } },
        'reading',
      ],
      ['a slot the printer does not report', { reported: null }, 'not_reported'],
    ] as const)('refuses %s', (_name, change, reason) => {
      expect(slotActions(slot(change as Partial<PanelSlot>), ready)).toMatchObject({
        enabled: false,
        reason,
      });
    });

    it('offers a slot read without a tag that has no filament set (state 9), and its feeder actions', () => {
      const reported = { tray_type: null, bambu: false, tray_uuid: null, cali_idx: null };
      const unset = slot({ state: 9, reported } as Partial<PanelSlot>);
      expect(slotActions(unset, ready)).toMatchObject({ primary: 'assign', enabled: true, reason: null });
      expect(slotFeederActions(unset, { ...ready, printing: false, extruderLoaded: false })).toMatchObject({
        check: { enabled: true },
        reread: { enabled: true },
      });
      const early = slot({ state: 9, reported: { ...reported, bambu: null } } as Partial<PanelSlot>);
      expect(slotActions(early, ready)).toMatchObject({ enabled: false, reason: 'reading' });
    });

    it('refuses without the printer, the app access or the slot assignment, but still releases', () => {
      const assigned = slot({ assignment: { spool_id: 2, source: 'manual', cali_idx: 1 } });
      expect(slotActions(assigned, { ...ready, reachable: false })).toEqual({
        primary: 'assign',
        enabled: false,
        reason: 'printer_offline',
        release: true,
        clear: false,
      });
      expect(slotActions(slot(), { ...ready, appConfigured: false }).reason).toBe('app_off');
      expect(slotActions(slot(), { ...ready, appConfigured: null }).enabled).toBe(true);
      expect(slotActions(slot(), { ...ready, slotsAvailable: false })).toMatchObject({
        enabled: false,
        reason: 'slots_off',
      });
      expect(slotActions(null, ready).primary).toBeNull();
    });

    it('offers "Clear holder" while the external holder reports a material without an assignment, else "Remove"', () => {
      const external = slot({ ams_id: 255, tray_id: 254, external: true, present: null, state: null });
      expect(holderShowsFilament(external)).toBe(true);
      expect(slotActions(external, ready)).toMatchObject({ release: true, clear: true });
      const assigned = { ...external, assignment: { spool_id: 2, source: 'manual', cali_idx: 1 } };
      // With an assignment: "Remove assignment", as on an AMS slot (the confirmation says the holder is reset too).
      expect(slotActions(assigned, ready)).toMatchObject({ release: true, clear: false });
      // Without the printer too: the bridge says why it cannot (and forgets an assignment all the same).
      expect(slotActions(external, { ...ready, reachable: false })).toMatchObject({
        release: true,
        clear: true,
      });
      const empty = {
        ...external,
        reported: { tray_type: null, bambu: null, tray_uuid: null, cali_idx: null },
      };
      expect(holderShowsFilament(empty)).toBe(false);
      // A filament ID alone counts, as the bridge's own rule for an empty holder.
      const idOnly = {
        ...external,
        reported: { tray_type: null, tray_info_idx: 'GFL99', bambu: null, tray_uuid: null, cali_idx: null },
      };
      expect(holderShowsFilament(idOnly)).toBe(true);
      expect(slotActions(idOnly, ready)).toMatchObject({ release: true, clear: true });
      expect(slotActions(empty, ready)).toMatchObject({ release: false, clear: false });
      expect(slotActions({ ...empty, assignment: assigned.assignment }, ready)).toMatchObject({
        release: true,
        clear: false,
      });
      expect(slotActions({ ...external, reported: null }, ready)).toMatchObject({
        release: false,
        clear: false,
      });
      // An AMS slot reports its spool by itself: never "Clear holder".
      expect(holderShowsFilament(slot())).toBe(false);
    });

    it('treats the external holder without sensor checks, but not while it feeds', () => {
      const external = slot({ ams_id: 255, tray_id: 254, external: true, present: null, state: null });
      expect(slotActions(external, ready).enabled).toBe(true);
      expect(slotActions({ ...external, in_use: true }, ready).reason).toBe('in_use');
    });

    it('links an unknown Bambu spool (even without the printer) and offers nothing for a known one', () => {
      const bambu = { tray_type: 'PLA', bambu: true, tray_uuid: 'AB'.repeat(16), cali_idx: -1 };
      const unknown = slot({ reported: bambu, unknown_bambu_spool: true });
      expect(slotActions(unknown, ready)).toMatchObject({ primary: 'link', enabled: true });
      expect(slotActions(unknown, { ...ready, reachable: false }).enabled).toBe(true);
      expect(slotActions(unknown, { ...ready, appConfigured: false }).reason).toBe('app_off');
      const known = slot({
        reported: bambu,
        in_use: true,
        assignment: { spool_id: 1, source: 'bambu', cali_idx: null },
      });
      expect(slotActions(known, ready)).toEqual({
        primary: null,
        enabled: false,
        reason: null,
        release: true,
        clear: false,
      });
      // Not yet assigned by the watcher: the bridge takes only the spool with the slot's ID, never writes it.
      expect(slotActions(slot({ reported: bambu, in_use: true }), ready)).toMatchObject({
        primary: 'assign',
        enabled: true,
      });
      // Not read since it went in: its spool ID may be the spool before, the bridge refuses until a re-read.
      expect(slotActions(slot({ reported: bambu, unverified: true }), ready)).toMatchObject({
        primary: 'assign',
        enabled: false,
        reason: 'unverified',
      });
    });
  });

  describe('offer the feed check and the re-read as the bridge allows them', () => {
    const idle = { ...ready, printing: false, extruderLoaded: false };

    it('reads the print and the loaded extruder from the snapshot', () => {
      expect(printActive({ state: 'paused' })).toBe(true);
      expect(printActive({ state: 'failed' })).toBe(false);
      expect(printActive(null)).toBe(false);
      expect(extruderLoaded({ ams: [{ trays: [{ in_use: false }, { in_use: true }] }] })).toBe(true);
      expect(
        extruderLoaded({ ams: [{ trays: [{ in_use: false }] }], external_spool: { in_use: true } }),
      ).toBe(true);
      expect(extruderLoaded({ ams: [], external_spool: null })).toBe(false);
      expect(extruderLoaded(undefined)).toBe(false);
    });

    it('offers both for a ready AMS slot, never for the external holder', () => {
      expect(slotFeederActions(slot(), idle)).toEqual({
        offered: true,
        check: { enabled: true, reason: null },
        reread: { enabled: true, reason: null },
      });
      const external = slot({ ams_id: 255, tray_id: 254, external: true, present: null, state: null });
      expect(slotFeederActions(external, idle).offered).toBe(false);
      // A list that is not the printer's now: no feed check, no re-read; waiting for the AMS is no offline printer.
      const awaiting = { ...idle, slotsFresh: false, slotsStaleReason: 'awaiting_slots' };
      expect(slotFeederActions(slot(), awaiting)).toMatchObject({
        check: { enabled: false, reason: 'awaiting_slots' },
        reread: { enabled: false, reason: 'awaiting_slots' },
      });
      const silent = { ...idle, slotsFresh: false, slotsStaleReason: 'printer_silent' };
      expect(slotFeederActions(slot(), silent).check.reason).toBe('slots_stale');
      expect(slotFeederActions(slot(), { ...silent, reachable: false }).check.reason).toBe('printer_offline');
      // Putting a spool in waits too; linking (the app's side) and removing an assignment do not.
      expect(slotActions(slot(), awaiting)).toMatchObject({
        primary: 'assign',
        enabled: false,
        reason: 'awaiting_slots',
      });
      const unknownBambu = slot({
        reported: { tray_type: 'PLA', bambu: true, tray_uuid: 'U1', cali_idx: -1 },
        unknown_bambu_spool: true,
      });
      expect(slotActions(unknownBambu, awaiting)).toMatchObject({ primary: 'link', enabled: true });
      const assigned = slot({ assignment: { spool_id: 2, source: 'manual', cali_idx: 1 } });
      expect(slotActions(assigned, silent).release).toBe(true);
      expect(slotFeederActions(null, idle).offered).toBe(false);
    });

    it.each([
      ['without the slot assignment', {}, { slotsAvailable: false }, 'slots_off', 'slots_off'],
      ['without the printer', {}, { reachable: false }, 'printer_offline', 'printer_offline'],
      ['a slot the printer does not report', { reported: null }, {}, 'not_reported', 'not_reported'],
      ['during a print', {}, { printing: true }, 'printing', 'printing'],
      ['an empty slot', { present: false, state: 10 }, {}, 'empty', 'empty'],
      ['the loaded slot', { in_use: true, state: 27 }, { extruderLoaded: true }, 'in_use', 'in_use'],
      ['another slot while one is loaded', {}, { extruderLoaded: true }, null, 'extruder_loaded'],
      ['a slot the AMS still reads', { state: 5 }, {}, 'reading', 'reading'],
    ] as const)('refuses %s', (_name, change, ctx, check, reread) => {
      const actions = slotFeederActions(slot(change as Partial<PanelSlot>), { ...idle, ...ctx });
      expect([actions.check.reason, actions.reread.reason]).toEqual([check, reread]);
      expect([actions.check.enabled, actions.reread.enabled]).toEqual([check === null, reread === null]);
    });

    it('shows one reason: the main action’s first, then the re-read’s, then the feed check’s', () => {
      const loaded = { ...idle, extruderLoaded: true };
      const feeder = slotFeederActions(slot(), loaded);
      expect(slotReasonText(slotActions(slot(), loaded), feeder, t)).toBe(
        'Filament loaded. Unload it to re-read the tag.',
      );
      const offline = { ...idle, reachable: false };
      expect(slotReasonText(slotActions(slot(), offline), slotFeederActions(slot(), offline), t)).toBe(
        'Printer unreachable.',
      );
      expect(slotReasonText(slotActions(slot(), idle), slotFeederActions(slot(), idle), t)).toBeNull();
      const printing = { ...idle, printing: true };
      expect(slotReasonText(slotActions(slot(), printing), slotFeederActions(slot(), printing), t)).toBe(
        'Not while printing.',
      );
    });

    it('counts the elapsed time and words the outcome of a re-read', () => {
      expect(formatElapsed(1_000, 15_900)).toBe('14 s');
      expect(formatElapsed(0, 65_000)).toBe('1:05 min');
      expect(formatElapsed(5_000, 1_000)).toBe('0 s');
      const bambu = { tray_type: 'petg', bambu: true, tray_uuid: 'AB'.repeat(16), remain_percent: 69 };
      expect(rereadOutcome(slot({ reported: bambu }), t, 'en')).toBe('Bambu spool · PETG · 69 % left.');
      expect(rereadOutcome(slot({ reported: { ...bambu, remain_percent: null } }), t, 'en')).toBe(
        'Bambu spool · PETG.',
      );
      expect(rereadOutcome(slot(), t, 'en')).toBe('Third-party spool: no tag. Its settings are kept.');
      expect(rereadOutcome(null, t, 'en')).toBe('AMS has read the slot.');
      const hint = TEXTS.de.progressRereadHint as (elapsed: string) => string;
      expect(hint('3 s')).toBe('Das AMS liest die Spule · 3 s · meist 20 bis 40 s.');
    });
  });

  describe('list the spools of the picker', () => {
    const spools = [
      spool(1, 'PLA White', 'PLA'),
      spool(2, 'PETG Black', 'PETG'),
      spool(3, 'ASA Red', 'ASA', { filament_id: null }),
      spool(4, 'petg Clear', 'petg'),
      spool(5, 'PETG-CF Grey', 'PETG-CF'),
      spool(6, 'Bambu PLA', 'PLA', { bambu_tray_uuid: 'CD'.repeat(16) }),
    ];

    it('puts the reported material first, then its family, then by name; incomplete spools last', () => {
      const slots = [
        slot({ assignment: { spool_id: 2, source: 'manual', cali_idx: 1 } }),
        slot({ tray_id: 3, assignment: { spool_id: 1, source: 'manual', cali_idx: -1 } }),
      ];
      const candidates = spoolCandidates(spools, slots[0], slots, 'assign', t);
      // The Bambu spool (6) is not offered for an AMS slot: the bridge refuses it there by hand.
      expect(candidates.map((c) => c.spool.id)).toEqual([2, 4, 5, 1, 3]);
      expect(candidates.map((c) => c.match)).toEqual([0, 0, 1, 2, 2]);
      expect(candidates[0]).toMatchObject({ current: true, heldBy: null });
      expect(candidates.find((c) => c.spool.id === 1)).toMatchObject({ current: false, heldBy: 'A4' });
      expect(candidates.at(-1)?.missing).toEqual(['filament_id']);
    });

    it('offers only the spool with the Bambu spool ID for a Bambu slot, and unlinked spools for linking', () => {
      const bambu = slot({
        reported: { tray_type: 'PLA', bambu: true, tray_uuid: 'CD'.repeat(16), cali_idx: -1 },
      });
      expect(spoolCandidates(spools, bambu, [], 'assign', t).map((c) => c.spool.id)).toEqual([6]);
      expect(spoolCandidates(spools, bambu, [], 'assign', t)[0]?.missing).toEqual([]);
      const unknown = slot({
        reported: { tray_type: 'PLA', bambu: true, tray_uuid: 'EF'.repeat(16), cali_idx: -1 },
        unknown_bambu_spool: true,
      });
      const linkable = spoolCandidates(spools, unknown, [], 'link', t);
      expect(linkable.map((c) => c.spool.id)).toEqual([1, 3, 2, 4, 5]);
      expect(linkable.every((c) => c.missing.length === 0)).toBe(true);
      const external = slot({ ams_id: 255, tray_id: 254, external: true });
      expect(spoolCandidates(spools, external, [], 'assign', t).map((c) => c.spool.id)).toContain(6);
      expect(spoolCandidates(spools, null, [], 'assign', t)).toEqual([]);
      expect(spoolCandidates(null, unknown, [], 'link', t)).toEqual([]);
    });

    it('builds material chips (reported material and family first) and filters by them', () => {
      const candidates = spoolCandidates(spools, slot(), [], 'assign', t);
      expect(materialChips(candidates, 'petg')).toEqual([
        { material: 'PETG', count: 2 },
        { material: 'PETG-CF', count: 1 },
        { material: 'ASA', count: 1 },
        { material: 'PLA', count: 1 },
      ]);
      expect(filterCandidates(candidates, 'PLA').map((c) => c.spool.id)).toEqual([1]);
      expect(filterCandidates(candidates, null)).toHaveLength(5);
      const unnamed = spoolCandidates([spool(9, 'x', null)], slot(), [], 'assign', t);
      expect(materialChips(unnamed, null)).toEqual([{ material: '', count: 1 }]);
    });
  });

  describe('show a slot', () => {
    const tray = {
      material: 'PETG',
      name: 'Generic PETG',
      color_hex: '#000000FF',
      bambu_spool: false,
      filament_id: 'GFG99',
      remain_percent: 50,
    };

    it('shows the assigned spool with its maker, material, source and grams', () => {
      const view = slotSpoolView(
        slot({
          assignment: { spool_id: 2, source: 'manual', cali_idx: 1 },
          spool: spool(2, 'PETG Black', 'PETG', { color_hex: '#1A1A1A', quantity_g: 930 }),
        }),
        tray,
        t,
        'en',
      );
      expect(view).toMatchObject({
        present: true,
        assigned: true,
        title: 'PETG Black',
        meta: 'Maker · PETG · manual',
        colorHex: '#1A1A1A',
        hints: [],
      });
      expect(view.fill).toMatchObject({ grams: '930 g', percent: 93 });
    });

    it('marks an unassigned loaded slot, an unknown Bambu spool and an unverified slot', () => {
      expect(slotSpoolView(slot(), tray, t, 'en')).toMatchObject({
        assigned: false,
        title: 'Generic PETG',
        fill: null,
        hints: [{ tone: 's-done', text: 'unassigned' }],
      });
      expect(slotSpoolView(slot({ unknown_bambu_spool: true }), tray, t, 'en').hints).toEqual([
        { tone: 's-warn', text: 'new spool' },
      ]);
      expect(
        slotSpoolView(
          slot({
            unverified: true,
            assignment: { spool_id: 2, source: 'manual', cali_idx: 1 },
            spool: spool(2, 'B', 'PETG'),
          }),
          tray,
          t,
          'de',
        ).hints,
      ).toEqual([{ tone: 's-warn', text: 'unverified' }]);
      // Without the slot list (an older bridge): what the printer reports, no hints.
      expect(slotSpoolView(null, tray, t, 'en')).toMatchObject({ title: 'Generic PETG', hints: [] });
    });

    it('shows an empty slot, and the external holder as there while a spool is assigned to it', () => {
      expect(slotSpoolView(slot({ present: false }), { present: false }, t, 'en')).toMatchObject({
        present: false,
        title: 'Empty',
        hints: [],
      });
      const external = slot({
        ams_id: 255,
        tray_id: 254,
        external: true,
        present: null,
        assignment: { spool_id: 2, source: 'manual', cali_idx: -1 },
        spool: spool(2, 'PETG Black', 'PETG'),
      });
      expect(slotSpoolView(external, { present: false }, t, 'en')).toMatchObject({
        present: true,
        title: 'PETG Black',
      });
      // An assignment whose spool left the copy: what the printer reports.
      const orphan = slot({ assignment: { spool_id: 99, source: 'manual', cali_idx: 1 }, spool: null });
      expect(slotSpoolView(orphan, tray, t, 'en')).toMatchObject({
        assigned: true,
        title: 'Generic PETG',
        hints: [],
      });
    });
  });

  it('names the K profile of an assignment', () => {
    const manual = (cali_idx: number | null) => ({ spool_id: 1, source: 'manual', cali_idx });
    expect(kProfileLabel(null, null, t)).toBeNull();
    expect(kProfileLabel({ spool_id: 1, source: 'bambu', cali_idx: null }, null, t)).toBeNull();
    expect(kProfileLabel(manual(null), null, t)).toBe('not selected');
    expect(kProfileLabel(manual(-1), null, t)).toBe('printer default');
    expect(kProfileLabel(manual(1), { cali_idx: 1, name: 'Generic PETG' }, t)).toBe('Generic PETG');
    expect(kProfileLabel(manual(2), { cali_idx: 1, name: 'Generic PETG' }, t)).toBe('profile 2');
  });

  it('describes the K-profile step of an assignment', () => {
    const k = (status: string, extra = {}) => ({
      status,
      cali_idx: 0,
      name: 'Bambu PETG Basic',
      reason: 'matched',
      ...extra,
    });
    expect(kProfileOutcome(k('set'), t)).toEqual({ tone: 'ok', text: 'K profile: Bambu PETG Basic' });
    expect(kProfileOutcome(k('unchanged'), TEXTS.de as typeof t)).toEqual({
      tone: 'ok',
      text: 'K-Profil: Bambu PETG Basic (war gewählt)',
    });
    expect(kProfileOutcome(k('set', { name: null, cali_idx: 3 }), t).text).toBe('K profile: profile 3');
    expect(kProfileOutcome(k('default', { cali_idx: -1, name: null, reason: 'ambiguous' }), t)).toEqual({
      tone: 'muted',
      text: 'K profile: printer default (several profiles fit)',
    });
    expect(kProfileOutcome(k('default', { cali_idx: -1, name: null, reason: null }), t).text).toBe(
      'K profile: printer default',
    );
    expect(kProfileOutcome(k('failed', { cali_idx: null, name: null, reason: null }), t)).toEqual({
      tone: 'warn',
      text: 'K profile could not be selected. The filament values are written.',
    });
    expect(kProfileOutcome(null, t)).toEqual({
      tone: 'muted',
      text: 'Bambu spool: the printer reads its values from the tag.',
    });
  });
});

describe('the panel follow-ups of 2026-12-18', () => {
  it('queue an ended job again only while its file is stored (a bridge without the field: yes)', () => {
    expect(canRequeue({ id: 1, has_file: true })).toBe(true);
    expect(canRequeue({ id: 1, has_file: false })).toBe(false);
    expect(canRequeue({ id: 1 })).toBe(true);
    expect(canRequeue(null)).toBe(true);
    for (const lang of ['en', 'de'] as const) expect(TEXTS[lang].requeueNoFile).toBeTruthy();
  });

  it('show the printer phase as the state word and the stage as its detail, in the page language', () => {
    const at = (state: string, stage: unknown) => ({ state, stage });
    const finishing = {
      code: 66,
      name: 'purifying_chamber_air',
      phase: 'finishing',
      label: 'Kammerluft reinigen',
    };
    expect(phaseView(at('printing', finishing), TEXTS.de)).toEqual({
      phase: 'finishing',
      word: 'fast fertig',
      name: 'Fast fertig',
      detail: 'Kammerluft reinigen',
      figures: false,
    });
    expect(
      phaseView(
        at('preparing', { code: 7, name: 'heating_hotend', phase: 'preparing', label: 'Heating the nozzle' }),
        TEXTS.en,
      ),
    ).toEqual({
      phase: 'preparing',
      word: 'preparing',
      name: 'Preparing',
      detail: 'Heating the nozzle',
      figures: false,
    });
    // The layers: the figures count, the plain stage is no detail.
    expect(
      phaseView(
        at('printing', { code: 0, name: 'printing', phase: 'printing', label: 'Printing' }),
        TEXTS.en,
      ),
    ).toMatchObject({ phase: 'printing', word: 'printing', detail: null, figures: true });
    expect(
      phaseView(
        at('printing', {
          code: 4,
          name: 'changing_filament',
          phase: 'changing_filament',
          label: 'Filament wechseln',
        }),
        TEXTS.de,
      ),
    ).toMatchObject({ word: 'wechselt filament', detail: 'Filament wechseln', figures: true });
    // Paused whatever stage it keeps; an unseen stage, no phase (an older bridge), no stage: the state decides.
    expect(phaseView(at('paused', finishing), TEXTS.en)).toMatchObject({ phase: 'paused', word: 'paused' });
    expect(
      phaseView(
        at('printing', { code: 99, name: 'unknown', phase: 'unknown', label: 'Unknown stage (99)' }),
        TEXTS.en,
      ),
    ).toMatchObject({ phase: 'printing', detail: 'Unknown stage (99)', figures: true });
    expect(
      phaseView(at('preparing', { code: 1, name: 'auto_bed_leveling', label: 'Bett nivellieren' }), TEXTS.de),
    ).toMatchObject({ phase: 'preparing', word: 'bereitet vor', detail: 'Bett nivellieren', figures: false });
    expect(phaseView(at('printing', null), TEXTS.en)).toMatchObject({ phase: 'printing', detail: null });
    expect(
      phaseView(at('preparing', { code: -1, name: 'none', phase: 'preparing', label: 'No stage' }), TEXTS.en),
    ).toMatchObject({ phase: 'preparing', detail: null });
    expect(
      phaseView(at('printing', { code: 1, name: 'auto_bed_leveling', label: '  ' }), TEXTS.en).detail,
    ).toBeNull();
    for (const lang of ['en', 'de'] as const) {
      expect(Object.keys(TEXTS[lang].phases as object)).toEqual(Object.keys(TEXTS.en.phases as object));
      expect(Object.keys(TEXTS[lang].phaseNames as object)).toEqual(Object.keys(TEXTS.en.phases as object));
    }
  });

  it('show no figures of the print before while the next job is still sent or started', () => {
    // The printer keeps the last print as its job while it is `finished` or `failed`: 100 %, 0 min left.
    const finished = {
      state: 'finished',
      stage: { code: -1, name: 'none', phase: 'idle', label: 'No print step' },
      job: { name: 'bracket', progress_percent: 100, remaining_minutes: 0 },
    };
    for (const status of ['UPLOADING', 'STARTING']) {
      expect(phaseView(finished, TEXTS.de, { id: 2, status }).figures, status).toBe(false);
      expect(phaseView({ ...finished, state: 'failed' }, TEXTS.en, { id: 2, status }).figures, status).toBe(
        false,
      );
    }
    // Once the printer runs the print, its figures are this job's; without a job of the queue they are the printer's.
    const printing = {
      state: 'printing',
      stage: { code: 0, name: 'printing', phase: 'printing', label: 'Printing' },
    };
    expect(phaseView(printing, TEXTS.en, { id: 2, status: 'STARTING' }).figures).toBe(true);
    expect(phaseView(printing, TEXTS.en, { id: 2, status: 'PRINTING' }).figures).toBe(true);
    expect(phaseView(printing, TEXTS.en, null).figures).toBe(true);
    expect(phaseView(printing, TEXTS.en).figures).toBe(true);
  });

  it('say the drying run of an AMS unit without its reason codes, and nothing while it does not dry', () => {
    const unit = (drying: unknown) => ({ id: 0, humidity_percent: 18, humidity_level: 2, drying });
    const run = {
      active: true,
      filament: 'PETG',
      temperature_c: 65,
      duration_hours: 12,
      remaining_minutes: 685,
      reason_codes: [6],
    };
    expect(dryingView(unit(run), TEXTS.de)).toEqual({ setting: 'PETG 65 °C', left: 'noch 11 h 25 min' });
    expect(dryingView(unit(run), TEXTS.en)).toEqual({ setting: 'PETG 65 °C', left: '11 h 25 min left' });
    expect(dryingView(unit({ ...run, filament: null, temperature_c: null }), TEXTS.en)).toEqual({
      setting: null,
      left: '11 h 25 min left',
    });
    expect(dryingView(unit({ ...run, active: false, remaining_minutes: 0 }), TEXTS.en)).toBeNull();
    expect(dryingView(unit(null), TEXTS.en)).toBeNull();
    expect(dryingView({ id: 0 }, TEXTS.en)).toBeNull();
    expect(dryingView(null, TEXTS.en)).toBeNull();
  });

  it("show a failed job's printer error: the code as the printer writes it, its text, the HMS entries", () => {
    const failed = {
      status: 'FAILED',
      print_error: {
        code: 50364436,
        hex: '03008014',
        message: ' The extrusion stopped. ',
        hms: [{ code: '0300-1A00-0002-0001', message: 'The extruder reports an overload.' }, { code: '' }],
      },
    };
    expect(printErrorView(failed)).toEqual({
      code: '0300-8014',
      message: 'The extrusion stopped.',
      hms: [{ code: '0300-1A00-0002-0001', message: 'The extruder reports an overload.' }],
    });
    // Without a text the code stands alone.
    expect(
      printErrorView({ status: 'FAILED', print_error: { code: 1, hex: '00000001', message: null } }),
    ).toEqual({
      code: '0000-0001',
      message: null,
      hms: [],
    });
    // Only a FAILED job, only a valid code.
    expect(printErrorView({ ...failed, status: 'CANCELLED' })).toBeNull();
    expect(printErrorView({ status: 'FAILED', print_error: null })).toBeNull();
    expect(printErrorView({ status: 'FAILED', print_error: { code: 1, hex: 'zz' } })).toBeNull();
    expect(printErrorView(null)).toBeNull();
  });

  it('say quietly when the printer runs another firmware than the bridge was tested with', () => {
    const fw = (status: string) => ({
      firmware: { printer: '01.04.00.00', check: { status, tested: '01.03.00.00', tested_on: '2026-12-16' } },
    });
    expect(firmwareWord(fw('newer'), TEXTS.de)).toBe('neuere firmware');
    expect(firmwareWord(fw('older'), TEXTS.en)).toBe('older firmware');
    expect(firmwareWord(fw('tested'), TEXTS.en)).toBeNull();
    expect(firmwareWord(fw('unknown'), TEXTS.en)).toBeNull();
    expect(firmwareWord({ firmware: { printer: null } }, TEXTS.en)).toBeNull();
    expect(firmwareWord(null, TEXTS.en)).toBeNull();
  });

  it("read whether the slot list is the printer's now, and word it over the AMS", () => {
    expect(slotFreshness({ slots: [], fresh: true, stale_since: null, stale_reason: null })).toEqual({
      fresh: true,
      since: null,
      reason: null,
    });
    expect(slotFreshness({ slots: [] })).toEqual({ fresh: true, since: null, reason: null });
    const silent = slotFreshness({
      fresh: false,
      stale_since: '2026-12-18T18:42:00Z',
      stale_reason: 'printer_silent',
    });
    expect(silent).toEqual({ fresh: false, since: '2026-12-18T18:42:00Z', reason: 'printer_silent' });
    const clock = (iso: string) => (iso === '2026-12-18T18:42:00Z' ? '19:42' : null);
    expect(slotsStaleWord(silent, TEXTS.de, clock)).toBe('stand 19:42');
    expect(slotsStaleWord(silent, TEXTS.en, clock)).toBe('as of 19:42');
    const awaiting = slotFreshness({
      fresh: false,
      stale_since: '2026-12-18T18:42:00Z',
      stale_reason: 'awaiting_slots',
    });
    expect(slotsStaleWord(awaiting, TEXTS.de, clock)).toBe('wartet auf das ams');
    expect(
      slotsStaleWord(
        slotFreshness({ fresh: false, stale_since: null, stale_reason: 'no_report' }),
        TEXTS.en,
        clock,
      ),
    ).toBe('no state yet');
    expect(slotsStaleWord(slotFreshness({ fresh: true }), TEXTS.en, clock)).toBeNull();
    for (const lang of ['en', 'de'] as const) {
      const reasons = TEXTS[lang].slotReasons as Record<string, string>;
      expect(reasons.awaiting_slots).toBeTruthy();
      expect(reasons.slots_stale).toBeTruthy();
      expect(reasons.awaiting_slots).not.toBe(reasons.printer_offline);
    }
  });

  it('say [loading] with the cursor in the AMS head while the spool copy is refreshed, else the stale word', () => {
    const clock = (iso: string) => (iso === '2026-12-18T18:42:00Z' ? '19:42' : null);
    const stale = slotFreshness({ fresh: false, stale_since: '2026-12-18T18:42:00Z' });
    const fresh = slotFreshness({ fresh: true });

    expect(amsHeadWord(fresh, true, TEXTS.de, clock)).toEqual({ text: 'lädt', tone: 's-print', live: true });
    expect(amsHeadWord(fresh, true, TEXTS.en, clock)).toEqual({
      text: 'loading',
      tone: 's-print',
      live: true,
    });
    // The refresh wins over a list that is not fresh; once it answered the stale word is back.
    expect(amsHeadWord(stale, true, TEXTS.en, clock)?.text).toBe('loading');
    expect(amsHeadWord(stale, false, TEXTS.de, clock)).toEqual({
      text: 'stand 19:42',
      tone: 's-warn',
      live: false,
    });
    expect(amsHeadWord(fresh, false, TEXTS.en, clock)).toBeNull();
    expect(amsHeadWord(null, false, TEXTS.en, clock)).toBeNull();
    for (const lang of ['en', 'de'] as const) expect(TEXTS[lang].amsRefreshLabel).toBeTruthy();
  });

  it('say in the AMS head when the spools are the copy because the app cannot be reached', () => {
    const clock = (iso: string) => (iso === '2026-12-18T18:42:00Z' ? '19:42' : null);
    const fresh = slotFreshness({ fresh: true });
    const offline = slotSpoolsStale({ spools_stale: true, spools_synced_at: '2026-12-18T18:42:00Z' });

    expect(offline).toEqual({ stale: true, since: '2026-12-18T18:42:00Z' });
    expect(slotSpoolsStale({ spools_stale: false, spools_synced_at: '2026-12-18T18:42:00Z' })).toEqual({
      stale: false,
      since: null,
    });
    expect(slotSpoolsStale(null)).toEqual({ stale: false, since: null });
    expect(amsHeadWord(fresh, false, TEXTS.en, clock, offline)).toEqual({
      text: 'inventory offline · as of 19:42',
      tone: 's-warn',
      live: false,
    });
    expect(amsHeadWord(fresh, false, TEXTS.de, clock, { stale: true, since: null })?.text).toBe(
      'inventar offline',
    );
    // A list that is not the printer's, and a refresh under way, say theirs first.
    const stale = slotFreshness({ fresh: false, stale_since: '2026-12-18T18:42:00Z' });
    expect(amsHeadWord(stale, false, TEXTS.en, clock, offline)?.text).toBe('as of 19:42');
    expect(amsHeadWord(fresh, true, TEXTS.en, clock, offline)?.text).toBe('loading');
    expect(amsHeadWord(fresh, false, TEXTS.en, clock, { stale: false, since: null })).toBeNull();
  });

  it('offer the AMS refresh unless the panel is stopped, a refresh runs or the app access is off', () => {
    expect(amsRefreshEnabled({ stopped: false, refreshing: false, appAccess: null })).toBe(true);
    expect(amsRefreshEnabled({ stopped: false, refreshing: false, appAccess: { configured: true } })).toBe(
      true,
    );
    expect(amsRefreshEnabled({ stopped: true, refreshing: false, appAccess: { configured: true } })).toBe(
      false,
    );
    expect(amsRefreshEnabled({ stopped: false, refreshing: true, appAccess: { configured: true } })).toBe(
      false,
    );
    expect(amsRefreshEnabled({ stopped: false, refreshing: false, appAccess: { configured: false } })).toBe(
      false,
    );
    expect(amsRefreshEnabled(null)).toBe(true);
  });

  it('tell the bridge\'s "waiting for the AMS" refusal from other 503s', () => {
    expect(
      isAwaitingSlots({ status: 503, details: [{ path: 'slots.awaiting_slots', message: 'Wait.' }] }),
    ).toBe(true);
    expect(isAwaitingSlots({ status: 503, details: [{ path: 'slots.other', message: 'No.' }] })).toBe(false);
    expect(isAwaitingSlots({ status: 503, details: null })).toBe(false);
    expect(
      isAwaitingSlots({ status: 409, details: [{ path: 'slots.awaiting_slots', message: 'Wait.' }] }),
    ).toBe(false);
    expect(isAwaitingSlots(null)).toBe(false);
  });

  it('send the fingerprint the person saw with a release, and nothing for a job without one', () => {
    expect(releaseBody({ id: 1, preflight_fingerprint: '3fa29c1b07.5d1e08a4c2.9b0c2d4e11' })).toEqual({
      preflight_fingerprint: '3fa29c1b07.5d1e08a4c2.9b0c2d4e11',
    });
    expect(releaseBody({ id: 1 })).toBeUndefined();
    expect(releaseBody({ id: 1, preflight_fingerprint: '' })).toBeUndefined();
    expect(releaseBody({ id: 1, preflight_fingerprint: 'x'.repeat(401) })).toBeUndefined();
    expect(releaseBody(null)).toBeUndefined();
  });

  it('send "Power off after the print" with a release from the details, as their switch shows it', () => {
    const job = { id: 1, preflight_fingerprint: 'abc' };
    expect(releaseBody(job, true)).toEqual({ preflight_fingerprint: 'abc', power_off_after: true });
    expect(releaseBody(job, false)).toEqual({ preflight_fingerprint: 'abc', power_off_after: false });
    // From a card (no switch shown) the job keeps its value: nothing is sent.
    expect(releaseBody(job, undefined)).toEqual({ preflight_fingerprint: 'abc' });
    expect(releaseBody({ id: 1 }, true)).toEqual({ power_off_after: true });
  });

  it('take the job of a refused release as it is now, and keep the blocked and gone cases', () => {
    const now = { id: 4, status: 'QUEUED', on_hold: true, preflight: 'passed', preflight_fingerprint: 'new' };
    const conflict = { status: 409, message: 'The mapping changed.', job: now };
    expect(refusedReleaseJob(conflict)).toBe(now);
    expect(refusedReleaseJob({ status: 409, job: { status: 'QUEUED' } })).toBeNull();
    // The job in the answer decides, even when the queue read before still shows the old one.
    const before = { id: 4, status: 'QUEUED', on_hold: true, preflight: 'pending' };
    expect(releaseRefusal(conflict, before as never)).toEqual({
      kind: 'mapping_changed',
      message: 'The mapping changed.',
      blockers: [],
    });
    expect(releaseRefusal(conflict, undefined)).toMatchObject({ kind: 'mapping_changed' });
    // A blocked fresh pre-flight stays the blocked case.
    const blocked = { ...conflict, details: [{ path: 'preflight.nozzle_mismatch', message: 'Nozzle.' }] };
    expect(releaseRefusal(blocked, undefined)).toEqual({
      kind: 'blocked',
      message: conflict.message,
      blockers: ['Nozzle.'],
    });
    // A job that left the queue meanwhile is gone.
    expect(releaseRefusal({ ...conflict, job: { ...now, status: 'PRINTING' } }, undefined).kind).toBe('gone');
    const answer = jobActionFailure(
      { status: 409, apiMessage: 'x', details: null, job: now },
      false,
      TEXTS.en,
    );
    expect(answer.job).toBe(now);
    // Into the view at once: the queue with the job in its place.
    const queue = { plate: {}, jobs: [{ id: 3 }, before, { id: 5 }] };
    expect(withJob(queue, now).jobs).toEqual([{ id: 3 }, now, { id: 5 }]);
    expect(withJob(queue, { id: 9 })).toBe(queue);
    expect(withJob(null, now)).toBeNull();
  });
});

describe('reloading the page after a deploy', () => {
  const safe = {
    loaded: 'aaaaaaaaaaaaaaaa',
    current: 'bbbbbbbbbbbbbbbb',
    attempted: null,
    bridgeHealthy: true,
    sheetOpen: false,
    busy: false,
    pointerDown: false,
    inputFocused: false,
    idleMs: 30_000,
  };

  it('reload once the bridge names another build and nobody is at the display', () => {
    expect(RELOAD_IDLE_MS).toBe(30_000);
    expect(RELOAD_RECHECK_MS).toBe(5_000);
    expect(BUILD_CHECK_MS).toBe(30_000);
    expect(reloadDecision(safe)).toBe('reload');
    // The same build, a restart of the same release, or a build unknown on either side: nothing.
    expect(reloadDecision({ ...safe, current: safe.loaded })).toBe('none');
    expect(reloadDecision({ ...safe, current: null })).toBe('none');
    expect(reloadDecision({ ...safe, loaded: '' })).toBe('none');
    expect(reloadDecision({ ...safe, current: '../../etc' })).toBe('none');
  });

  it('at the kiosk reload only while the display sleeps, never while it is active or dimmed', () => {
    const kiosk = { ...safe, kiosk: true, asleep: true, idleMs: 0 };
    // Standby or off (or the shield after a lost stream): the first touch only wakes, whatever the clock says.
    expect(reloadDecision(kiosk)).toBe('reload');
    // A sheet left open counts for nothing there: whoever left it is gone, and the touch only wakes.
    expect(reloadDecision({ ...kiosk, sheetOpen: true })).toBe('reload');
    // Active or dimmed: someone may be about to touch it, however long ago the last touch was.
    expect(reloadDecision({ ...kiosk, asleep: false, idleMs: 3_600_000 })).toBe('wait');
    for (const [key, value] of [
      ['bridgeHealthy', false],
      ['busy', true],
      ['pointerDown', true],
      ['inputFocused', true],
    ] as const) {
      expect(reloadDecision({ ...kiosk, [key]: value }), `${key}=${String(value)}`).toBe('wait');
    }
    expect(reloadDecision({ ...kiosk, attempted: kiosk.current })).toBe('given_up');
    expect(reloadAsleepState('standby')).toBe('standby');
    expect(reloadAsleepState('off')).toBe('off');
    expect(reloadAsleepState('shield')).toBe('shield');
    for (const other of ['active', 'dimmed', null, '', 42]) expect(reloadAsleepState(other)).toBeNull();
  });

  it('in a browser without the kiosk helper wait for: the bridge back, no sheet, nothing under way, no finger, 30 s without a touch', () => {
    for (const [key, value] of [
      ['bridgeHealthy', false],
      ['sheetOpen', true],
      ['busy', true],
      ['pointerDown', true],
      ['inputFocused', true],
      ['idleMs', 29_999],
      ['idleMs', Number.NaN],
    ] as const) {
      expect(reloadDecision({ ...safe, [key]: value }), `${key}=${String(value)}`).toBe('wait');
    }
  });

  it('never loop: one attempt per build, then give up quietly', () => {
    // The page reloaded for this build already and is still the old one (a cache or proxy served it).
    expect(reloadDecision({ ...safe, attempted: safe.current })).toBe('given_up');
    // Even when nothing else would stop it; an attempt for an older build does not count.
    expect(reloadDecision({ ...safe, attempted: 'cccccccccccccccc' })).toBe('reload');
    // A rollback to the build the page has: nothing to do.
    expect(reloadDecision({ ...safe, current: safe.loaded, attempted: safe.current })).toBe('none');
  });

  it('read the build from the page and accept only hex digits', () => {
    expect(pageBuildFromHtml('<head><meta name="panel-build" content="0123456789abcdef" /></head>')).toBe(
      '0123456789abcdef',
    );
    expect(pageBuildFromHtml('<meta name="panel-build" content="" />')).toBeNull();
    expect(pageBuildFromHtml('<meta name="other" content="0123456789abcdef" />')).toBeNull();
    expect(pageBuildFromHtml(null)).toBeNull();
    expect(validBuild('0123456789ABCDEF')).toBeNull();
    expect(validBuild('1234567')).toBeNull();
    expect(validBuild(42)).toBeNull();
  });
});

describe('a release nobody saw (review of the follow-ups)', () => {
  it('"Try again" sends the job as it was shown when the failed run started, not as it is drawn now', () => {
    const shown = { id: 4, preflight_fingerprint: 'aaaaaaaaaa.bbbbbbbbbb.occcccccccc' };
    // Meanwhile a re-check changed the job (a red spool in A2, a colour warning): the error view hides its chips.
    const drawnNow = { id: 4, preflight_fingerprint: 'aaaaaaaaaa.dddddddddd.occcccccccc.eeeeeeeeee' };
    const retry = jobRetry({ kind: 'error', action: 'release', message: 'Action failed.', shownJob: shown });
    expect(retry).toEqual({ action: 'release', shownJob: shown });
    expect(releaseBody(retry?.shownJob)).toEqual({ preflight_fingerprint: shown.preflight_fingerprint });
    expect(releaseBody(retry?.shownJob)).not.toEqual(releaseBody(drawnNow));
    expect(jobRetry({ kind: 'error', action: 'hold', message: 'x' })).toEqual({
      action: 'hold',
      shownJob: null,
    });
    expect(jobRetry({ kind: 'confirm-delete' })).toEqual({ action: 'delete', shownJob: null });
    expect(jobRetry(null)).toBeNull();
    expect(jobRetry({ kind: 'error' })).toBeNull();
  });

  it('holds Start and Release back for a moment after a refusal brought the job, past a double tap', () => {
    expect(RELEASE_REFUSED_INERT_MS).toBeGreaterThanOrEqual(1_000);
    expect(RELEASE_REFUSED_INERT_MS).toBeGreaterThan(TAP_ABSORB_MS + 600);
    const refusedAt = 10_000;
    const until = refusedAt + RELEASE_REFUSED_INERT_MS;
    for (const later of [0, 103, 257, 450, 600, 1_200])
      expect(releaseInert(until, refusedAt + later), String(later)).toBe(true);
    expect(releaseInert(until, until)).toBe(false);
    expect(releaseInert(0, refusedAt)).toBe(false);
    expect(releaseInert(Number.NaN, refusedAt)).toBe(false);
  });

  it('counts the job rail as part of the layout: its main button appearing, and its action changing in place', () => {
    const before = layoutKey({ sheets: ['modal-job'], jobId: 4, jobView: 'details:mj-move:' });
    const appeared = layoutKey({
      sheets: ['modal-job'],
      jobId: 4,
      jobView: 'details:btn-job-main,mj-move:release',
    });
    const hold = layoutKey({ sheets: ['modal-job'], jobId: 4, jobView: 'details:btn-job-main,mj-move:hold' });
    const release = layoutKey({
      sheets: ['modal-job'],
      jobId: 4,
      jobView: 'details:btn-job-main,mj-move:release',
    });
    expect(layoutChanged(before, appeared)).toBe(true);
    expect(layoutChanged(hold, release)).toBe(true);
  });
});

describe('the run-out prompt (to-do release-runout-prompt)', () => {
  const A1 = { kind: 'ams', unit: 0, slot: 0 };
  const forecast = {
    target: A1,
    remaining_grams: 120.4,
    needed_grams: 90,
    ahead_grams: 80,
    estimated: false,
  };
  const job = {
    id: 7,
    preflight_result: {
      filaments: [{ filament_id: 1, type: 'PLA', target: A1, target_material: 'PLA Matte' }],
    },
  };

  it('asks the bridge for the prompt with the release, and acknowledges it once confirmed', () => {
    const shown = { id: 7, preflight_fingerprint: 'abc' };
    expect(releaseBody(shown, undefined, false)).toEqual({
      preflight_fingerprint: 'abc',
      acknowledge_runout: false,
    });
    expect(releaseBody(shown, true, true)).toEqual({
      preflight_fingerprint: 'abc',
      power_off_after: true,
      acknowledge_runout: true,
    });
    expect(releaseBody(null, undefined, false)).toEqual({ acknowledge_runout: false });
  });

  it('reads the forecast only from a 409 that carries one', () => {
    expect(runoutRefusal({ status: 409, runout: [forecast] })).toEqual([forecast]);
    expect(runoutRefusal({ status: 409, runout: [] })).toBeNull();
    expect(runoutRefusal({ status: 409, runout: [{ target: A1 }] })).toBeNull();
    expect(runoutRefusal({ status: 409 })).toBeNull();
    expect(runoutRefusal({ status: 400, runout: [forecast] })).toBeNull();
    expect(runoutRefusal(null)).toBeNull();
  });

  it('says per spool what is left and what the queue needs, in German with the decimal comma', () => {
    expect(runoutLines([forecast], job, TEXTS.de, 'de')).toEqual([
      'A1 · PLA Matte: noch etwa 120 g, die Warteschlange braucht etwa 170 g',
    ]);
    expect(runoutLines([forecast], job, TEXTS.en, 'en')).toEqual([
      'A1 · PLA Matte: about 120 g left, the queue needs about 170 g',
    ]);
    // Nothing ahead: the job's own need; a Bambu estimate is marked; the external holder; small grams with a decimal.
    const own = {
      target: { kind: 'external' },
      remaining_grams: 6.5,
      needed_grams: 9.25,
      ahead_grams: 0,
      estimated: true,
    };
    expect(runoutLines([own], { id: 1 }, TEXTS.de, 'de')).toEqual([
      'Ext · –: noch etwa 6,5 g, der Auftrag braucht etwa 9,3 g (Schätzung des AMS)',
    ]);
    expect(runoutLines([own], { id: 1 }, TEXTS.en, 'en')).toEqual([
      'Ext · –: about 6.5 g left, the job needs about 9.3 g (AMS estimate)',
    ]);
    expect(runoutLines(null, job, TEXTS.en, 'en')).toEqual([]);
    // The name the slot reports, when the snapshot has it.
    const snapshot = { ams: [{ id: 0, trays: [{ slot: 0, name: 'PLA Basic' }] }], external_spool: null };
    expect(runoutLines([forecast], job, TEXTS.en, 'en', snapshot)).toEqual([
      'A1 · PLA Basic: about 120 g left, the queue needs about 170 g',
    ]);
  });

  it('says tight, not short, for a spool that holds with the reserve of 20 g or less (owner, 2026-12-19)', () => {
    const tight = {
      target: A1,
      remaining_grams: 190,
      needed_grams: 180,
      ahead_grams: 0,
      estimated: false,
      tight: true,
    };
    expect(runoutLines([tight], job, TEXTS.de, 'de')).toEqual([
      'A1 · PLA Matte: noch etwa 190 g, der Auftrag braucht etwa 180 g – knapp, höchstens 20 g Reserve',
    ]);
    expect(runoutLines([tight], job, TEXTS.en, 'en')).toEqual([
      'A1 · PLA Matte: about 190 g left, the job needs about 180 g – tight, 20 g or less to spare',
    ]);
    const queued = { ...tight, needed_grams: 100, ahead_grams: 80, estimated: true };
    expect(runoutLines([queued], job, TEXTS.de, 'de')).toEqual([
      'A1 · PLA Matte: noch etwa 190 g, die Warteschlange braucht etwa 180 g – knapp, höchstens 20 g Reserve (Schätzung des AMS)',
    ]);
    expect(runoutLines([queued], job, TEXTS.en, 'en')).toEqual([
      'A1 · PLA Matte: about 190 g left, the queue needs about 180 g – tight, 20 g or less to spare (AMS estimate)',
    ]);
    // The title follows: tight only when every spool named is.
    expect(runoutTitle([tight], TEXTS.en)).toBe('A spool will likely get tight');
    expect(runoutTitle([tight], TEXTS.de)).toBe('Eine Spule wird wahrscheinlich knapp');
    expect(runoutTitle([tight, forecast], TEXTS.de)).toBe('Eine Spule geht wahrscheinlich aus');
    expect(runoutTitle([forecast], TEXTS.en)).toBe('A spool will likely run out');
    expect(runoutTitle(null, TEXTS.en)).toBe('A spool will likely run out');
    // A forecast with the mark still passes the guard of a refusal.
    expect(runoutRefusal({ status: 409, runout: [tight] })).toEqual([tight]);
  });

  it('confirms by sending the same release again, acknowledged; a failed confirmed release retries as confirmed', () => {
    const shown = { id: 7, preflight_fingerprint: 'abc' };
    expect(
      jobRetry({ kind: 'confirm-runout', action: 'release', runout: [forecast], shownJob: shown }),
    ).toEqual({
      action: 'release',
      shownJob: shown,
      acknowledgeRunout: true,
    });
    expect(jobRetry({ kind: 'confirm-runout', action: 'start', runout: [forecast], shownJob: null })).toEqual(
      {
        action: 'start',
        shownJob: null,
        acknowledgeRunout: true,
      },
    );
    expect(jobRetry({ kind: 'confirm-runout', action: 'delete' })).toBeNull();
    expect(
      jobRetry({ kind: 'error', action: 'release', message: 'x', shownJob: shown, acknowledgeRunout: true }),
    ).toEqual({ action: 'release', shownJob: shown, acknowledgeRunout: true });
    expect(
      jobRetry({ kind: 'error', action: 'release', message: 'x', shownJob: shown, acknowledgeRunout: false }),
    ).toEqual({ action: 'release', shownJob: shown });
  });
});

describe('createTouchStandIns (touches whose pointer events Chromium withholds)', () => {
  const at = (timeStamp: number, clientX = 100, clientY = 200) => ({ clientX, clientY, timeStamp });

  it('leaves a touch alone that came with its own pointerdown', () => {
    const standIns = createTouchStandIns();
    standIns.pointerDown({ pointerId: 7, ...at(1_000) });
    expect(standIns.touchStart({ identifier: 0, ...at(1_000) })).toBeNull();
    expect(standIns.pointerId(0)).toBeNull();
    expect(standIns.touchEnd(0, 1_100)).toBeNull();
    expect(standIns.clickPointerId(7, 1_101)).toBe(7);
  });

  it('gives a touch without a pointerdown a stand-in, a new one for each touch', () => {
    const standIns = createTouchStandIns();
    expect(standIns.touchStart({ identifier: 0, ...at(1_000) })).toBe(STAND_IN_POINTER_ID);
    expect(standIns.pointerId(0)).toBe(STAND_IN_POINTER_ID);
    expect(standIns.touchEnd(0, 2_200)).toBe(STAND_IN_POINTER_ID);
    expect(standIns.pointerId(0)).toBeNull();
    expect(standIns.touchStart({ identifier: 0, ...at(3_000) })).toBe(STAND_IN_POINTER_ID + 1);
  });

  it('does not take an earlier pointerdown, or one elsewhere, for the one of this touch', () => {
    const standIns = createTouchStandIns();
    standIns.pointerDown({ pointerId: 7, ...at(1_000) });
    expect(standIns.touchStart({ identifier: 0, ...at(1_200) })).not.toBeNull();
    standIns.pointerDown({ pointerId: 8, ...at(2_000, 500, 200) });
    expect(standIns.touchStart({ identifier: 1, ...at(2_000) })).not.toBeNull();
    // One pointerdown answers for one touch only.
    expect(standIns.touchStart({ identifier: 2, ...at(2_000, 500, 200) })).toBeNull();
    expect(standIns.touchStart({ identifier: 3, ...at(2_000, 500, 200) })).not.toBeNull();
  });

  it('hands the click after the lift to the stand-in, once and only right after it', () => {
    const standIns = createTouchStandIns();
    const first = standIns.touchStart({ identifier: 0, ...at(1_000) });
    standIns.touchEnd(0, 1_100);
    expect(standIns.clickPointerId(42, 1_110)).toBe(first);
    expect(standIns.clickPointerId(42, 1_120)).toBe(42);
    standIns.touchStart({ identifier: 0, ...at(2_000) });
    standIns.touchEnd(0, 2_100);
    expect(standIns.clickPointerId(42, 2_100 + CLICK_AFTER_UP_MS + 1)).toBe(42);
    standIns.touchStart({ identifier: 0, ...at(3_000) });
    standIns.touchEnd(0, 3_100, false);
    expect(standIns.clickPointerId(42, 3_110)).toBe(42);
  });
});
