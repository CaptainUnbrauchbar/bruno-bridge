// The process that draws the picture of a job (`process.ts`, `src/lib/limited-process.ts`).

import { writeFileSync } from 'node:fs';
import { answerOnce } from '../../lib/limited-process.ts';
import { drawPlate, PICTURE_SIZE } from './picture.ts';
import { encodePng } from './png.ts';
import type { PictureAnswer, PictureInput } from './process.ts';

answerOnce<PictureInput, PictureAnswer>(async ({ from, plate, to }) => {
  try {
    const rgba = await drawPlate(from, plate);
    if (!rgba) return { failed: 'nothing to draw' };
    writeFileSync(to, encodePng(rgba, PICTURE_SIZE, PICTURE_SIZE));
    return { drawn: true };
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    const disk = typeof code === 'string' && /^E[A-Z]+$/.test(code);
    return disk ? { disk: message } : { failed: String(message) };
  }
});
