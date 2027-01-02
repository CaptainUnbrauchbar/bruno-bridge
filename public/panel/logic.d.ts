// Types of logic.js for the tests; the page itself loads logic.js as it is. Keep the two together.

export const SNAPSHOT_VERSION: number;
export const SILENCE_MS: number;
export const HOLD_CANCEL_MS: number;
export const PLATE_HOLD_MS: number;
export const PLUG_HOLD_MS: number;
export const WARM_BED_C: number;
export const DEFAULT_IDLE_DIM_S: number;
export const DEFAULT_IDLE_OFF_S: number;
export const PRINT_ERROR_PLATE_MISMATCH: number;
export const PRINT_ERROR_PLATE_MARKER_MISSING: number;
export const PLATE_TYPES: readonly string[];
export const TEXTS: Record<'en' | 'de', Record<string, unknown>>;

export function pickLanguage(search: string, languages: readonly string[] | undefined): 'en' | 'de';
export function pickIdleTimeouts(search: string): { dimSeconds: number; offSeconds: number };

export type LiveMessage =
  | { type: 'snapshot'; snapshot: Record<string, unknown> }
  | { type: 'heartbeat' }
  | { type: 'slots'; slots: unknown[]; event: Record<string, unknown> | null; freshness: SlotFreshness }
  | { type: 'plug'; plug: Record<string, unknown> }
  | { type: 'runout'; runout: Record<string, unknown> | null }
  | { type: 'camera_viewers'; viewers: unknown[] }
  | { type: 'nfc' | 'spool_load'; event: Record<string, unknown> | null; state: Record<string, unknown> }
  | { type: 'ignored' }
  | { type: 'invalid' };
export function parseLiveMessage(text: string): LiveMessage;

export function checkVersion(snapshot: unknown): 'ok' | 'newer' | 'invalid';
export function reconnectDelay(attempt: number): number;
export function formatDuration(minutes: number): string;
export function formatSeconds(seconds: number | null | undefined): string | null;
export function formatGrams(grams: number | null | undefined, lang: string): string | null;
export function formatTemperature(
  temperature: { current: number | null; target: number | null } | null | undefined,
): string | null;
export function formatPercent(value: number, lang: string): string;
export function formatClock(
  value: string | Date | null | undefined,
  now: Date,
  lang: string,
  timeZone?: string,
): string | null;
export function expectedEnd(generatedAt: string, remainingMinutes: number | null): Date | null;
export function slotLabel(unitId: number, slot: number): string;
export function unitLabel(unitId: number, totalUnits: number, t: Record<string, unknown>): string;
export function formatMappingTarget(
  entry: { ams_id: number; slot_id: number } | null | undefined,
  t: Record<string, unknown>,
): string | null;
export function cssColor(hex: unknown): string | null;
export function isDarkColor(hex: unknown): boolean;
export function printerDisplayName(snapshot: unknown): string;
export function jobDisplayName(
  job: { filename?: string; plate?: number } | null | undefined,
  t: Record<string, unknown>,
): string;
export function selectActiveJob(queue: unknown): Record<string, unknown> | null;
export function selectQueuedJobs(queue: unknown): Record<string, unknown>[];
export function selectNextJob(queue: unknown): Record<string, unknown> | null;
export function willStartAfterConfirm(queue: unknown): Record<string, unknown> | null;
export function waitsForPlate(job: unknown, queue: unknown, snapshot: unknown): boolean;
export function plateCheckOpens(ctx: {
  job: unknown;
  queue: unknown;
  snapshot: unknown;
  otherSheetOpen?: boolean;
  stopped?: boolean;
}): boolean;
export function plateCheckOpensAfterRefresh(ctx: {
  jobId: number;
  released: boolean;
  shown: boolean;
  inspectedJobId?: number | null;
  queue: unknown;
  snapshot: unknown;
  otherSheetOpen?: boolean;
  stopped?: boolean;
}): boolean;
export function plateCheckDone(ctx: {
  work: unknown;
  job: unknown;
  queue: unknown;
  snapshot: unknown;
  confirming?: boolean;
  settling?: boolean;
}): boolean;
export function plateCheckHoldBlock(
  ctx: {
    mode?: string;
    stopped?: boolean;
    busy?: boolean;
    powerState?: string | null;
    workKind?: string | null;
    inspectedJobId?: number | null;
    queue?: unknown;
  },
  phase?: 'start' | 'keep',
  token?: unknown,
): string | null;
export function plateCheckHolds(queue: unknown): { clear: true; failed: boolean };
export function selectLastJob(queue: unknown): Record<string, unknown> | null;

