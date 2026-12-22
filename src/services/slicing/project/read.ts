// Reads an unsliced 3MF project of Bambu Studio or OrcaSlicer (docs/SLICING_3MF.md of the main repository, section 4):
// its plates, the parts of their objects with their kinds and places, and the colours each plate uses. The file is a
// stranger's; the models are read as they are unpacked and only counted and measured here (`copy.ts` reads them again
// to write the clean copy). No Hono, no database.
//
// The app reads the same file in the browser to show it. Both follow the same rules, and both are tested against the
// projects of `src/shared/example-projects.ts`; what the browser says is never trusted.

import { SLICING_MAX_COLOUR, SLICING_MAX_PLATE } from '../../../shared/slicing.ts';
import { openArchive, PROJECT_LIMITS, type Archive, type ProjectLimits } from './archive.ts';
import { invalid, ProjectError, unsupported } from './error.ts';
import {
  addBox,
  addPlacedBox,
  addPoint,
  combine,
  emptyBox,
  finite,
  heightIsExact,
  IDENTITY,
  matrixOf,
  type Box,
  type Matrix,
} from './matrix.ts';
import { paintedColours } from './paint.ts';
import { attributes, readXml } from './xml.ts';

export const PART_KINDS = [
  'normal_part',
  'negative_part',
  'modifier_part',
  'support_blocker',
  'support_enforcer',
] as const;
export type PartKind = (typeof PART_KINDS)[number];

/** The kinds that are printed in a colour. */
const hasColour = (kind: PartKind) => kind === 'normal_part' || kind === 'modifier_part';

export type Mesh = {
  /** Its `.model` file and its id there. */
  file: string;
  id: number;
  /** mm per unit of its file. */
  unit: number;
  vertices: number;
  triangles: number;
  /** Characters of what is painted on them: colours, supports and seams. */
  paintChars: number;
  /** In mm. */
  box: Box;
  /** The colours painted on it, without 0 (the part's own). */
  painted: Set<number>;
  /** A triangle whose painting cannot be read. */
  paintUnreadable: boolean;
  /** Whether something of it shows the part's own colour. */
  ownColourShows: boolean;
};

/** A part of an object: a mesh in its place there. */
export type Part = { mesh: Mesh; kind: PartKind; colour: number; matrix: Matrix };
export type ProjectObject = { id: number; parts: Part[] };
/** An object where it lies on a plate, in the coordinates of the whole project. */
export type Placed = {
  object: ProjectObject;
  matrix: Matrix;
  /** Around what is printed of it, there; infinite for an object that prints nothing (a lone cut-out). */
  box: Box;
};

export type Plate = {
  number: number;
  placed: Placed[];
  /** The project's filament numbers it uses, ascending. */
  colours: number[];
  /**
   * Those that have to be in a sliced result. The rest may be hidden: the own colour of a part painted all over, a
   * modifier that touches nothing.
   */
  shown: number[];
  /** Its painting cannot be read: it can be printed in one colour only. */
  paintUnreadable: boolean;
  /** An object of a project with settings that does not stand on the bed: above it, or partly below. */
  offBed: boolean;
};

export type Project = { plates: Plate[] };

type RawObject = {
  file: string;
  id: number;
  /** Of the type `model`; no text of the file is kept, it would keep the piece of the file it was cut from. */
  isModel: boolean;
  mesh: Mesh | null;
  components: { file: string; id: number; matrix: Matrix }[];
};
type ModelFile = {
  objects: Map<number, RawObject>;
  items: { id: number; matrix: Matrix; printable: boolean }[];
};

const UNITS: Record<string, number> = {
  micron: 0.001,
  millimeter: 1,
  centimeter: 10,
  inch: 25.4,
  foot: 304.8,
  meter: 1000,
};

