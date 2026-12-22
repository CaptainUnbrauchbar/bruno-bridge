// The process that reads a stranger's project (`process.ts`): one message in, one answer, and it ends. It is started
// without the bridge's environment and with a small heap, runs behind everything else on the server, and is the first
// to go when the bridge's unit runs out of memory.

import { answerOnce } from '../../../lib/limited-process.ts';
import { writeCleanCopy } from './copy.ts';
import { ProjectError } from './error.ts';
import { colourMapOf, type CopyAnswer, type CopyInput } from './process.ts';

async function copy({ filaments, ...input }: CopyInput): Promise<CopyAnswer> {
  try {
    const { plate, ...rest } = await writeCleanCopy({
      ...input,
      colours: (used) => colourMapOf(filaments, used),
    });
    return { copy: { ...rest, plate: plate.number, colours: plate.colours } };
  } catch (error) {
    if (error instanceof ProjectError) return { refused: { code: error.code, detail: error.detail } };
    const { code, message } = error as NodeJS.ErrnoException;
    return { broken: { disk: typeof code === 'string' && /^E[A-Z]+$/.test(code), message: String(message) } };
  }
}

answerOnce(copy);