// Running the queue from the panel. A job is an entry of `GET /api/queue` (src/shared/queue.ts), read defensively.
export const HISTORY_LIMIT: number;
export type PanelJob = {
  id: number;
  status: string;
  queue_position?: number | null;
  on_hold?: boolean;
  preflight?: string;
  preflight_result?: {
    status?: string;
    blockers?: { code?: string; message?: string }[];
    warnings?: { code?: string; message?: string }[];
    [key: string]: unknown;
  } | null;
  hold_reason?: string | null;
  failure_reason?: string | null;
  finished_at?: string | null;
  updated_at?: string | null;
  [key: string]: unknown;
};
export type StartWaitReason =
  | 'job_active'
  | 'printer_offline'
  | 'printer_busy'
  | 'usb_stick_missing'
  | 'plate_unknown'
  | 'plate_occupied'
  | 'other_job_next';
export type StartOutlook = { startsNow: boolean; reason: StartWaitReason | null };
export function selectHistoryJobs(queue: unknown, limit?: number): PanelJob[];
export function startOutlook(
  job: PanelJob | null | undefined,
  queue: unknown,
  snapshot: unknown,
): StartOutlook;
export function preflightWarnings(job: PanelJob | null | undefined): { code?: string; message?: string }[];
export function releaseAction(
  job: PanelJob | null | undefined,
  outlook: StartOutlook | null | undefined,
): 'start' | 'release' | null;
export function cardAction(
  job: PanelJob | null | undefined,
  outlook: StartOutlook | null | undefined,
): 'start' | 'release' | 'review' | null;
export function moveOptions(job: PanelJob | null | undefined, queue: unknown): { up: boolean; down: boolean };
export function holdReasonText(reason: unknown, t: Record<string, unknown>, long?: boolean): string | null;
export function failureReasonText(reason: unknown, t: Record<string, unknown>): string | null;
export type ReleaseRefusal = {
  kind: 'blocked' | 'mapping_changed' | 'gone' | 'error';
  message: string | null;
  blockers: string[];
};
export function releaseRefusal(
  error: { status?: number; message?: string | null; details?: unknown; job?: unknown } | null | undefined,
  job: PanelJob | null | undefined,
): ReleaseRefusal;
export function preflightKey(job: PanelJob | null | undefined): string;
export function recheckKey(snapshot: unknown): string;
export const TAP_ABSORB_MS: number;
export function absorbUntil(untilMs: number, nowMs: number, ms?: number): number;
export const CLICK_AFTER_UP_MS: number;
export type TapGuard = {
  pointerDown(id: number, absorbed?: boolean, nowMs?: number): void;
  layoutChanged(): void;
  pointerUp(id: number, nowMs: number): void;
  pointerCancel(id: number): void;
  click(id: number, nowMs: number): boolean;
  swallowedIds(): number[];
  downCount(): number;
};
export function createTapGuard(): TapGuard;
export const STAND_IN_POINTER_ID: number;
type TouchPoint = { clientX: number; clientY: number; timeStamp: number };
export type TouchStandIns = {
  pointerDown(event: TouchPoint & { pointerId: number }): void;
  touchStart(touch: TouchPoint & { identifier: number }): number | null;
  pointerId(identifier: number): number | null;
  touchEnd(identifier: number, timeStamp: number, clicks?: boolean): number | null;
  clickPointerId(pointerId: number, timeStamp: number): number;
};
export function createTouchStandIns(): TouchStandIns;
export function layoutKey(parts?: {
  top?: string | null;
  sheets?: string[];
  jobId?: number | null;
  jobView?: string | null;
  slotView?: string | null;
  view?: string;
  bar?: string | null;
  plugView?: string | null;
  tagView?: string | null;
}): string;
export function layoutChanged(previous: string | null | undefined, next: string): boolean;
export const JOB_ACTION_TIMEOUT_MS: number;
export type JobRun = { id: number; action: string; [key: string]: unknown };
export function jobAnswerTarget(
  run: JobRun | null | undefined,
  current: JobRun | null | undefined,
  inspectedJobId: number | null | undefined,
): 'ignore' | 'details' | 'banner';
export function jobActionFailure(
  error: unknown,
  timedOut: boolean,
  t: Record<string, unknown>,
): { status: number; message: string | null; details: unknown[] | null; job: PanelJob | null };
export function refusedReleaseJob(error: unknown): PanelJob | null;
export function releaseBody(
  job: unknown,
  powerOffAfter?: boolean,
  acknowledgeRunout?: boolean,
): { preflight_fingerprint?: string; power_off_after?: boolean; acknowledge_runout?: boolean } | undefined;
export type PanelRunoutForecast = {
  target: { kind: 'ams'; unit: number; slot: number } | { kind: 'external' };
  remaining_grams: number;
  needed_grams: number;
  ahead_grams: number;
  estimated: boolean;
  tight?: true;
};
export function runoutRefusal(error: unknown): PanelRunoutForecast[] | null;
export function runoutTitle(runout: unknown, t: Record<string, unknown>): string;
export function runoutLines(
  runout: unknown,
  job: unknown,
  t: Record<string, unknown>,
  lang: string,
  snapshot?: unknown,
): string[];
export function powerOffAfterView(
  job: unknown,
  plug: unknown,
  pending?: { jobId: number; value: boolean } | null,
  queue?: unknown,
): { on: boolean; busy: boolean; skipped: boolean } | null;
export function canRequeue(job: unknown): boolean;
export const RELEASE_REFUSED_INERT_MS: number;
export function releaseInert(untilMs: number | null | undefined, nowMs: number): boolean;
export function jobRetry(
  work: unknown,
): { action: string; shownJob: Record<string, unknown> | null; acknowledgeRunout?: true } | null;
export function withJob<Q>(queue: Q, job: unknown): Q;
export type PrinterPhase = 'preparing' | 'printing' | 'changing_filament' | 'finishing' | 'paused';
export function phaseView(
  snapshot: unknown,
  t: Record<string, unknown>,
  activeJob?: Record<string, unknown> | null,
): { phase: PrinterPhase; word: string; name: string; detail: string | null; figures: boolean };
export type RunoutBox = { title: string; hint: string };
export type RunoutView = {
  word: string | null;
  since: string | null;
  phase: { name: string; colorHex: string | null } | null;
  blocked: boolean;
  ask: (RunoutBox & { kind: 'question' | 'answered' }) | null;
  choose: RunoutBox | null;
  other: (RunoutBox & { colorHex: string | null }) | null;
  line: string | null;
};
export function runoutView(
  runout: unknown,
  t: Record<string, unknown>,
  lang: string,
  clock: (iso: string) => string | null,
  changing?: boolean,
): RunoutView | null;
export function runoutSlotHint(
  runout: unknown,
  amsId: number,
  trayId: number,
  t: Record<string, unknown>,
): { waits: boolean; text: string; meta: string | null } | null;
export function isRunoutCode(code: unknown): boolean;
export function dryingView(
  unit: unknown,
  t: Record<string, unknown>,
): { setting: string | null; left: string | null } | null;
export function printErrorView(job: unknown): {
  code: string;
  message: string | null;
  hms: { code: string; message: string | null }[];
} | null;
export function firmwareWord(snapshot: unknown, t: Record<string, unknown>): string | null;
export type PanelMode =
  'loading' | 'power_off' | 'power_starting' | 'offline' | 'printing' | 'plate_clearance' | 'idle';
