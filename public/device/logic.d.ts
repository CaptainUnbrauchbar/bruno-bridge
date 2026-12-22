// Types of logic.js for the tests; the page itself loads logic.js as it is. Keep the two together.

export const SNAPSHOT_VERSION: number;
export const SILENCE_MS: number;
export const CAMERA_STALL_MS: number;
export const CAMERA_START_MS: number;
export const TEXTS: Record<'en' | 'de', Record<string, unknown>>;

export const VIEWING_REPORT_MS: number;
export const VIEWING_RETURN_MS: number;
export type CameraViewingDetails = { viewer_id: string; watching_seconds: number };
export function createCameraViewing(options: {
  report: (details: CameraViewingDetails) => Promise<unknown>;
  end: (ended: { viewer_id: string }) => void;
  newId: () => string;
  now?: () => number;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: never) => void;
}): { details(): CameraViewingDetails; playing(): void; stopped(): void };

export function pickLanguage(search: string, languages: readonly string[] | undefined): 'en' | 'de';

export function pickTheme(
  search: string,
  orcaTheme: string | null | undefined,
  prefersDark: boolean,
): 'light' | 'dark';

export type LiveMessage =
  | { type: 'snapshot'; snapshot: Record<string, unknown> }
  | { type: 'heartbeat' }
  | { type: 'ignored' }
  | { type: 'invalid' };
export function parseLiveMessage(text: string): LiveMessage;

export function checkVersion(snapshot: unknown): 'ok' | 'newer' | 'invalid';
export function reconnectDelay(attempt: number): number;
export function formatDuration(minutes: number): string;
export function formatTemperature(
  temperature: { current: number | null; target: number | null } | null | undefined,
): string | null;
export function formatPercent(value: number, lang: string): string;
export function formatBytes(bytes: number, lang: string): string;
export function formatClock(
  value: string | Date | null | undefined,
  now: Date,
  lang: string,
  timeZone?: string,
): string | null;
export function expectedEnd(generatedAt: string, remainingMinutes: number | null): Date | null;
export function slotLabel(unitId: number, slot: number): string;
export function cssColor(hex: unknown): string | null;

export function cameraRetryDelay(failures: number, random?: () => number): number;
export function printerReachability(snapshot: unknown): boolean | null;
export function cameraStalled(phase: string, now: number, progressAt: number): boolean;
export type CameraAction = 'keep' | 'teardown' | 'start' | 'wait';
export function cameraAction(input: {
  playing: boolean;
  available: boolean | null;
  printerReachable: boolean | null;
  stalled: boolean;
}): CameraAction;
export function cameraIdleWord(input: {
  requestFailed: boolean;
  available: boolean | null;
  printerReachable: boolean | null;
}): 'offline' | 'off' | 'away';

export const BUILD_CHECK_DELAY_MS: number;
export const BUILD_RETRY_MS: number;
export function buildRetryDelay(tries: number): number;
export const BUILD_CAMERA_WAIT_MS: number;
export const CAMERA_GAP_MS: number;
export type CameraLook = {
  phase: string;
  checking: boolean;
  now: number;
  progressAt: number;
  playingSince: number;
};
export function cameraSettled(camera: CameraLook): boolean;
export function reloadsNow(input: { camera: CameraLook; waitingSince: number }): boolean;
export function buildFromHtml(html: unknown): string | null;
export function shouldReload(input: {
  loaded: string | null;
  served: string | null;
  attempted: string | null;
}): boolean;
