// Unsliced 3MF projects as Bambu Studio and OrcaSlicer build them, made here and nobody's model, with what a reader
// has to find in each (docs/SLICING_3MF.md of the main repository, section 4). The bridge and the app read projects
// each with their own code: both test it against these files.
//
// The same file stands in both repositories (`src/shared/example-projects.ts`) and depends on nothing, so that it runs
// in Node, in a worker and in the browser. What it writes is the same byte for byte everywhere, and a test in each
// repository compares it with `EXAMPLE_PROJECTS_SHA256`: whoever changes an example copies the file into the other
// repository, with the new sum. `scripts/write-example-projects.mjs` writes the files into a folder.

/** What a reader finds: the plates with something to print, or the code of the failure. */
export type ExampleExpectation =
  | { plates: { number: number; objects: number; colours: number[]; negativeParts: number }[] }
  | { error: 'project_invalid' | 'project_unsupported' | 'project_sliced' };

export type ExampleProject = {
  name: string;
  about: string;
  expect: ExampleExpectation;
  bytes(): Uint8Array;
};

/** SHA-256 over every example's bytes, one after the other in the order of the list. */
export const EXAMPLE_PROJECTS_SHA256 = '9f2e2331f9c47942ba96d348c5189116714925d4ea5cb15e416bec898c8791cd';

// --- a ZIP archive without compression --------------------------------------------------------------------------------

const CRC_TABLE = Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
  return value >>> 0;
});

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = (CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8)) >>> 0;
  return (crc ^ 0xffffffff) >>> 0;
}

function numbers(...fields: [value: number, bytes: 2 | 4][]): Uint8Array {
  const out: number[] = [];
  for (const [value, bytes] of fields)
    for (let index = 0; index < bytes; index += 1) out.push((value >>> (8 * index)) & 0xff);
  return Uint8Array.from(out);
}

function join(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function zip(files: Record<string, string>): Uint8Array {
  const encoder = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const nameBytes = encoder.encode(name);
    const data = encoder.encode(text);
    const sizes: [number, 2 | 4][] = [
      [crc32(data), 4],
      [data.length, 4],
      [data.length, 4],
      [nameBytes.length, 2],
      [0, 2],
    ];
    // Version 2.0, no flags, stored, 1980-01-01 00:00.
    const local = numbers([0x04034b50, 4], [20, 2], [0, 2], [0, 2], [0, 2], [0x21, 2], ...sizes);
    locals.push(local, nameBytes, data);
    centrals.push(
      numbers(
        [0x02014b50, 4],
        [20, 2],
        [20, 2],
        [0, 2],
        [0, 2],
        [0, 2],
        [0x21, 2],
        ...sizes,
        [0, 2],
        [0, 2],
        [0, 2],
        [0, 4],
        [offset, 4],
      ),
      nameBytes,
    );
    offset += local.length + nameBytes.length + data.length;
  }
  const directory = join(centrals);
  const count = Object.keys(files).length;
  const end = numbers(
    [0x06054b50, 4],
    [0, 2],
    [0, 2],
    [count, 2],
    [count, 2],
    [directory.length, 4],
    [offset, 4],
    [0, 2],
  );
  return join([...locals, directory, end]);
}

// --- the parts of a project -------------------------------------------------------------------------------------------

type Point = readonly [number, number, number];
const HEAD = '<?xml version="1.0" encoding="UTF-8"?>\n';

/** The twelve triangles of a box: bottom, top, front (y small), back, left (x small), right, two each. */
const BOX_TRIANGLES: readonly Point[] = [
  [0, 2, 1],
  [1, 2, 3],
  [4, 5, 6],
  [5, 7, 6],
  [0, 1, 4],
  [1, 5, 4],
  [2, 6, 3],
  [3, 6, 7],
  [0, 4, 2],
  [2, 4, 6],
  [1, 3, 5],
  [3, 7, 5],
];