export type PrinterPower = 'pending' | 'none' | 'off' | 'starting' | 'on';
export function derivePanelMode(snapshot: unknown, queue: unknown, power?: PrinterPower): PanelMode;
export function holdHintText(holdMs: number, t: Record<string, unknown>, lang: string): string;
export function holdProgress(startMs: number, nowMs: number, holdMs?: number): number;
export type PlateHoldBlock = 'stopped' | 'busy' | 'waking' | 'gate_closed';
export function plateHoldBlock(
  ctx:
    | { mode: PanelMode | string; stopped: boolean; busy: boolean; powerState: string | null }
    | null
    | undefined,
  phase?: 'start' | 'keep',
): PlateHoldBlock | null;
export function streamLossView(lastState: unknown): 'shield' | 'awake';
export const SELF_WAKE_ABSORB_MS: number;
export function wokeByItself(previous: unknown): boolean;
export const NFC_RETAP_EMPTY_MS: number;
export function personTap(event: unknown): boolean;
export const DISPLAY_HOLD_SECONDS: number;
export const DISPLAY_HOLD_RENEW_MS: number;
export const DISPLAY_HOLD_MAX_MS: number;
export function displayHeld(input: {
  sheetOpen: boolean;
  loadLive: boolean;
  lastPersonMs: number;
  nowMs: number;
}): boolean;
export function plateConfirmOutcome(
  lastJob: { status?: string } | null | undefined,
  button: 'clear' | 'failed',
): 'good' | 'bad' | null;
export const PRINTER_BOOT_MS: number;
export type PlugOnBlock = 'stopped' | 'busy' | 'waking' | 'not_off' | 'refused';
export function plugOnBlock(
  ctx:
    | { plug: unknown; mode: PanelMode | string; stopped: boolean; busy: boolean; powerState: string | null }
    | null
    | undefined,
  phase?: 'start' | 'keep',
): PlugOnBlock | null;
export function plugUnavailable(plug: unknown): string | null;
export function printerPower(
  plug: unknown,
  snapshot: unknown,
  options?: { loaded?: boolean; onSinceMs?: number | null; nowMs?: number },
): PrinterPower;
export function plugWentOn(previous: unknown, next: unknown): boolean;
export function powerReasonText(
  reason: string | null | undefined,
  power: PrinterPower | string,
  t: Record<string, unknown>,
  kind?: 'wait' | 'slot',
): string | null;
export function formatWatts(watts: unknown, lang: string): string | null;
export function formatKwh(kwh: unknown, lang: string): string | null;
export function viewersView(
  viewers: unknown,
  t: Record<string, unknown>,
  lang: string,
  now: Date,
  timeZone?: string,
): { count: string; label: string; guest: boolean; rows: { name: string; since: string }[] } | null;
export function plugReading(
  plug: unknown,
  t: Record<string, unknown>,
  lang: string,
): { text: string; tone: 'quiet' | 'muted'; tappable: boolean } | null;
export const EMERGENCY_OFF_HOLD_MS: number;
export type PlugOffHold = 'normal' | 'emergency';
export function plugOffHold(plug: unknown, mode: PanelMode | string | null | undefined): PlugOffHold;
export function plugOffHoldMs(hold: PlugOffHold | string | null | undefined): number;
export function plugOffWarnings(plug: unknown, t: Record<string, unknown>): string[];
export function plugSwitchFailure(message: unknown, details: unknown): string | null;
export type PlugOffBlock = 'stopped' | 'busy' | 'waking' | 'off' | 'refused' | 'hold_changed';
export function plugOffBlock(
  ctx:
    | {
        plug: unknown;
        mode: PanelMode | string;
        stopped: boolean;
        busy: boolean;
        powerState: string | null;
        startedAs?: PlugOffHold | null;
      }
    | null
    | undefined,
  phase?: 'start' | 'keep',
): PlugOffBlock | null;
export function plugSheet(
  plug: unknown,
  ctx: { mode: PanelMode | string; stopped: boolean; busy: boolean; failure: string | null; now?: Date },
  t: Record<string, unknown>,
  lang: string,
): {
  state: { text: string; tone: string; live: boolean };
  stale: string | null;
  facts: { label: string; value: string; mono: boolean }[];
  notes: { text: string; tone: 'bad' | 'warn' }[];
  offShown: boolean;
  offEnabled: boolean;
  offHold: PlugOffHold;
};
export function powerOffView(
  plug: unknown,
  queue: unknown,
  t: Record<string, unknown>,
  lang: string,
): { facts: string | null; hint: { text: string; next: boolean }; canOn: boolean; reason: string | null };
export function activeFilamentInfo(
  snapshot: unknown,
  t: Record<string, unknown>,
): { slot: string; material: string | null; colorHex: string | null } | null;
export function actualPrintDurationSeconds(job: unknown): number | null;
export function slotDisplayLines(
  tray:
    | {
        material?: string | null;
        name?: string | null;
        remain_percent?: number | null;
        bambu_spool?: boolean | null;
        filament_id?: string | null;
      }
    | null
    | undefined,
  t: Record<string, unknown>,
  lang: string,
): {
  title: string;
  meta: string | null;
  remainPercent: number | null;
  remainText: string | null;
  low: boolean;
};
export function plateTypeName(
  type: string | null | undefined,
  t: Record<string, unknown>,
  short?: boolean,
): string | null;
export function formatPrintErrorCode(code: number | null | undefined): string | null;
export function describePrintWarning(
  snapshot: unknown,
  t: Record<string, unknown>,
): { codeText: string; title?: string; text: string; ignorable: boolean } | null;
export type JobFilamentChip = {
  material: string;
  colorHex: string | null;
  grams: string | null;
  slotColorHex: string | null;
  slotMaterial: string | null;
  slot: string | null;
};
export function jobFilamentChips(job: unknown, t: Record<string, unknown>, lang: string): JobFilamentChip[];
export type PreflightCheckLine = {
  tone: 'pass' | 'note' | 'warn' | 'fail';
  /** With `spool_not_loaded`: the loaded spools a person may take instead. */
  takes?: { filamentId: number; spoolId: number; label: string }[];
  text: string;
  colorHex: string | null;
};
export function spoolPlacesKey(slots: unknown): string;
export function summarizePreflightChecks(
  job: unknown,
  plateType: string | null | undefined,
  t: Record<string, unknown>,
): PreflightCheckLine[];