const ROOT_RELATIONSHIPS = '_rels/.rels';
const MODEL_RELATIONSHIP = 'http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel';
const MODEL_SETTINGS = 'Metadata/model_settings.config';
const PROJECT_SETTINGS = 'Metadata/project_settings.config';
/** The settings of the parts as PrusaSlicer and its relatives write them (`Slic3r_PE_model.config`, …). */
const isPrusaSettings = (name: string) => {
  const [folder, file, ...deeper] = name.toLowerCase().split('/');
  return (
    folder === 'metadata' && deeper.length === 0 && !!file?.endsWith('_model.config') && file.includes('slic')
  );
};
/** Their painting on a triangle: colours and supports. A painted seam is only looks, and is left out. */
const PRUSA_PAINTING = ['mmu_segmentation', 'custom_supports'];
const SLICED = /^Metadata\/plate_\d+\.gcode$/i;
/** Components of components, and all the parts of a project together. */
const MAX_NESTING = 8;
const MAX_PARTS = 5000;
/** Objects and components in all model files together, used or not. */
const MAX_OBJECTS = 20_000;
const MAX_COMPONENTS = 20_000;
/** The parts of every object on every plate, each as often as it is placed. */
const MAX_PLACED_PARTS = 50_000;
/** A larger file of the project's settings is no hint any more. */
const MAX_HINT_BYTES = 1024 * 1024;
/** mm an object may be off the bed and still stand on it. */
const ON_BED_MM = 0.05;

/** A whole number from `min` on, as an id or a colour is one. */
export function whole(text: string | undefined, min: number, max = 2 ** 31 - 1): number {
  const value = text !== undefined && /^\s*\d{1,10}\s*$/.test(text) ? Number(text) : Number.NaN;
  if (!(value >= min && value <= max)) throw invalid('an id or a number of the project is none');
  return value;
}

/** An attribute by its name without the prefix, which every file may choose. */
const local = (found: Map<string, string>, name: string) => {
  for (const [key, value] of found) if (key === name || key.endsWith(`:${name}`)) return value;
  return undefined;
};

/** The name of an entry as the project writes it, from the root. */
const entryName = (target: string) => target.replace(/\\/g, '/').replace(/^\/+/, '');

/** A small file, its size checked before it is unpacked. */
async function* textOf(archive: Archive, name: string): AsyncIterable<Uint8Array> {
  yield Buffer.from(await archive.text(name), 'utf8');
}

async function rootModel(archive: Archive): Promise<string> {
  if (!archive.has(ROOT_RELATIONSHIPS)) throw invalid('the archive is no 3MF');
  const targets: string[] = [];
  await readXml(textOf(archive, ROOT_RELATIONSHIPS), {
    open(name, raw) {
      if (name !== 'Relationship') return;
      const found = attributes(raw);
      if (found.get('Type') === MODEL_RELATIONSHIP) targets.push(found.get('Target') ?? '');
    },
    close() {},
  });
  if (targets.length !== 1) throw invalid('the archive does not name one model');
  return entryName(targets[0]!);
}

