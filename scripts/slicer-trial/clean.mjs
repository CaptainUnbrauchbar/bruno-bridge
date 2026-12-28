// The bridge's clean copy of a project, a filament for every colour; says what `job.json` needs as JSON.
//   node clean.mjs <project.3mf> <model.3mf> [<plate or 0> [<copies>]]
import { writeCleanCopy } from '../../src/services/slicing/project/copy.ts';

const [, , from, to, plate = '0', copies = '1'] = process.argv;
const copy = await writeCleanCopy({
  from,
  to,
  plate: Number(plate) || null,
  apart: Number(copies) > 1,
  colours: (used) => new Map(used.map((colour, index) => [colour, index + 1])),
});
console.log(JSON.stringify({ arrange: copy.arrange, filaments: copy.used.length, printed: copy.printed }));