// Spools in the slots (AP-33). The slot is an entry of `GET /api/slots` (src/shared/slots.ts), read defensively.
export const EXTERNAL_AMS_ID: number;
export const EXTERNAL_TRAY_ID: number;
export const TRAY_READY: number;
export const TRAY_READY_UNSET: number;
export const LOW_FILL_PERCENT: number;
export const SPOOL_PAGE_LIMIT: number;

export type PanelSpool = {
  id: number;
  name: string;
  material: string | null;
  color_hex: string | null;
  maker?: string | null;
  quantity_g: number;
  nominal_weight_g: number | null;
  bambu_tray_uuid?: string | null;
  filament_id?: string | null;
  [key: string]: unknown;
};
export type PanelSlot = {
  ams_id: number;
  tray_id: number;
  external?: boolean;
  present?: boolean | null;
  state?: number | null;
  in_use?: boolean;
  unverified?: boolean;
  reported?: {
    tray_type?: string | null;
    bambu?: boolean | null;
    tray_uuid?: string | null;
    cali_idx?: number | null;
    remain_percent?: number | null;
    [key: string]: unknown;
  } | null;
  assignment?: {
    spool_id: number;
    source: string;
    assigned_at?: string;
    cali_idx: number | null;
  } | null;
  spool?: PanelSpool | null;
  unknown_bambu_spool?: boolean;
};
export type SlotContext = {
  slotsAvailable: boolean;
  reachable: boolean;
  appConfigured: boolean | null;
  slotsFresh?: boolean;
  slotsStaleReason?: string | null;
};
export type SlotFreshness = { fresh: boolean; since: string | null; reason: string | null };
export function slotFreshness(source: unknown): SlotFreshness;
export function slotsStaleWord(
  freshness: SlotFreshness | null | undefined,
  t: Record<string, unknown>,
  clock: (iso: string) => string | null,
): string | null;
export type SlotSpoolsStale = { stale: boolean; since: string | null };
export function slotSpoolsStale(source: unknown): SlotSpoolsStale;
export function amsHeadWord(
  freshness: SlotFreshness | null | undefined,
  refreshing: boolean,
  t: Record<string, unknown>,
  clock: (iso: string) => string | null,
  spools?: SlotSpoolsStale | null,
): { text: string; tone: string; live: boolean } | null;
export function amsRefreshEnabled(
  ctx:
    | { stopped?: boolean; refreshing?: boolean; appAccess?: { configured?: boolean } | null }
    | null
    | undefined,
): boolean;
export function isAwaitingSlots(error: unknown): boolean;
export type SlotBlockReason =
  | 'printer_offline'
  | 'in_use'
  | 'empty'
  | 'reading'
  | 'not_reported'
  | 'app_off'
  | 'slots_off'
  | 'printing'
  | 'extruder_loaded'
  | 'awaiting_slots'
  | 'slots_stale';
