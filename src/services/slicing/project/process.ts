// The bridge's side of the process that reads a stranger's project and writes its clean copy (`main.ts`, run by
// `src/lib/limited-process.ts`). One at a time: only one slicing runs (`service.ts`), and it waits for the end of the
// process also after a cancel.

import { runLimited, type ProcessEnd, type ProcessLimits } from '../../../lib/limited-process.ts';
import type { CleanCopy, ColourMap } from './copy.ts';
import type { Turn } from './matrix.ts';
import { ProjectError, ReadingStopped, tooLarge, type ProjectErrorCode } from './error.ts';

export const PROCESS_LIMITS = {
  /**
   * V8's heap for objects. What reading takes beside it (buffers, the program itself) is below 150 MB, so that all of
   * it stays under half of the 768 MB the bridge's unit has for its processes together (role `bridge`).
   */
  heapMb: 192,
  /** The largest file the limits allow takes a quarter of it on the home server. */
  timeMs: 180_000,
} as const;

/** The colours of the project a filament is for; `null`: all of them. */
export type FilamentColours = readonly number[] | null;

/**
 * The filaments a plate needs of those chosen, each with the colours of it that the plate uses: the first is filament 1
 * of the slicing. One whose colours the plate does not use is none of the print's.
 */
export function filamentsOfPlate(
  chosen: readonly FilamentColours[],
  used: readonly number[],
): { index: number; colours: number[] }[] {
  return chosen
    .map((colours, index) => ({
      index,
      colours: colours ? colours.filter((c) => used.includes(c)) : [...used],
    }))
    .filter((entry) => entry.colours.length > 0);
}

export const colourMapOf = (chosen: readonly FilamentColours[], used: readonly number[]): ColourMap =>
  new Map(
    filamentsOfPlate(chosen, used).flatMap(({ colours }, at) => colours.map((c) => [c, at + 1] as const)),
  );

export type CopyInput = {
  from: string;
  to: string;
  plate: number | null;
  /** Per filament chosen, in their order. */
  filaments: FilamentColours[];
  orient: boolean;
  turn: Turn;
  /** For several copies: `writeCleanCopy`. */
  apart?: boolean;
};

/** The clean copy without what was read: only this crosses over. */
export type CopyResult = Omit<CleanCopy, 'plate'> & { plate: number; colours: number[] };

export type CopyAnswer =
  | { copy: CopyResult }
  | { refused: { code: ProjectErrorCode; detail: string | null } }
  /** Something else went wrong: the disk (`disk`), or a fault of the reader's own over this file. */
  | { broken: { disk: boolean; message: string } };

/** Why that process ended without an answer. */
export function silentError(end: Exclude<ProcessEnd<never>, { answer: never }>): Error {
  switch (end.ended) {
    case 'time':
      return tooLarge('reading the project took too long');
    case 'memory':
      return tooLarge('reading the project took too much memory');
    case 'stopped':
      return new ReadingStopped();
    case 'crashed':
      return new ProjectError('project_invalid', 'the project cannot be read', end);
  }
}

/**
 * `writeCleanCopy` in that process. Rejects with a `ProjectError`, with `ReadingStopped`, with an `Error` for a fault
 * of the disk, or with the signal's reason; the process has ended in every case.
 */
export async function copyInProcess(
  input: CopyInput,
  { signal, limits = PROCESS_LIMITS }: { signal?: AbortSignal; limits?: ProcessLimits } = {},
): Promise<CopyResult> {
  const end = await runLimited<CopyInput, CopyAnswer>(import.meta.url, 'main', input, { signal, limits });
  if (!('answer' in end)) throw silentError(end);
  const { answer } = end;
  if ('copy' in answer) return answer.copy;
  if ('refused' in answer) throw new ProjectError(answer.refused.code, answer.refused.detail);
  if (answer.broken.disk) throw new Error(answer.broken.message);
  throw new ProjectError('project_invalid', 'the project cannot be read', answer.broken);
}
