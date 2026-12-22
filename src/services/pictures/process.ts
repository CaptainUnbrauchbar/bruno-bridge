// Draws the picture of a job in a process of its own (`main.ts`): the G-code is a stranger's, and a long print takes
// seconds of work that may hold up nothing.

import { runLimited, type ProcessLimits } from '../../lib/limited-process.ts';

export const PICTURE_LIMITS: ProcessLimits = {
  /** For objects; the drawing itself lies beside it, about 50 MB whatever the print. */
  heapMb: 128,
  timeMs: 180_000,
};

export type PictureInput = { from: string; plate: number; to: string };

export type PictureAnswer =
  | { drawn: true }
  /** This file has no picture to be drawn, also at the next try. */
  | { failed: string }
  /** The disk: the next try may do. */
  | { disk: string };

/**
 * Writes the picture to `input.to`. Resolves why there is none, or `null`; rejects for what is no fault of the file
 * (the disk, a stop from outside, a process that cannot start) and, with the signal's reason, after a cancel.
 */
export async function drawInProcess(
  input: PictureInput,
  { signal, limits = PICTURE_LIMITS }: { signal?: AbortSignal; limits?: ProcessLimits } = {},
): Promise<string | null> {
  const end = await runLimited<PictureInput, PictureAnswer>(import.meta.url, 'main', input, {
    signal,
    limits,
  });
  if (!('answer' in end)) {
    if (end.ended === 'stopped') throw new Error('Drawing was stopped from outside');
    return end.ended === 'crashed' ? `it crashed (${end.code ?? end.signal})` : `too much ${end.ended}`;
  }
  if ('disk' in end.answer) throw new Error(end.answer.disk);
  return 'failed' in end.answer ? end.answer.failed : null;
}