async function readModel(
  archive: Archive,
  file: string,
  isRoot: boolean,
  known: { objects: number; components: number },
): Promise<ModelFile> {
  const objects: ModelFile['objects'] = new Map();
  const items: ModelFile['items'] = [];
  let unit = 1;
  let object: RawObject | null = null;
  let mesh: Mesh | null = null;
  await readXml(archive.read(file), {
    open(name, raw) {
      // The two that make up nearly all of a model come first.
      if (name === 'vertex' && mesh) {
        const at = attributes(raw);
        mesh.vertices += 1;
        addPoint(
          mesh.box,
          finite(at.get('x')) * unit,
          finite(at.get('y')) * unit,
          finite(at.get('z')) * unit,
        );
        return;
      }
      if (name === 'triangle' && mesh) {
        const at = attributes(raw);
        mesh.triangles += 1;
        // The vertices of a mesh stand before its triangles.
        for (const corner of ['v1', 'v2', 'v3']) whole(at.get(corner), 0, mesh.vertices - 1);
        if (at.size > 3 && PRUSA_PAINTING.some((painting) => local(at, painting)))
          throw unsupported('a painted project of PrusaSlicer, whose painting the bridge does not read');
        for (const kind of ['paint_color', 'paint_supports', 'paint_seam'])
          mesh.paintChars += at.get(kind)?.length ?? 0;
        const paint = at.get('paint_color');
        if (paint === undefined || paint === '') {
          mesh.ownColourShows = true;
          return;
        }
        const colours = paintedColours(paint);
        if (colours === null) mesh.paintUnreadable = mesh.ownColourShows = true;
        else
          for (const colour of colours) {
            if (colour === 0) mesh.ownColourShows = true;
            else mesh.painted.add(colour);
          }
        return;
      }
      if (name === 'model') {
        const said = attributes(raw).get('unit') ?? 'millimeter';
        if (!Object.hasOwn(UNITS, said)) throw invalid('the unit of a model is unknown');
        unit = UNITS[said]!;
      } else if (name === 'object') {
        const at = attributes(raw);
        const id = whole(at.get('id'), 1);
        if (object || objects.has(id)) throw invalid('an object stands twice in a model');
        known.objects += 1;
        if (known.objects > MAX_OBJECTS) throw unsupported('too many objects');
        object = { file, id, isModel: (at.get('type') ?? 'model') === 'model', mesh: null, components: [] };
        objects.set(id, object);
      } else if (name === 'mesh' && object) {
        if (object.mesh) throw invalid('an object has two meshes');
        mesh = {
          file,
          id: object.id,
          unit,
          vertices: 0,
          triangles: 0,
          paintChars: 0,
          box: emptyBox(),
          painted: new Set(),
          paintUnreadable: false,
          ownColourShows: false,
        };
        object.mesh = mesh;
      } else if (name === 'component' && object) {
        const at = attributes(raw);
        const path = local(at, 'path');
        if (path !== undefined && !isRoot) throw unsupported('a model file names another one');
        known.components += 1;
        if (known.components > MAX_COMPONENTS) throw unsupported('too many parts');
        object.components.push({
          file: path === undefined ? file : archive.own(entryName(path)),
          id: whole(at.get('objectid'), 1),
          matrix: matrixOf(at.get('transform'), unit),
        });
      } else if (name === 'item' && isRoot) {
        const at = attributes(raw);
        if (local(at, 'path') !== undefined)
          throw unsupported('an object of another model file on the plate');
        items.push({
          id: whole(at.get('objectid'), 1),
          matrix: matrixOf(at.get('transform'), unit),
          printable: local(at, 'printable') !== '0',
        });
        if (items.length > MAX_PARTS) throw unsupported('too many objects');
      }
    },
    close(name) {
      if (name === 'object') object = null;
      else if (name === 'mesh') mesh = null;
    },
  });
  return { objects, items };
}

type PartSettings = { kind: PartKind; colour: number | null };
/** The parts by the id of their mesh: a mesh used several times in an object has an entry per use, in their order. */
type ObjectSettings = { colour: number | null; parts: Map<number, PartSettings[]> };
type Instance = { object: number; instance: number };
type Settings = {
  /** Whether the project has the file at all; without it, it is a plain 3MF. */
  there: boolean;
  objects: Map<number, ObjectSettings>;
  /** `null`: the file lists none. */
  plates: { number: number; instances: Instance[] }[] | null;
};

/** A filament number of the settings; 0 is "the default". */
const colourOf = (value: string | undefined) => {
  const colour = whole(value, 0, SLICING_MAX_COLOUR);
  return colour === 0 ? null : colour;
};

async function readSettings(archive: Archive): Promise<Settings> {
  const file = archive.find(MODEL_SETTINGS);
  const settings: Settings = { there: file !== null, objects: new Map(), plates: null };
  if (file === null) return settings;
  // What the reader is inside of; one holder, so that both handlers see the same.
  const inside: {
    object: ObjectSettings | null;
    part: PartSettings | null;
    plate: { number: number | null; instances: Instance[] } | null;
    instance: { object: number | null; instance: number } | null;
  } = { object: null, part: null, plate: null, instance: null };
  await readXml(textOf(archive, file), {
    open(name, raw) {
      if (name === 'object') {
        const id = whole(attributes(raw).get('id'), 1);
        if (settings.objects.has(id)) throw invalid('an object stands twice in the settings');
        inside.object = { colour: null, parts: new Map() };
        settings.objects.set(id, inside.object);
      } else if (name === 'part' && inside.object) {
        const at = attributes(raw);
        const said = at.get('subtype') ?? 'normal_part';
        const kind = PART_KINDS.find((known) => known === said);
        if (!kind) throw unsupported('a part of a kind the bridge does not know');
        const id = whole(at.get('id'), 0);
        inside.part = { kind, colour: null };
        const uses = inside.object.parts.get(id);
        if (uses) uses.push(inside.part);
        else inside.object.parts.set(id, [inside.part]);
      } else if (name === 'plate') {
        inside.plate = { number: null, instances: [] };
      } else if (name === 'model_instance' && inside.plate) {
        inside.instance = { object: null, instance: 0 };
      } else if (name === 'metadata') {
        const at = attributes(raw);
        const key = at.get('key');
        const value = at.get('value');
        if (inside.instance) {
          if (key === 'object_id') inside.instance.object = whole(value, 1);
          else if (key === 'instance_id') inside.instance.instance = whole(value, 0);
        } else if (inside.plate) {
          if (key === 'plater_id') inside.plate.number = whole(value, 1, SLICING_MAX_PLATE);
        } else if (key === 'extruder') {
          if (inside.part) inside.part.colour = colourOf(value);
          else if (inside.object) inside.object.colour = colourOf(value);
        }
      }
    },
    close(name) {
      if (name === 'object') inside.object = null;
      else if (name === 'part') inside.part = null;
      else if (name === 'model_instance' && inside.plate && inside.instance) {
        const { object, instance } = inside.instance;
        if (object === null) throw invalid('a plate names no object');
        inside.plate.instances.push({ object, instance });
        inside.instance = null;
      } else if (name === 'plate' && inside.plate) {
        const { number, instances } = inside.plate;
        inside.plate = null;
        if (number === null) throw invalid('a plate has no number');
        settings.plates ??= [];
        if (settings.plates.some((known) => known.number === number))
          throw invalid('a plate stands twice in the settings');
        settings.plates.push({ number, instances });
      }
    },
  });
  return settings;
}

