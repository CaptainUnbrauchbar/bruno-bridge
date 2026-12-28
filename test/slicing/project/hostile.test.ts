// A project is a stranger's file: what a broken or a hostile one does to the reader, and what may reach the slicer.

import { createWriteStream, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { zipArchive, type ZipEntry } from '../../../src/adapters/slicer/zip.ts';
import { openArchive, PROJECT_LIMITS } from '../../../src/services/slicing/project/archive.ts';
import { writeCleanCopy } from '../../../src/services/slicing/project/copy.ts';
import { ProjectError } from '../../../src/services/slicing/project/error.ts';
import { paintedColours, repaint } from '../../../src/services/slicing/project/paint.ts';
import { readProject } from '../../../src/services/slicing/project/read.ts';
import { EXAMPLE_PROJECTS, exampleProject } from '../../../src/shared/example-projects.ts';

let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'bruno-hostile-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const RELS =
  '<Relationships xmlns="r"><Relationship Target="/3D/3dmodel.model" Id="a" ' +
  'Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>';
const VERTICES =
  '<vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="0" y="10" z="0"/><vertex x="0" y="0" z="10"/>';
const TRIANGLES =
  '<triangle v1="0" v2="2" v3="1"/><triangle v1="0" v2="1" v3="3"/><triangle v1="1" v2="2" v3="3"/><triangle v1="2" v2="0" v3="3"/>';
const mesh = (id: number, vertices = VERTICES, triangles = TRIANGLES) =>
  `<object id="${id}" type="model"><mesh><vertices>${vertices}</vertices><triangles>${triangles}</triangles></mesh></object>`;
const model = (objects: string, items = '<item objectid="1"/>', attributes = 'unit="millimeter"') =>
  `<model ${attributes}><resources>${objects}</resources><build>${items}</build></model>`;

const file = (name: string, data: Uint8Array) => {
  const path = join(dir, name);
  writeFileSync(path, data);
  return path;
};
const project = (root: string, more: Record<string, string | Buffer> = {}, rels = RELS) =>
  zipArchive([
    { name: '_rels/.rels', data: rels },
    { name: '3D/3dmodel.model', data: root },
    ...Object.entries(more).map(([name, data]): ZipEntry => ({ name, data })),
  ]);
const codeOf = async (reading: Promise<unknown>) => {
  const error = await reading.then(
    () => null,
    (reason: unknown) => reason,
  );
  if (error === null) return null;
  expect(error).toBeInstanceOf(ProjectError);
  return (error as ProjectError).code;
};
const read = (data: Uint8Array, limits = PROJECT_LIMITS as Parameters<typeof readProject>[1]) =>
  codeOf(readProject(file('p.3mf', data), limits));
const SETTINGS = 'Metadata/model_settings.config';

describe('a hostile archive', () => {
  it('is none at all, cut off, or no 3MF', async () => {
    const good = project(model(mesh(1)));
    expect(await read(good)).toBeNull();
    expect(await read(Buffer.from('PK\u0003\u0004 nothing'))).toBe('project_invalid');
    expect(await read(Buffer.alloc(0))).toBe('project_invalid');
    expect(await read(good.subarray(0, good.length - 40))).toBe('project_invalid');
    expect(await read(zipArchive([{ name: 'a.txt', data: 'a' }]))).toBe('project_invalid');
  });

  it('has too many files, or unpacks to too much, and is refused by its directory alone', async () => {
    const many = Object.fromEntries(Array.from({ length: 2000 }, (_, index) => [`x/${index}`, '']));
    expect(await read(project(model(mesh(1)), many))).toBe('project_too_large');

    const bomb = zipArchive([
      { name: '_rels/.rels', data: RELS },
      ...Array.from({ length: 5 }, (_, index) => ({
        name: `z${index}`,
        data: Buffer.alloc(100 * 1024 * 1024),
      })),
    ]);
    expect(bomb.length).toBeLessThan(2 * 1024 * 1024);
    expect(await read(bomb)).toBe('project_too_large');
  });

  it('says a wrong size: what unpacks to more, or less, than the directory says is not read', async () => {
    for (const size of [10, 100_000]) {
      const data = project(model(mesh(1)));
      const name = data.lastIndexOf('3D/3dmodel.model');
      data.writeUInt32LE(size, name - 46 + 24);
      expect(await read(data)).toBe('project_invalid');
    }
  });

  it('is encrypted, or names a path outside or one twice', async () => {
    const encrypted = project(model(mesh(1)));
    const name = encrypted.lastIndexOf('3D/3dmodel.model');
    encrypted.writeUInt16LE(encrypted.readUInt16LE(name - 46 + 8) | 1, name - 46 + 8);
    expect(await read(encrypted)).toBe('project_invalid');
    expect(await read(project(model(mesh(1)), { '../../evil': 'x' }))).toBe('project_invalid');
    expect(await read(project(model(mesh(1)), { '/etc/passwd': 'x' }))).toBe('project_invalid');
    expect(await read(project(model(mesh(1)), { 'C:/evil': 'x' }))).toBe('project_invalid');
    const twice = zipArchive([
      { name: '_rels/.rels', data: RELS },
      { name: '3D/3dmodel.model', data: model(mesh(1)) },
      { name: '3D/3dmodel.model', data: model(mesh(1)) },
    ]);
    expect(await read(twice)).toBe('project_invalid');
  });

  it('has names or a directory that go on and on', async () => {
    const started = Date.now();
    const names = Array.from({ length: 20 }, (_, index) => `Metadata/${index}${'slic'.repeat(15_000)}`);
    expect(await read(project(model(mesh(1)), Object.fromEntries(names.map((name) => [name, '']))))).toBe(
      'project_invalid',
    );
    expect(Date.now() - started).toBeLessThan(5000);
    expect(await read(project(model(mesh(1)), { ['x'.repeat(250)]: '' }))).toBeNull();
  });

  it('has settings that are too large', async () => {
    const large = Buffer.alloc(PROJECT_LIMITS.configBytes + 1, 0x20);
    expect(await read(project(model(mesh(1)), { [SETTINGS]: large }))).toBe('project_too_large');
  });
});

describe('a hostile model', () => {
  it.each([
    ['a DOCTYPE', `<!DOCTYPE m [<!ENTITY a "a">]>${model(mesh(1))}`],
    ['CDATA', model(`<![CDATA[x]]>${mesh(1)}`)],
    ['an element left open', model(mesh(1)).replace('</build>', '')],
    ['two roots', model(mesh(1)) + model(mesh(1))],
    ['no end', model(mesh(1)).slice(0, -20)],
    ['a number that is none', model(mesh(1, VERTICES.replace('x="10"', 'x="ten"')))],
    ['a number without an end', model(mesh(1, VERTICES.replace('x="10"', 'x="1e999"')))],
    ['NaN', model(mesh(1, VERTICES.replace('x="10"', 'x="NaN"')))],
    ['a missing number', model(mesh(1, VERTICES.replace('x="10"', '')))],
    ['a corner that is not there', model(mesh(1, VERTICES, '<triangle v1="0" v2="1" v3="4"/>'))],
    ['a corner below zero', model(mesh(1, VERTICES, '<triangle v1="0" v2="1" v3="-1"/>'))],
    ['an attribute twice', model(mesh(1, VERTICES.replace('x="10"', 'x="10" x="11"')))],
    ['an attribute without a value', model(mesh(1, VERTICES.replace('x="10"', 'x=10')))],
    ['a unit nobody knows', model(mesh(1), '<item objectid="1"/>', 'unit="__proto__"')],
    [
      'a transform of eleven numbers',
      model(mesh(1), '<item objectid="1" transform="1 0 0 0 1 0 0 0 1 0 0"/>'),
    ],
    ['an item of nothing', model(mesh(1), '<item objectid="7"/>')],
    ['an id twice', model(mesh(1) + mesh(1))],
    ['nothing to print', model(mesh(1), '')],
    ['a mesh without a triangle', model(mesh(1, VERTICES, ''))],
    [
      'a component of a file that is not there',
      model(
        '<object id="1"><components><component p:path="/3D/gone.model" objectid="1"/></components></object>',
      ),
    ],
    [
      'an object that contains itself',
      model('<object id="1"><components><component objectid="1"/></components></object>'),
    ],
  ])('is refused for %s', async (_what, root) => {
    expect(await read(project(root))).toBe('project_invalid');
  });

  it('is refused when the relationship names a model that is not there, or two', async () => {
    const gone = RELS.replace('3dmodel.model', 'other.model');
    expect(await read(project(model(mesh(1)), {}, gone))).toBe('project_invalid');
    const line = /<Relationship [^>]*>/.exec(RELS)![0];
    expect(await read(project(model(mesh(1)), {}, RELS.replace(line, line + line)))).toBe('project_invalid');
  });

  it('multiplies its parts no further than the limit', async () => {
    // Ten components of ten components, eight times: 10^8 parts from a file of a few hundred bytes.
    const levels = Array.from(
      { length: 7 },
      (_, level) =>
        `<object id="${level + 2}"><components>${`<component objectid="${level + 1}"/>`.repeat(10)}</components></object>`,
    );
    const started = Date.now();
    expect(await read(project(model(mesh(1) + levels.join(''), '<item objectid="8"/>')))).toBe(
      'project_unsupported',
    );
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('places many parts many times: each is looked at once', async () => {
    const ids = Array.from({ length: 2400 }, (_, index) => index + 1);
    const all = `<object id="9000"><components>${ids.map((id) => `<component objectid="${id}"/>`).join('')}</components></object>`;
    const data = project(
      model(ids.map((id) => mesh(id)).join('') + all, '<item objectid="9000"/>'.repeat(5000)),
    );
    const started = Date.now();
    expect(await read(data)).toBe('project_unsupported');
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('has objects no plate uses: counted together, and not looked for', async () => {
    const parts = '<component objectid="1"/>'.repeat(3000);
    const unused = (count: number) =>
      Array.from(
        { length: count },
        (_, index) => `<object id="${index + 2}"><components>${parts}</components></object>`,
      ).join('');
    expect(await read(project(model(mesh(1) + unused(6))))).toBeNull();
    expect(await read(project(model(mesh(1) + unused(7))))).toBe('project_unsupported');
    const elsewhere =
      '<object id="2"><components><component p:path="/3D/Objects/x.model" objectid="1"/></components></object>';
    const evil = { '3D/Objects/x.model': '<!DOCTYPE x>' };
    expect(await read(project(model(mesh(1) + elsewhere), evil))).toBeNull();
    expect(await read(project(model(mesh(1) + elsewhere, '<item objectid="2"/>'), evil))).toBe(
      'project_invalid',
    );
  });

  it('has a comment longer than any tag may be, or one that never ends', async () => {
    expect(await read(project(model(`<!--${'- '.repeat(4_000_000)}-->${mesh(1)}`)))).toBeNull();
    expect(await read(project(model(mesh(1)) + `<!--${'-'.repeat(300_000)}`))).toBe('project_invalid');
  });

  it('names objects, items or parts without an end', async () => {
    const objects = Array.from({ length: 30_000 }, (_, index) => `<object id="${index + 2}"/>`).join('');
    expect(await read(project(model(mesh(1) + objects)))).toBe('project_unsupported');
    expect(await read(project(model(mesh(1), '<item objectid="1"/>'.repeat(6000))))).toBe(
      'project_unsupported',
    );
  });

  it('takes no longer than its size allows, whatever stands in a tag', async () => {
    const started = Date.now();
    for (const filling of ['a'.repeat(3_000_000), 'a '.repeat(1_500_000), ' '.repeat(3_000_000)]) {
      await read(project(model(mesh(1, `<vertex ${filling}/>${VERTICES}`))));
    }
    expect(await read(project(model(mesh(1, `<vertex x="${'1'.repeat(5_000_000)}"/>`))))).toBe(
      'project_invalid',
    );
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe('hostile settings', () => {
  const part = (id: number, kind: string, more = '') => `<part id="${id}" subtype="${kind}">${more}</part>`;
  const plate = (number: string, object = '1') =>
    `<plate><metadata key="plater_id" value="${number}"/><model_instance><metadata key="object_id" value="${object}"/>` +
    '<metadata key="instance_id" value="0"/></model_instance></plate>';
  it.each([
    ['a plate that names an object the model lacks', plate('1', '9'), 'project_invalid'],
    ['a plate twice', plate('1') + plate('1'), 'project_invalid'],
    ['a plate without a number', plate('x'), 'project_invalid'],
    ['a plate number out of range', plate('1001'), 'project_invalid'],
    ['a part of an unknown kind', `<object id="1">${part(1, 'negative')}</object>`, 'project_unsupported'],
    [
      'a colour that is none',
      `<object id="1">${part(1, 'normal_part', '<metadata key="extruder" value="-1"/>')}</object>`,
      'project_invalid',
    ],
    ['nothing but a cut-out', `<object id="1">${part(1, 'negative_part')}</object>`, 'project_invalid'],
    [
      'a part the object does not have',
      `<object id="1">${part(1, 'normal_part')}${part(2, 'negative_part')}</object>`,
      'project_invalid',
    ],
    [
      'a part said twice and there once',
      `<object id="1">${part(1, 'normal_part')}${part(1, 'negative_part')}</object>`,
      'project_invalid',
    ],
  ])('are refused for %s', async (_what, settings, code) => {
    const data = project(model(mesh(1)), { [SETTINGS]: `<config>${settings}</config>` });
    expect(await read(data)).toBe(code);
  });

  it('are found under a name in any case, and refused when there are two', async () => {
    const said = `<config><object id="1">${part(1, 'negative_part')}</object></config>`;
    expect(await read(project(model(mesh(1)), { [SETTINGS.toUpperCase()]: said }))).toBe('project_invalid');
    const two = { [SETTINGS]: '<config/>', [SETTINGS.toLowerCase()]: '<config/>' };
    expect(await read(project(model(mesh(1)), two))).toBe('project_invalid');
  });

  it('are read past objects the model lacks: nothing of them is printed', async () => {
    const settings = `<config><object id="77">${part(3, 'negative_part')}</object></config>`;
    expect(await read(project(model(mesh(1)), { [SETTINGS]: settings }))).toBeNull();
  });
});

describe('a painted triangle', () => {
  it('is read from its end: whole, higher colours, and divided', () => {
    expect(paintedColours('4')).toEqual(new Set([1]));
    expect(paintedColours('8')).toEqual(new Set([2]));
    expect(paintedColours('0C')).toEqual(new Set([3]));
    expect(paintedColours('3C')).toEqual(new Set([6]));
    // Divided along one side: two pieces, colour 2 and the part's own.
    expect(paintedColours('081')).toEqual(new Set([0, 2]));
    // Divided into 4096 pieces, and into 262,144: more than any painting tool makes.
    const divided = (levels: number): string => (levels === 0 ? '4' : `${divided(levels - 1).repeat(4)}3`);
    expect(paintedColours(divided(6))).toEqual(new Set([1]));
    expect(paintedColours(divided(9))).toBeNull();
  });

  it.each(['', 'x', '1', '81', 'C', 'FC', '88', '-8', ' 8', '3'.repeat(100), '8'.repeat(1_000_000)])(
    'that cannot be read is none: %.12s',
    (value) => {
      expect(paintedColours(value)).toBeNull();
      expect(repaint(value, (colour) => colour)).toBeNull();
    },
  );

  it('is written anew with other colours, and not at all once nothing of it is painted', () => {
    const same = (colour: number) => colour;
    for (const value of ['4', '8', '0C', '3C', '081', '0C481'])
      expect(repaint(value, same)).toBe(paintedColours(value) ? value : null);
    expect(repaint('0C', () => 1)).toBe('4');
    expect(repaint('8', () => 4)).toBe('1C');
    expect(repaint('081', () => 3)).toBe('00C1');
    expect(repaint('8', () => 0)).toBe('');
  });
});

describe('objects one on the other', () => {
  const at = (id: number, x: number, z: number, turn = '1 0 0 0 1 0 0 0 1') =>
    `<item objectid="${id}" transform="${turn} ${x} 0 ${z}"/>`;
  const placedOf = async (items: string, more = {}) =>
    (await readProject(file('p.3mf', project(model(mesh(1) + mesh(2), items), more)))).plates[0]!;

  it('become the parts of one object in a plain 3MF, where they are', async () => {
    const plate = await placedOf(at(1, 100, -5) + at(2, 100, 5) + at(2, 130, -5));
    expect(plate.placed).toHaveLength(1);
    expect(plate.placed[0]!.object.parts.map((part) => part.matrix.slice(9))).toEqual([
      [100, 0, -5],
      [100, 0, 5],
      [130, 0, -5],
    ]);
    expect(plate.placed[0]!.box).toEqual({ min: [100, 0, -5], max: [140, 10, 15] });
    expect(plate.offBed).toBe(false);
  });

  it('stay objects of their own when all stand at one height, and become one when it cannot be told', async () => {
    expect((await placedOf(at(1, 100, 3) + at(2, 130, 3.01))).placed).toHaveLength(2);
    const upside = '1 0 0 0 0 1 0 -1 0';
    expect((await placedOf(at(1, 100, 0) + at(2, 130, 10, upside))).placed).toHaveLength(1);
    expect((await placedOf(at(1, 100, 0) + at(2, 130, 0, '1 0 0 0 0 1 0 1 0'))).placed).toHaveLength(2);
    const tilted = '1 0 0 0 0.6 0.8 0 -0.8 0.6';
    expect((await placedOf(at(1, 100, 0) + at(2, 130, 0, tilted))).placed).toHaveLength(1);
  });

  it('stay objects of their own in a project with settings, which says who is off the bed', async () => {
    const settings = { [SETTINGS]: '<config></config>' };
    const off = async (items: string) => {
      const plate = await placedOf(items, settings);
      expect(plate.placed).toHaveLength(2);
      return plate.offBed;
    };
    expect(await off(at(1, 100, 0) + at(2, 130, 0))).toBe(false);
    expect(await off(at(1, 100, 0) + at(2, 100, 10))).toBe(true);
    expect(await off(at(1, 100, 0) + at(2, 130, -4))).toBe(true);
  });
});

describe('the clean copy', () => {
  const one = (used: readonly number[]) => new Map(used.map((colour) => [colour, 1]));
  const each = (used: readonly number[]) => new Map(used.map((colour, index) => [colour, index + 1]));
  const textsOf = async (path: string) => {
    const archive = await openArchive(path);
    const texts: Record<string, string> = {};
    for (const name of archive.names()) texts[name] = await archive.text(name);
    archive.close();
    return texts;
  };

  it('of every example reads as the plate it was made from, with four files of its own', async () => {
    for (const example of EXAMPLE_PROJECTS) {
      if ('error' in example.expect) continue;
      for (const wanted of example.expect.plates) {
        const from = file('from.3mf', example.bytes());
        const to = join(dir, `${example.name}-${wanted.number}`);
        const unreadable = example.name === 'painting-unreadable.3mf';
        const copy = await writeCleanCopy({
          from,
          to,
          plate: wanted.number,
          colours: unreadable ? one : each,
        });
        const { plates } = await readProject(to);

        expect(Object.keys(await textsOf(to))).toEqual([
          '[Content_Types].xml',
          '_rels/.rels',
          '3D/3dmodel.model',
          SETTINGS,
        ]);
        expect(plates).toHaveLength(1);
        expect(plates[0]!.placed).toHaveLength(wanted.objects);
        expect(plates[0]!.colours).toEqual(copy.used);
        expect(plates[0]!.shown).toEqual(copy.shown);
        const cuts = plates[0]!.placed
          .flatMap((entry) => entry.object.parts)
          .filter((entry) => entry.kind === 'negative_part');
        expect(cuts).toHaveLength(wanted.negativeParts);
      }
    }
  });

  it('leaves a single object no turn of its own: the slicer would turn it before that one', async () => {
    const turn = '0 1 0 -2 0 0 0 0 -1';
    const items = (count: number) =>
      Array.from({ length: count }, (_, i) => `<item objectid="1" transform="${turn} ${i * 40} 0 9"/>`);
    for (const count of [1, 2]) {
      const from = file('from.3mf', project(model(mesh(1), items(count).join(''))));
      const to = join(dir, `to-${count}`);
      await writeCleanCopy({ from, to, plate: null, colours: one });
      const text = (await textsOf(to))['3D/3dmodel.model']!;
      const turns = (tag: string) =>
        [...text.matchAll(new RegExp(`<${tag} [^>]*transform="([^"]*)"`, 'g'))].map((found) =>
          found[1]!.split(' ').slice(0, 9).map(Number),
        );
      const [none, own] = [[1, 0, 0, 0, 1, 0, 0, 0, 1], turn.split(' ').map(Number)];
      const mirrored = [-1, ...none.slice(1)];
      expect(turns('item')).toEqual(count === 1 ? [none] : [own, own]);
      expect(turns('component')).toEqual([count === 1 ? mirrored : none]);
      const { box } = (await readProject(to)).plates[0]!.placed[0]!;
      expect(box.max.map((value, axis) => value - box.min[axis]!)).toEqual([20, 10, 10]);
    }
  });

  it('writes every object on its own for several copies, each in the middle', async () => {
    const from = file('from.3mf', exampleProject('plates.3mf'));
    const to = join(dir, 'to.3mf');

    const copy = await writeCleanCopy({ from, to, plate: 2, colours: each, apart: true });

    expect(copy).toMatchObject({ printed: 3, single: false, arrange: true });
    const { placed } = (await readProject(to)).plates[0]!;
    // Two of the three are one object of the project.
    expect(new Set(placed.map((entry) => entry.object.id)).size).toBe(3);
    const middles = placed.map(({ box }) => [0, 1].map((axis) => (box.min[axis]! + box.max[axis]!) / 2));
    expect(middles).toEqual([
      [100, 100],
      [100, 100],
      [100, 100],
    ]);
  });

  it('turns a single object about x, y and z in this order, after the turn it has', async () => {
    // Scaled to three different sides, and turned by its author by 90° about x and then about z.
    const from = file(
      'from.3mf',
      project(model(mesh(1), '<item objectid="1" transform="0 2 0 0 0 1 3 0 0 7 7 7"/>')),
    );
    const sizeWith = async (turn: { x: number; y: number; z: number }) => {
      const to = join(dir, `${JSON.stringify(turn).replace(/\W/g, '')}.3mf`);
      await writeCleanCopy({ from, to, plate: null, colours: one, turn });
      const { box } = (await readProject(to)).plates[0]!.placed[0]!;
      return box.max.map((value, axis) => Math.round((value - box.min[axis]!) * 1000) / 1000);
    };
    const [x, y, z] = (await readProject(from)).plates[0]!.placed[0]!.box.max.map((value) => value - 7);
    expect(await sizeWith({ x: 0, y: 0, z: 0 })).toEqual([x, y, z]);
    expect([x, y, z]).toEqual([30, 20, 10]);
    expect(await sizeWith({ x: 90, y: 0, z: 0 })).toEqual([x, z, y]);
    expect(await sizeWith({ x: 0, y: 90, z: 0 })).toEqual([z, y, x]);
    expect(await sizeWith({ x: 90, y: 0, z: 90 })).toEqual([z, x, y]);
  });

  it('keeps colours, painted supports and seams on their triangles when the object is turned or mirrored', async () => {
    const painted =
      '<triangle v1="0" v2="2" v3="1" paint_color="8"/><triangle v1="1" v2="2" v3="3" paint_supports="4"/>' +
      '<triangle v1="0" v2="1" v3="3" paint_seam="8"/><triangle v1="0" v2="3" v3="2"/>';
    for (const [index, transform] of ['0 1 0 0 0 1 1 0 0 7 7 7', '-1 0 0 0 0 1 0 -1 0 7 7 7'].entries()) {
      const item = `<item objectid="1" transform="${transform}"/>`;
      const from = file(`from-${index}.3mf`, project(model(mesh(1, VERTICES, painted), item)));
      const to = join(dir, `to-${index}.3mf`);
      const colours = (used: readonly number[]) => new Map(used.map((colour) => [colour, colour]));
      await writeCleanCopy({ from, to, plate: null, colours, turn: { x: 0, y: 90, z: 0 } });
      const written = [...(await textsOf(to))['3D/3dmodel.model']!.matchAll(/<triangle [^>]*>/g)];
      expect(written.map(([triangle]) => triangle)).toEqual(painted.match(/<triangle [^>]*>/g));
    }
  });

  it('takes no text of the project along: no name, setting, script or picture', async () => {
    const evil = 'EVIL"/><x';
    const text = 'EVIL&quot;/&gt;&lt;x';
    const from = file(
      'from.3mf',
      project(
        model(mesh(1).replace('<object ', `<object name="${text}" `)).replace(
          '<resources>',
          `<metadata name="Title">EVIL</metadata><resources>`,
        ),
        {
          [SETTINGS]: `<config><object id="1"><metadata key="name" value="${text}"/><metadata key="post_process" value="EVIL"/><part id="1" subtype="normal_part"><metadata key="layer_height" value="EVIL"/></part></object></config>`,
          'Metadata/project_settings.config': JSON.stringify({ post_process: [evil] }),
          'Metadata/custom_gcode_per_layer.xml': '<EVIL/>',
          'Metadata/plate_1.png': 'EVIL',
        },
      ),
    );
    const to = join(dir, 'to.3mf');
    await writeCleanCopy({ from, to, plate: null, colours: one });

    expect(Object.values(await textsOf(to)).join('')).not.toContain('EVIL');
  });

  it('is not written beyond its limits, and stops at a cancel', async () => {
    const from = file('from.3mf', exampleProject('cut-out.3mf'));
    const copy = (more: object) =>
      writeCleanCopy({ from, to: join(dir, 'to.3mf'), plate: null, colours: one, ...more });
    expect(await codeOf(copy({ limits: { ...PROJECT_LIMITS, unpackedBytes: 1000 } }))).toBe(
      'project_too_large',
    );
    const cancelled = AbortSignal.abort('cancel');
    await expect(copy({ signal: cancelled })).rejects.toBeDefined();
    expect(readdirSync(dir)).toEqual(['from.3mf']);
  });

  it('reads a large file no more often than the limit allows for a part used often', async () => {
    const root = model(
      `${mesh(1)}<object id="2"><components>${'<component objectid="1"/>'.repeat(60)}</components></object>` +
        `<!--${' '.repeat(50_000)}-->`,
      '<item objectid="2"/>',
    );
    const from = file('from.3mf', project(root));
    const limits = { ...PROJECT_LIMITS, unpackedBytes: 200_000 };
    expect(
      await codeOf(writeCleanCopy({ from, to: join(dir, 'to.3mf'), plate: null, colours: one, limits })),
    ).toBe('project_too_large');
  });

  it('counts what is painted: a small file whose one part is used often would unpack to gigabytes', async () => {
    const paint = `<triangle v1="0" v2="2" v3="1" paint_supports="${'4'.repeat(60_000)}"/>`;
    const often = `<object id="2"><components>${'<component objectid="1"/>'.repeat(40)}</components></object>`;
    for (const kind of ['paint_supports', 'paint_seam']) {
      const from = file(
        `${kind}.3mf`,
        project(
          model(mesh(1, VERTICES, paint.replace('paint_supports', kind)) + often, '<item objectid="2"/>'),
        ),
      );
      const to = join(dir, `${kind}-to.3mf`);
      const limits = { ...PROJECT_LIMITS, unpackedBytes: 2_000_000 };
      expect(await codeOf(writeCleanCopy({ from, to, plate: null, colours: one, limits }))).toBe(
        'project_too_large',
      );
    }
  });

  it('holds little of a large project in memory', { timeout: 60_000 }, async () => {
    const from = join(dir, 'large.3mf');
    const triangles = 300_000;
    const root = model(
      mesh(1, VERTICES, '<triangle v1="0" v2="2" v3="1" paint_supports="4"/>'.repeat(triangles)),
    );
    const out = createWriteStream(from);
    out.end(project(root));
    await new Promise((resolve) => out.on('close', resolve));
    const before = process.memoryUsage().heapUsed;
    let most = 0;
    const timer = setInterval(() => (most = Math.max(most, process.memoryUsage().heapUsed)), 20);
    await writeCleanCopy({ from, to: join(dir, 'to.3mf'), plate: null, colours: one });
    clearInterval(timer);
    expect(statSync(join(dir, 'to.3mf')).size).toBeGreaterThan(1000);
    expect(most - before).toBeLessThan(400 * 1024 * 1024);
  });
});