export type FeederContext = SlotContext & { printing: boolean; extruderLoaded: boolean };
export type FeederAction = { enabled: boolean; reason: SlotBlockReason | null };
export type SlotFeederActions = { offered: boolean; check: FeederAction; reread: FeederAction };
export type SlotActions = {
  primary: 'assign' | 'link' | null;
  enabled: boolean;
  reason: SlotBlockReason | null;
  release: boolean;
  /** The release is "Clear holder": the external holder reports a material. */
  clear: boolean;
};
export type SpoolFill = { grams: string | null; total: string | null; percent: number | null; low: boolean };
export type SpoolCandidate = {
  spool: PanelSpool;
  material: string;
  match: 0 | 1 | 2;
  missing: ('material' | 'filament_id' | 'color')[];
  current: boolean;
  heldBy: string | null;
};
export type SlotSpoolView = {
  present: boolean;
  assigned: boolean;
  title: string;
  meta: string | null;
  colorHex: string | null;
  fill: SpoolFill | null;
  hints: { tone: string; text: string }[];
};

export function findSlot(slots: unknown, amsId: number, trayId: number): PanelSlot | null;
export function slotCode(amsId: number, trayId: number, t: Record<string, unknown>): string;
export function normalMaterial(material: unknown): string;
export function materialFamily(material: unknown): string;
export function spoolFill(spool: Partial<PanelSpool> | null | undefined, lang: string): SpoolFill | null;
export function spoolMissing(
  spool: Partial<PanelSpool> | null | undefined,
): ('material' | 'filament_id' | 'color')[];
export function slotActions(slot: PanelSlot | null | undefined, ctx: SlotContext): SlotActions;
export function printActive(snapshot: unknown): boolean;
export function extruderLoaded(snapshot: unknown): boolean;
export function slotFeederActions(slot: PanelSlot | null | undefined, ctx: FeederContext): SlotFeederActions;
export function slotReasonText(
  actions: SlotActions | null | undefined,
  feeder: SlotFeederActions | null | undefined,
  t: Record<string, unknown>,
  power?: PrinterPower | string,
): string | null;
export function formatElapsed(startMs: number, nowMs: number): string;
export function rereadOutcome(
  slot: PanelSlot | null | undefined,
  t: Record<string, unknown>,
  lang: string,
): string;
export function spoolCandidates(
  spools: readonly PanelSpool[] | null | undefined,
  slot: PanelSlot | null | undefined,
  slots: readonly PanelSlot[] | null | undefined,
  mode: 'assign' | 'link',
  t: Record<string, unknown>,
): SpoolCandidate[];
export function materialChips(
  candidates: readonly SpoolCandidate[] | null | undefined,
  reportedMaterial: string | null | undefined,
): { material: string; count: number }[];
export function filterCandidates(
  candidates: readonly SpoolCandidate[] | null | undefined,
  material: string | null,
): SpoolCandidate[];
export function unknownTagUid(event: Record<string, unknown> | null | undefined): string | null;
export function isBambuSpool(spool: PanelSpool | null | undefined): boolean;
export function tagLinkCandidates(spools: readonly PanelSpool[] | null | undefined): SpoolCandidate[];
export function spoolWithTag(
  spools: readonly PanelSpool[] | null | undefined,
  uid: string,
): PanelSpool | null;
export type OpenSpoolRecord = {
  type: string;
  color_hex: string;
  brand: string;
  min_temp: number;
  max_temp: number;
};
export function openSpoolRecord(spool: PanelSpool | null | undefined): OpenSpoolRecord;
export function formatUid(uid: string | null | undefined): string;
export type PanelTag = {
  uid?: string | null;
  kind?: string;
  chip?: string;
  writable?: boolean;
  refusal?: string | null;
  openspool?: { type?: string | null; brand?: string | null } | null;
};
export function tagFacts(tag: PanelTag | null | undefined, uid: string, t: Record<string, unknown>): string;
export function tagWritePlan(
  tag: PanelTag | null | undefined,
): { write: true; replace: boolean } | { write: false; refusal: string };
export const LOAD_BANNER_CLOSE_MS: number;
export const LOAD_COUNTDOWN_HELD_MS: number;
export function loadWindowKey(window: unknown): string | null;
export function loadBannerWindow(
  state: Record<string, unknown> | null | undefined,
  shownKey: string | null,
  dismissedKey: string | null,
): Record<string, unknown> | null;
export function staleLoadState(current: unknown, next: unknown): boolean;
export function loadCountdownHeld(
  track: { seconds: number | null; sinceMs: number } | null,
  seconds: number | null,
  nowMs: number,
): { track: { seconds: number | null; sinceMs: number }; held: boolean };
export type LoadBannerView = {
  id: number;
  status: string;
  led: { text: string; tone: string; live: boolean } | null;
  uid: string;
  spool: { name: string; meta: string | null; colorHex: string | null; fill: SpoolFill | null };
  countdown: { text: string; seconds: number | null; percent: number } | null;
  line: { tone: 'ok' | 'warn' | 'bad' | 'muted'; text: string } | null;
  hint: string | null;
  choose: boolean;
  cancel: boolean;
  close: boolean;
  autoClose: boolean;
};
export function loadBannerView(
  window: Record<string, unknown> | null | undefined,
  windowSeconds: number | null | undefined,
  t: Record<string, unknown>,
  lang: string,
): LoadBannerView | null;
export function loadSlotChoices(
  slots: unknown,
  window: Record<string, unknown> | null | undefined,
  t: Record<string, unknown>,
): { amsId: number; trayId: number; code: string; enabled: boolean }[];
export function slotSpoolView(
  slot: PanelSlot | null | undefined,
  tray: Record<string, unknown> | null | undefined,
  t: Record<string, unknown>,
  lang: string,
): SlotSpoolView;
export function kProfileLabel(
  assignment: PanelSlot['assignment'] | undefined,
  known: { cali_idx: number | null; name: string | null } | null | undefined,
  t: Record<string, unknown>,
): string | null;
export function kProfileOutcome(
  kProfile:
    | { status: string; cali_idx: number | null; name: string | null; reason: string | null }
    | null
    | undefined,
  t: Record<string, unknown>,
): { tone: 'ok' | 'warn' | 'muted'; text: string };
export function releaseConfirmText(
  amsId: number,
  trayId: number,
  name: string,
  slot: string,
  t: Record<string, unknown>,
): string;
export function releaseDoneText(result: unknown, t: Record<string, unknown>, holderOnly?: boolean): string;
export function holderShowsFilament(slot: PanelSlot | null | undefined): boolean;
export function releaseReasonText(reason: unknown, t: Record<string, unknown>): string;
export const RELOAD_IDLE_MS: number;
export const RELOAD_RECHECK_MS: number;
export const BUILD_CHECK_MS: number;
export function validBuild(value: unknown): string | null;
export function pageBuildFromHtml(html: unknown): string | null;
export function reloadDecision(ctx: {
  loaded: unknown;
  current: unknown;
  attempted?: string | null;
  bridgeHealthy: boolean;
  sheetOpen: boolean;
  busy: boolean;
  pointerDown: boolean;
  inputFocused: boolean;
  idleMs: number;
  kiosk?: boolean;
  asleep?: boolean;
}): 'none' | 'given_up' | 'wait' | 'reload';
export function reloadAsleepState(value: unknown): 'standby' | 'off' | 'shield' | null;
