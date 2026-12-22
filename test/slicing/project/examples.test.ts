import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProjectError } from '../../../src/services/slicing/project/error.ts';
import { readProject } from '../../../src/services/slicing/project/read.ts';
import { EXAMPLE_PROJECTS, EXAMPLE_PROJECTS_SHA256 } from '../../../src/shared/example-projects.ts';

let dir: string;
beforeAll(() => (dir = mkdtempSync(join(tmpdir(), 'bruno-examples-'))));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('the example projects', () => {
  it('are the same in the bridge and in the app', () => {
    const sum = createHash('sha256');
    for (const { bytes } of EXAMPLE_PROJECTS) sum.update(bytes());
    // Changed an example? Copy src/shared/example-projects.ts into the other repository, with this sum in it.
    expect(sum.digest('hex')).toBe(EXAMPLE_PROJECTS_SHA256);
  });

  it.each(EXAMPLE_PROJECTS.map((entry) => [entry.name, entry] as const))(
    'reads %s as expected',
    async (name, { bytes, expect: expected }) => {
      const file = join(dir, name);
      writeFileSync(file, bytes());
      const read = readProject(file);
      if ('error' in expected) {
        const error = await read.then(
          () => null,
          (reason: unknown) => reason,
        );
        expect(error).toBeInstanceOf(ProjectError);
        expect((error as ProjectError).code).toBe(expected.error);
        return;
      }
      const found = (await read).plates.map((plate) => ({
        number: plate.number,
        objects: plate.placed.length,
        colours: plate.colours,
        negativeParts: plate.placed
          .flatMap((entry) => entry.object.parts)
          .filter((entry) => entry.kind === 'negative_part').length,
      }));
      expect(found).toEqual(expected.plates);
    },
  );
});
