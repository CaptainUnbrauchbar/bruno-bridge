// Writes the example 3MF projects of src/shared/example-projects.ts into a folder, to look at or to upload:
//   node scripts/write-example-projects.mjs <folder>
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { EXAMPLE_PROJECTS } from '../src/shared/example-projects.ts';

const folder = process.argv[2];
if (!folder) {
  console.error('usage: node scripts/write-example-projects.mjs <folder>');
  process.exit(1);
}
await mkdir(folder, { recursive: true });
for (const { name, bytes, about } of EXAMPLE_PROJECTS) {
  await writeFile(join(folder, name), bytes());
  console.log(`${name}: ${about}`);
}
