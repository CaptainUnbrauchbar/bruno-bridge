// The bridge's clean copy of a project, a filament for every colour; says what `job.json` needs as JSON.
//   node clean.mjs <project.3mf> <model.3mf>
import { writeCleanCopy } from '../../src/services/slicing/project/copy.ts';

const [, , from, to] = process.argv;
const copy = await writeCleanCopy({
  from,
  to,
  plate: null,
  colours: (used) => new Map(used.map((colour, index) => [colour, index + 1])),
});
console.log(JSON.stringify({ arrange: copy.arrange, filaments: copy.used.length }));