/** A box from corner to corner; `paint`: a triangle's number and its `paint_color`. */
function box([x0, y0, z0]: Point, [x1, y1, z1]: Point, paint: Record<number, string> = {}): string {
  const vertices = [z0, z1].flatMap((z) => [y0, y1].flatMap((y) => [x0, x1].map((x) => [x, y, z] as const)));
  return (
    '<mesh><vertices>' +
    vertices.map(([x, y, z]) => `<vertex x="${x}" y="${y}" z="${z}"/>`).join('') +
    '</vertices><triangles>' +
    BOX_TRIANGLES.map(([a, b, c], index) => {
      const colour = paint[index] === undefined ? '' : ` paint_color="${paint[index]}"`;
      return `<triangle v1="${a}" v2="${b}" v3="${c}"${colour}/>`;
    }).join('') +
    '</triangles></mesh>'
  );
}

const object = (id: number, content: string, type = 'model') =>
  `<object id="${id}" type="${type}">${content}</object>`;
const assembly = (id: number, parts: readonly (number | string)[]) =>
  object(
    id,
    `<components>${parts
      .map((part) => (typeof part === 'number' ? `<component objectid="${part}"/>` : part))
      .join('')}</components>`,
  );
const item = (id: number, x: number, y: number, more = 'printable="1"') =>
  `<item objectid="${id}" transform="1 0 0 0 1 0 0 0 1 ${x} ${y} 0" ${more}/>`;

const itemAt = (id: number, x: number, y: number, z: number) =>
  `<item objectid="${id}" transform="1 0 0 0 1 0 0 0 1 ${x} ${y} ${z}"/>`;

const model = (resources: readonly string[], items: readonly string[], more = 'unit="millimeter"') =>
  `${HEAD}<model ${more} xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" ` +
  'xmlns:BambuStudio="http://schemas.bambulab.com/package/2021" ' +
  'xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06">' +
  '<metadata name="Application">BambuStudio-02.04.00.70</metadata>' +
  '<metadata name="BambuStudio:3mfVersion">1</metadata>' +
  `<resources>${resources.join('')}</resources><build>${items.join('')}</build></model>\n`;

const metadata = (values: Record<string, string | number>) =>
  Object.entries(values)
    .map(([key, value]) => `<metadata key="${key}" value="${value}"/>`)
    .join('');
const part = (id: number, kind: string, values: Record<string, string | number> = {}) =>
  `<part id="${id}" subtype="${kind}">${metadata({ name: 'part', ...values })}</part>`;
const objectSettings = (id: number, parts: readonly string[], extruder = 1) =>
  `<object id="${id}">${metadata({ name: 'object', extruder })}${parts.join('')}</object>`;
const plate = (number: number, instances: readonly (readonly [number, number])[]) =>
  `<plate>${metadata({ plater_id: number, plater_name: '', locked: 'false' })}${instances
    .map(
      ([id, instance]) =>
        `<model_instance>${metadata({ object_id: id, instance_id: instance })}</model_instance>`,
    )
    .join('')}</plate>`;
const settings = (content: readonly string[]) => `${HEAD}<config>${content.join('')}</config>\n`;

function project(rootModel: string, more: Record<string, string> = {}): Uint8Array {
  return zip({
    '[Content_Types].xml':
      `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>\n',
    '_rels/.rels':
      `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      '<Relationship Target="/3D/3dmodel.model" Id="rel-1" ' +
      'Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>\n',
    '3D/3dmodel.model': rootModel,
    ...more,
  });
}

const MODEL_SETTINGS = 'Metadata/model_settings.config';
const PROJECT_SETTINGS = 'Metadata/project_settings.config';

/** The look of the project's filaments, and settings of its author. */
const projectSettings = (colours: readonly string[], more: Record<string, unknown> = {}) =>
  `${JSON.stringify({
    filament_colour: colours,
    filament_type: colours.map(() => 'PLA'),
    printer_settings_id: 'Bambu Lab X1 Carbon 0.4 nozzle',
    layer_height: '0.28',
    wall_loops: '7',
    sparse_infill_density: '90%',
    enable_support: '1',
    brim_type: 'no_brim',
    ...more,
  })}\n`;