/**
 * PrusaSlicer keeps the parts of an object as ranges of the triangles of one mesh, and says only in its own settings
 * what each is. Without a special one the project is a plain 3MF; read as that, a cut-out would be filled and a second
 * colour lost without a word, so a project with one is refused.
 */
async function refuseSpecialVolumes(archive: Archive): Promise<void> {
  const colours = new Set<number>();
  for (const file of archive.names().filter(isPrusaSettings)) {
    const inside: { object: number; volume: number | null } = { object: 1, volume: null };
    await readXml(textOf(archive, file), {
      open(name, raw) {
        if (name === 'object') inside.object = 1;
        else if (name === 'volume') inside.volume = inside.object;
        else if (name === 'metadata') {
          const at = attributes(raw);
          const key = at.get('key');
          const value = at.get('value');
          const special =
            (key === 'volume_type' && value !== 'ModelPart') || (key === 'modifier' && value !== '0');
          if (special)
            throw unsupported(
              'a cut-out, a modifier or a support part of PrusaSlicer, which the bridge does not read',
            );
          if (key !== 'extruder') return;
          const colour = colourOf(value) ?? 1;
          if (inside.volume === null) inside.object = colour;
          else inside.volume = colour;
        }
      },
      close(name) {
        if (name !== 'volume' || inside.volume === null) return;
        colours.add(inside.volume);
        inside.volume = null;
      },
    });
  }
  if (colours.size > 1)
    throw unsupported('a project of PrusaSlicer in several colours, which the bridge does not read');
}

/** How many filaments the project itself knows. */
async function projectFilaments(archive: Archive): Promise<number> {
  const file = archive.find(PROJECT_SETTINGS);
  if (file === null || archive.size(file) > MAX_HINT_BYTES) return 1;
  try {
    const parsed: unknown = JSON.parse(await archive.text(file));
    const colours = (parsed as { filament_colour?: unknown } | null)?.filament_colour;
    return Array.isArray(colours) ? Math.min(Math.max(colours.length, 1), SLICING_MAX_COLOUR) : 1;
  } catch (error) {
    // Settings that are no JSON are only a hint lost: nothing of them reaches OrcaSlicer.
    if (error instanceof SyntaxError) return 1;
    throw error;
  }
}