/** 40 × 40 × 20 mm, its middle at the origin, and a square rod of 20 mm straight through it. */
const BLOCK = [[-20, -20, 0] as Point, [20, 20, 20] as Point] as const;
const ROD = [[-10, -10, -5] as Point, [10, 10, 25] as Point] as const;
const block = (id: number, paint?: Record<number, string>) => object(id, box(...BLOCK, paint));
const rod = (id: number) => object(id, box(...ROD));

/** `count` coloured parts: a block in colour 1 and flat tiles on it in colours 2, 3, … */
function tiles(count: number): Uint8Array {
  const parts = [block(1)];
  const about = [part(1, 'normal_part')];
  for (let colour = 2; colour <= count; colour += 1) {
    const x = -18 + (colour - 2) * 9;
    parts.push(object(colour, box([x, -18, 20], [x + 8, 18, 22])));
    about.push(part(colour, 'normal_part', { extruder: colour }));
  }
  const id = count + 1;
  return project(
    model(
      [
        ...parts,
        assembly(
          id,
          about.map((_, index) => index + 1),
        ),
      ],
      [item(id, 128, 128)],
    ),
    {
      [MODEL_SETTINGS]: settings([objectSettings(id, about), plate(1, [[id, 0]])]),
      [PROJECT_SETTINGS]: projectSettings(
        ['#FFFFFF', '#000000', '#FF0000', '#0000FF', '#00AA00', '#FFCC00'].slice(0, count),
      ),
    },
  );
}

export const EXAMPLE_PROJECTS: readonly ExampleProject[] = [
  {
    name: 'cut-out.3mf',
    about:
      'A block with a square hole: a negative part through it. The author’s settings and a script beside it',
    expect: { plates: [{ number: 1, objects: 1, colours: [1], negativeParts: 1 }] },
    bytes: () =>
      project(model([block(1), rod(2), assembly(3, [1, 2])], [item(3, 128, 128)]), {
        [MODEL_SETTINGS]: settings([
          objectSettings(3, [part(1, 'normal_part'), part(2, 'negative_part')]),
          plate(1, [[3, 0]]),
        ]),
        [PROJECT_SETTINGS]: projectSettings(['#8E9089'], {
          post_process: ['echo EXAMPLE_SCRIPT'],
          layer_change_gcode: '; EXAMPLE_GCODE',
        }),
      }),
  },
  {
    name: 'modifier.3mf',
    about:
      'A block with a modifier part in its middle that has an infill of its own, a support blocker and enforcer',
    expect: { plates: [{ number: 1, objects: 1, colours: [1], negativeParts: 0 }] },
    bytes: () =>
      project(model([block(1), rod(2), rod(3), rod(4), assembly(5, [1, 2, 3, 4])], [item(5, 128, 128)]), {
        [MODEL_SETTINGS]: settings([
          objectSettings(5, [
            part(1, 'normal_part'),
            part(2, 'modifier_part', { sparse_infill_density: '100%' }),
            part(3, 'support_blocker'),
            part(4, 'support_enforcer'),
          ]),
          plate(1, [[5, 0]]),
        ]),
      }),
  },
  {
    name: 'plates.3mf',
    about:
      'Four plates: the block with its hole; two blocks, one placed twice, and one not to be printed; an empty one; one whose only object is not to be printed',
    expect: {
      plates: [
        { number: 1, objects: 1, colours: [1], negativeParts: 1 },
        { number: 2, objects: 3, colours: [1, 2], negativeParts: 0 },
      ],
    },
    bytes: () =>
      project(
        model(
          [
            block(1),
            rod(2),
            assembly(3, [1, 2]),
            block(4),
            assembly(5, [4]),
            block(6),
            assembly(7, [6]),
            block(8),
            assembly(9, [8]),
          ],
          [
            item(3, 128, 128),
            item(5, 380, 80),
            item(5, 380, 180),
            item(7, 480, 80),
            item(9, 480, 180, 'printable="0"'),
            item(9, 435, -180, 'printable="0"'),
          ],
        ),
        {
          [MODEL_SETTINGS]: settings([
            objectSettings(3, [part(1, 'normal_part'), part(2, 'negative_part')]),
            objectSettings(5, [part(4, 'normal_part')]),
            objectSettings(7, [part(6, 'normal_part')], 2),
            objectSettings(9, [part(8, 'normal_part')], 3),
            plate(1, [[3, 0]]),
            plate(2, [
              [5, 0],
              [5, 1],
              [7, 0],
              [9, 0],
            ]),
            plate(3, []),
            plate(4, [[9, 1]]),
          ]),
          [PROJECT_SETTINGS]: projectSettings(['#FFFFFF', '#1A1A1A', '#FF0000']),
        },
      ),
  },
  {
    name: 'two-colours.3mf',
    about: 'A block in colour 1 with a tile on it in colour 2',
    expect: { plates: [{ number: 1, objects: 1, colours: [1, 2], negativeParts: 0 }] },
    bytes: () => tiles(2),
  },
  {
    name: 'painted.3mf',
    about:
      'A block in colour 1 with a side painted in colour 2 and one in colour 3, a hole through it and a tile in colour 4',
    expect: { plates: [{ number: 1, objects: 1, colours: [1, 2, 3, 4], negativeParts: 1 }] },
    bytes: () =>
      project(
        model(
          [
            block(1, { 4: '8', 5: '8', 6: '0C', 7: '0C' }),
            rod(2),
            object(3, box([-20, -20, 20], [-12, 20, 22])),
            assembly(4, [1, 2, 3]),
          ],
          [item(4, 128, 128)],
        ),
        {
          [MODEL_SETTINGS]: settings([
            objectSettings(4, [
              part(1, 'normal_part'),
              part(2, 'negative_part'),
              part(3, 'normal_part', { extruder: 4 }),
            ]),
            plate(1, [[4, 0]]),
          ]),
          [PROJECT_SETTINGS]: projectSettings(['#FFFFFF', '#1A1A1A', '#FF0000', '#0000FF']),
        },
      ),
  },
  {
    name: 'six-colours.3mf',
    about: 'A block with five tiles, six colours: more than one AMS has slots',
    expect: { plates: [{ number: 1, objects: 1, colours: [1, 2, 3, 4, 5, 6], negativeParts: 0 }] },
    bytes: () => tiles(6),
  },
  {
    name: 'painting-unreadable.3mf',
    about: 'A painted side nobody can read: the plate uses every colour of the project',
    expect: { plates: [{ number: 1, objects: 1, colours: [1, 2, 3], negativeParts: 0 }] },
    bytes: () =>
      project(model([block(1, { 4: 'xyz' }), assembly(2, [1])], [item(2, 128, 128)]), {
        [MODEL_SETTINGS]: settings([objectSettings(2, [part(1, 'normal_part')]), plate(1, [[2, 0]])]),
        [PROJECT_SETTINGS]: projectSettings(['#FFFFFF', '#1A1A1A', '#FF0000']),
      }),
  },
  {
    name: 'model-files.3mf',
    about: 'As Bambu Studio saves: the meshes in model files of their own, in their places',
    expect: { plates: [{ number: 1, objects: 1, colours: [1, 2], negativeParts: 0 }] },
    bytes: () =>
      project(
        model(
          [
            assembly(5, [
              '<component p:path="/3D/Objects/first.model" objectid="1" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>',
              '<component p:path="/3D/Objects/second.model" objectid="2" transform="0 1 0 -1 0 0 0 0 1 0 0 20"/>',
            ]),
          ],
          [item(5, 128, 128)],
        ),
        {
          '3D/Objects/first.model': model([block(1)], []),
          '3D/Objects/second.model': model([object(2, box([-18, -4, 0], [18, 4, 2]))], []),
          [MODEL_SETTINGS]: settings([
            objectSettings(5, [part(1, 'normal_part'), part(2, 'normal_part', { extruder: 2 })]),
            plate(1, [[5, 0]]),
          ]),
          [PROJECT_SETTINGS]: projectSettings(['#FFFFFF', '#1A1A1A']),
        },
      ),
  },
  {
    name: 'plain.3mf',
    about: 'A plain 3MF without any settings, in centimetres: one plate with everything on it',
    expect: { plates: [{ number: 1, objects: 2, colours: [1], negativeParts: 0 }] },
    bytes: () =>
      project(
        model(
          [object(1, box([0, 0, 0], [2, 2, 1])), object(2, box([0, 0, 0], [3, 1, 1]))],
          ['<item objectid="1"/>', '<item objectid="2" transform="1 0 0 0 1 0 0 0 1 4 0 0"/>'],
          'unit="centimeter"',
        ),
      ),
  },
  {
    name: 'sliced.3mf',
    about: 'A project that was sliced already',
    expect: { error: 'project_sliced' },
    bytes: () =>
      project(model([block(1)], [item(1, 128, 128)]), { 'Metadata/plate_1.gcode': '; no G-code\n' }),
  },
  {
    name: 'unknown-part.3mf',
    about: 'A part of a kind nobody knows: refused, never taken for a normal one',
    expect: { error: 'project_unsupported' },
    bytes: () =>
      project(model([block(1), rod(2), assembly(3, [1, 2])], [item(3, 128, 128)]), {
        [MODEL_SETTINGS]: settings([
          objectSettings(3, [part(1, 'normal_part'), part(2, 'mirror_part')]),
          plate(1, [[3, 0]]),
        ]),
      }),
  },
  {
    name: 'prusa.3mf',
    about: 'A project of PrusaSlicer with a cut-out, which it keeps in a way of its own',
    expect: { error: 'project_unsupported' },
    bytes: () =>
      project(model([block(1)], [item(1, 128, 128)]), {
        'Metadata/Slic3r_PE_model.config': settings([
          '<object id="1"><volume firstid="0" lastid="11">' +
            '<metadata type="volume" key="volume_type" value="NegativeVolume"/></volume></object>',
        ]),
      }),
  },
  {
    name: 'doctype.3mf',
    about: 'A model with a DOCTYPE',
    expect: { error: 'project_invalid' },
    bytes: () =>
      project(
        model([block(1)], [item(1, 128, 128)]).replace(HEAD, `${HEAD}<!DOCTYPE model [<!ENTITY a "a">]>\n`),
      ),
  },
  {
    name: 'circular.3mf',
    about: 'Two objects that contain each other',
    expect: { error: 'project_invalid' },
    bytes: () => project(model([assembly(1, [2]), assembly(2, [1])], [item(1, 128, 128)])),
  },
  {
    name: 'missing-object.3mf',
    about: 'A plate that names an object the model lacks',
    expect: { error: 'project_invalid' },
    bytes: () =>
      project(model([block(1)], [item(1, 128, 128)]), { [MODEL_SETTINGS]: settings([plate(1, [[9, 0]])]) }),
  },
  {
    name: 'prusa-plain.3mf',
    about: 'A project of PrusaSlicer without anything special: read as a plain 3MF',
    expect: { plates: [{ number: 1, objects: 1, colours: [1], negativeParts: 0 }] },
    bytes: () =>
      project(model([block(1)], [item(1, 128, 128)]), {
        'Metadata/Slic3r_PE.config': '; generated by PrusaSlicer\n; post_process = echo EXAMPLE_SCRIPT\n',
        'Metadata/Slic3r_PE_model.config': settings([
          '<object id="1"><metadata type="object" key="name" value="block"/><volume firstid="0" lastid="11">' +
            '<metadata type="volume" key="volume_type" value="ModelPart"/></volume></object>',
        ]),
      }),
  },
  {
    name: 'prusa-painted.3mf',
    about: 'A project of PrusaSlicer with a side painted in its own way',
    expect: { error: 'project_unsupported' },
    bytes: () =>
      project(
        model([block(1)], [item(1, 128, 128)])
          .replace('<model ', '<model xmlns:slic3rpe="http://schemas.slic3r.org/3mf/2017/06" ')
          .replace('<triangle ', '<triangle slic3rpe:mmu_segmentation="8" '),
        { 'Metadata/Slic3r_PE.config': '; generated by PrusaSlicer\n' },
      ),
  },
  {
    name: 'mesh-twice.3mf',
    about:
      'A block and the same rod twice in it, once cut out and once a tile in colour 2: the settings say each use in its order',
    expect: { plates: [{ number: 1, objects: 1, colours: [1, 2], negativeParts: 1 }] },
    bytes: () =>
      project(
        model(
          [
            block(1),
            rod(2),
            '<object id="3" type="model"><components><component objectid="1"/><component objectid="2"/>' +
              '<component objectid="2" transform="1 0 0 0 1 0 0 0 1 40 0 5"/></components></object>',
          ],
          [item(3, 128, 128)],
        ),
        {
          [MODEL_SETTINGS]: settings([
            objectSettings(3, [
              part(1, 'normal_part'),
              part(2, 'negative_part'),
              part(2, 'normal_part', { extruder: 2 }),
            ]),
            plate(1, [[3, 0]]),
          ]),
          [PROJECT_SETTINGS]: projectSettings(['#FFFFFF', '#1A1A1A']),
        },
      ),
  },
  {
    name: 'stacked.3mf',
    about:
      'A plain 3MF as CAD programs write it, a base and a knob standing on it as two objects: read as one object with two parts',
    expect: { plates: [{ number: 1, objects: 1, colours: [1], negativeParts: 0 }] },
    bytes: () =>
      project(
        model(
          [block(1), object(2, box([-5, -5, 0], [5, 5, 15]))],
          [item(1, 100, 100), itemAt(2, 100, 100, 20)],
        ),
      ),
  },
  {
    name: 'floating.3mf',
    about: 'A project with settings whose second object floats above the first: both stay, and it is said',
    expect: { plates: [{ number: 1, objects: 2, colours: [1], negativeParts: 0 }] },
    bytes: () =>
      project(
        model(
          [block(1), assembly(2, [1]), rod(3), assembly(4, [3])],
          [item(2, 100, 100), itemAt(4, 100, 100, 25)],
        ),
        {
          [MODEL_SETTINGS]: settings([
            objectSettings(2, [part(1, 'normal_part')]),
            objectSettings(4, [part(3, 'normal_part')]),
            plate(1, [
              [2, 0],
              [4, 0],
            ]),
          ]),
        },
      ),
  },
  {
    name: 'empty-object.3mf',
    about: 'A block beside an object without a triangle, which is left out',
    expect: { plates: [{ number: 1, objects: 1, colours: [1], negativeParts: 0 }] },
    bytes: () =>
      project(
        model(
          [block(1), object(2, '<mesh><vertices></vertices><triangles></triangles></mesh>')],
          [item(1, 100, 100), item(2, 160, 100)],
        ),
      ),
  },
  {
    name: 'settings-case.3mf',
    about: 'A block with a hole, its settings under a name in small letters: found all the same',
    expect: { plates: [{ number: 1, objects: 1, colours: [1], negativeParts: 1 }] },
    bytes: () =>
      project(model([block(1), rod(2), assembly(3, [1, 2])], [item(3, 128, 128)]), {
        [MODEL_SETTINGS.toLowerCase()]: settings([
          objectSettings(3, [part(1, 'normal_part'), part(2, 'negative_part')]),
          plate(1, [[3, 0]]),
        ]),
      }),
  },
  {
    name: 'settings-mismatch.3mf',
    about: 'Settings that name a cut-out the object does not have: refused, it would be printed filled',
    expect: { error: 'project_invalid' },
    bytes: () =>
      project(model([block(1), rod(2), assembly(3, [1, 2])], [item(3, 128, 128)]), {
        [MODEL_SETTINGS]: settings([
          objectSettings(3, [part(1, 'normal_part'), part(7, 'negative_part')]),
          plate(1, [[3, 0]]),
        ]),
      }),
  },
  {
    name: 'support-below.3mf',
    about: 'A plain 3MF with a support object two levels down: refused, it is nothing to print',
    expect: { error: 'project_unsupported' },
    bytes: () =>
      project(
        model(
          [block(1), object(2, box(...ROD), 'support'), assembly(3, [1, 2]), assembly(4, [3])],
          [item(4, 128, 128)],
        ),
      ),
  },
];

/** An example by its name. */
export function exampleProject(name: string): Uint8Array {
  const found = EXAMPLE_PROJECTS.find((entry) => entry.name === name);
  if (!found) throw new Error(`There is no example ${name}`);
  return found.bytes();
}