/** Reads a project from an open archive (`copy.ts` keeps it open to read the models again). */
export async function readProjectFrom(archive: Archive): Promise<Project> {
  if (archive.names().some((name) => SLICED.test(name))) throw new ProjectError('project_sliced');
  const root = await rootModel(archive);
  await refuseSpecialVolumes(archive);
  const settings = await readSettings(archive);
  const filaments = await projectFilaments(archive);
  const known = { objects: 0, components: 0 };
  const main = await readModel(archive, root, true, known);

  // The items of each object in their order: a plate names them by their number among them.
  const items = new Map<number, ModelFile['items']>();
  const inOrder: Instance[] = main.items.map((item) => {
    const of = items.get(item.id) ?? [];
    items.set(item.id, of);
    return { object: item.id, instance: of.push(item) - 1 };
  });
  const listed = (settings.plates ?? [{ number: 1, instances: inOrder }]).map(({ number, instances }) => ({
    number,
    items: instances.flatMap(({ object, instance }) => {
      const item = items.get(object)?.[instance];
      if (!item) throw invalid('a plate names an object that is not there');
      return item.printable ? [item] : [];
    }),
  }));

  // Only what lies on a plate is read any further.
  const files = new Map<string, ModelFile>([[root, main]]);
  const reached = new Set<RawObject>();
  const next = listed.flatMap((plate) => plate.items.map((item) => main.objects.get(item.id)));
  while (next.length > 0) {
    const object = next.pop();
    if (!object || reached.has(object)) continue;
    reached.add(object);
    for (const { file, id } of object.components) {
      if (!files.has(file)) files.set(file, await readModel(archive, file, false, known));
      if (file === root) next.push(main.objects.get(id));
    }
  }

  let parts = 0;
  type Found = { mesh: Mesh; matrix: Matrix };
  /** The meshes of an object in their places, for a component of components as well, and whether all are models. */
  const meshesOf = (
    file: string,
    id: number,
    matrix: Matrix,
    above: readonly RawObject[],
  ): { found: Found[]; models: boolean } => {
    const raw = files.get(file)?.objects.get(id);
    if (!raw) throw invalid('an object of the project is not there');
    if (above.includes(raw)) throw invalid('an object contains itself');
    if (above.length >= MAX_NESTING) throw unsupported('objects are nested too deeply');
    // Counted for every step, so that components of components cannot multiply without an end.
    parts += 1;
    if (parts > MAX_PARTS) throw unsupported('too many parts');
    const found: Found[] = raw.mesh && raw.mesh.triangles > 0 ? [{ mesh: raw.mesh, matrix }] : [];
    let models = raw.isModel;
    for (const component of raw.components) {
      const place = combine(component.matrix, matrix);
      const below = meshesOf(component.file, component.id, place, [...above, raw]);
      found.push(...below.found);
      models &&= below.models;
    }
    return { found, models };
  };

  const objects = new Map<number, ProjectObject>();
  const objectOf = (id: number): ProjectObject => {
    const known = objects.get(id);
    if (known) return known;
    const raw = main.objects.get(id);
    if (!raw) throw invalid('an object of the project is not there');
    const said = settings.objects.get(id);
    const object: ProjectObject = { id, parts: [] };
    const uses = new Map<number, number>();
    const add = (partId: number, { found, models }: ReturnType<typeof meshesOf>) => {
      const use = uses.get(partId) ?? 0;
      uses.set(partId, use + 1);
      const entries = said?.parts.get(partId) ?? [];
      // One entry speaks for every use of its mesh; several have to say each of them.
      if (entries.length > 1 && use >= entries.length) throw invalid('the settings do not name every part');
      const part = entries[entries.length === 1 ? 0 : use];
      // Without a word of the settings on it, only a plain model is one.
      if (!part && !models) throw unsupported('an object of a kind the bridge does not know');
      const kind = part?.kind ?? 'normal_part';
      const colour = part?.colour ?? said?.colour ?? 1;
      for (const entry of found) object.parts.push({ ...entry, kind, colour });
    };
    if (raw.mesh) add(id, meshesOf(root, id, IDENTITY, []));
    else
      for (const component of raw.components)
        add(component.id, meshesOf(component.file, component.id, component.matrix, [raw]));
    // A cut-out the settings name and the model does not have would be printed as if it had never been there.
    for (const [partId, entries] of said?.parts ?? []) {
      const use = uses.get(partId) ?? 0;
      if (use === 0 || (entries.length > 1 && use !== entries.length))
        throw invalid('the settings name a part that is not there');
    }
    objects.set(id, object);
    return object;
  };

  const plates: Plate[] = [];
  let placedInAll = 0;
  let piecesInAll = 0;
  for (const { number, items } of listed) {
    let placed: Placed[] = [];
    for (const item of items) {
      placedInAll += 1;
      if (placedInAll > MAX_PARTS) throw unsupported('too many objects');
      const object = objectOf(item.id);
      // Nothing but objects without a triangle: there is nothing of it to print or to cut.
      if (object.parts.length === 0) continue;
      piecesInAll += object.parts.length;
      if (piecesInAll > MAX_PLACED_PARTS) throw unsupported('too many parts on the plates');
      placed.push(placedAt(object, item.matrix));
    }
    if (!settings.there && floats(placed)) placed = [asOne(placed)];
    const used = [...new Set(placed.map((entry) => entry.object))].flatMap((object) => object.parts);
    if (!used.some((part) => part.kind === 'normal_part')) continue;
    const colours = new Set<number>();
    const shown = new Set<number>();
    let paintUnreadable = false;
    for (const part of used) {
      if (!hasColour(part.kind)) continue;
      colours.add(part.colour);
      if (part.kind !== 'normal_part') continue;
      if (part.mesh.ownColourShows) shown.add(part.colour);
      for (const colour of part.mesh.painted) {
        colours.add(colour);
        shown.add(colour);
      }
      paintUnreadable ||= part.mesh.paintUnreadable;
    }
    if (paintUnreadable) for (let colour = 1; colour <= filaments; colour += 1) colours.add(colour);
    const ascending = (set: Set<number>) => [...set].sort((a, b) => a - b);
    plates.push({
      number,
      placed,
      colours: ascending(colours),
      shown: ascending(shown),
      paintUnreadable,
      offBed: settings.there && placed.some(isOffBed),
    });
  }
  if (plates.length === 0) throw invalid('nothing to print lies on a plate');
  return { plates: plates.sort((a, b) => a.number - b.number) };
}

function placedAt(object: ProjectObject, matrix: Matrix): Placed {
  const box = emptyBox();
  for (const part of object.parts)
    if (part.kind === 'normal_part') addBox(box, part.mesh.box, combine(part.matrix, matrix));
  return { object, matrix, box };
}

/** Whether the lowest point of the box is the object's own; that of a tilted one may lie higher. */
const lowestIsExact = ({ object, matrix }: Placed) =>
  object.parts.every((part) => part.kind !== 'normal_part' || heightIsExact(combine(part.matrix, matrix)));

/** Whether an object of a project with settings floats above the bed, or reaches below it (the slicer cuts that off). */
const isOffBed = (placed: Placed) => {
  const lowest = placed.box.min[2];
  return Number.isFinite(lowest) && (lowest > ON_BED_MM || (lowest < -ON_BED_MM && lowestIsExact(placed)));
};

/**
 * Whether one of the objects of a plain 3MF stands on another one instead of the bed: CAD programs write the bodies of
 * one thing as objects of their own. A tilted object, whose height is not known, counts as one.
 */
function floats(placed: readonly Placed[]): boolean {
  if (placed.length < 2) return false;
  const lowest = Math.min(...placed.map((entry) => entry.box.min[2]));
  return placed.some((entry) => entry.box.min[2] > lowest + ON_BED_MM || !lowestIsExact(entry));
}

/**
 * Everything on the plate as the parts of one object, where they are: as the desktop slicers offer to load it. With
 * `turn`, all of it is turned.
 */
export function asOne(placed: readonly Placed[], turn: Matrix = IDENTITY): Placed {
  const parts = placed.flatMap(({ object, matrix }) =>
    object.parts.map((part) => ({ ...part, matrix: combine(combine(part.matrix, matrix), turn) })),
  );
  if (parts.length > MAX_PARTS) throw unsupported('too many parts');
  return placedAt({ id: placed[0]!.object.id, parts }, IDENTITY);
}

/** Reads the project of a file. Rejects with a `ProjectError`. */
export async function readProject(path: string, limits: ProjectLimits = PROJECT_LIMITS): Promise<Project> {
  const archive = await openArchive(path, limits);
  try {
    return await readProjectFrom(archive);
  } finally {
    archive.close();
  }
}

/** The plate a start names, or the only one. */
export function choosePlate(project: Project, number: number | null): Plate {
  if (number === null) {
    if (project.plates.length > 1) throw new ProjectError('plate_missing');
    return project.plates[0]!;
  }
  const plate = project.plates.find((entry) => entry.number === number);
  if (!plate) throw new ProjectError('plate_unknown_in_project');
  return plate;
}

/** The box around what is printed of a plate, in the coordinates of the project. */
export function plateBox(plate: Pick<Plate, 'placed'>): Box {
  const box = emptyBox();
  for (const placed of plate.placed) if (Number.isFinite(placed.box.min[0])) addPlacedBox(box, placed.box);
  return box;
}
