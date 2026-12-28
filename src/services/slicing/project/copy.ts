// The clean copy of a project that goes to OrcaSlicer (docs/SLICING_3MF.md of the main repository, section 5): a new
// 3MF with the meshes of one plate and nothing else of the stranger's file – every element, number and name in it is
// written here, from what `read.ts` and this second reading understood. No setting, script, picture or text of the
// project is in it. The numbers of the filaments are the ones the slicing gives them (1, 2, …).

import { createArchive, openArchive, PROJECT_LIMITS, type Archive, type ProjectLimits } from './archive.ts';
import { ProjectError, tooLarge, unsupported } from './error.ts';
import {
  addBox,
  combine,
  emptyBox,
  finite,
  IDENTITY,
  matrixText,
  turnMatrix,
  type Box,
  type Matrix,
  type Turn,
} from './matrix.ts';
import { repaint } from './paint.ts';
import {
  asOne,
  choosePlate,
  plateBox,
  readProjectFrom,
  whole,
  type Mesh,
  type Placed,
  type Plate,
  type ProjectObject,
} from './read.ts';
import { attributes, readXml } from './xml.ts';

/**
 * The middle of the bed an arrangement is written for. The copy names no printer, so OrcaSlicer 2.5.4 takes it as made
 * for its default bed of 200 mm and moves everything by the difference of the middles onto the P2S's.
 */
const COPY_CENTRE_MM = 100;
const COPY_BED_MM = 200;
/** The bed of the P2S in mm, and what an arrangement of the author's keeps free at its edge (a skirt, a brim). */
export const BED_MM = 256;
const BED_EDGE_MM = 5;
/** The largest copy, packed: the server's wrapper takes no larger model. */
const MAX_COPY_BYTES = 256 * 1024 * 1024;
/** A mesh used several times is written once per use, and its file read as often: that has an end. */
const MAX_PASSES = 64;

const XML = '<?xml version="1.0" encoding="UTF-8"?>\n';
const CONTENT_TYPES =
  `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>\n';
const RELATIONSHIPS =
  `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
  '<Relationship Target="/3D/3dmodel.model" Id="rel-1" ' +
  'Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>\n';
// The project says it is Bambu Studio's: OrcaSlicer then reads the kinds of the parts and the plate.
const MODEL_START =
  `${XML}<model unit="millimeter" xml:lang="en-US" ` +
  'xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" ' +
  'xmlns:BambuStudio="http://schemas.bambulab.com/package/2021">\n' +
  '<metadata name="Application">BambuStudio-02.04.00.70</metadata>\n' +
  '<metadata name="BambuStudio:3mfVersion">1</metadata>\n<resources>\n';

/**
 * Which filament of the slicing (1, 2, …) prints a colour of the project. A colour the plate uses that is not in it
 * is refused.
 */
export type ColourMap = ReadonlyMap<number, number>;

export type CleanCopy = {
  plate: Plate;
  /** How many plates the project has. */
  plates: number;
  /** How many objects have something to print: as many has the sliced result. */
  printed: number;
  /** Whether the plate holds a single object: only then it may be turned or laid down. */
  single: boolean;
  /**
   * OrcaSlicer places the objects: the author's arrangement does not fit the bed, or there is only one object, which
   * goes to the middle anyway.
   */
  arrange: boolean;
  /** An object floated above the bed or reached below it, and is set onto it: OrcaSlicer prints none in the air. */
  setDown: boolean;
  /** The filaments that have to be in the sliced result, and all that may be. */
  shown: number[];
  used: number[];
};

const middleOf = ({ min, max }: Box) => [0, 1, 2].map((axis) => (min[axis]! + max[axis]!) / 2);
const moved = (by: readonly number[]): Matrix => [1, 0, 0, 0, 1, 0, 0, 0, 1, ...by];

/**
 * The turn and the scale of a part, for its vertices, and what stays as its transform: a mirroring, which would turn
 * the triangles inside out, or nothing.
 */
function baked(m: Matrix): { vertices: Matrix; left: Matrix } {
  const det =
    m[0]! * (m[4]! * m[8]! - m[5]! * m[7]!) -
    m[1]! * (m[3]! * m[8]! - m[5]! * m[6]!) +
    m[2]! * (m[3]! * m[7]! - m[4]! * m[6]!);
  const side = det < 0 ? -1 : 1;
  const mirror: Matrix = [side, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
  return {
    vertices: combine([...m.slice(0, 9), 0, 0, 0], mirror),
    left: [...mirror.slice(0, 9), ...m.slice(9)],
  };
}

/** `turn`: what the vertices are written after, around the middle of the mesh. */
type Use = { mesh: Mesh; id: number; turn: Matrix | null };
type Put = (text: string) => Promise<void> | void;

/** Reads a model file once more and writes the meshes `ids` names, each under its new id. */
async function writeMeshes(
  archive: Archive,
  file: string,
  ids: ReadonlyMap<number, Use>,
  /** `null`: nothing is painted. */
  colours: ColourMap | null,
  put: Put,
): Promise<void> {
  const inside: { object: Use | null; mesh: Use | null } = { object: null, mesh: null };
  await readXml(archive.read(file), {
    open(name, raw) {
      const use = inside.mesh;
      if (name === 'object') {
        inside.object = ids.get(whole(attributes(raw).get('id'), 1)) ?? null;
      } else if (name === 'mesh' && inside.object) {
        inside.mesh = inside.object;
        return put(`<object id="${inside.object.id}" type="model"><mesh>\n<vertices>\n`);
      } else if (name === 'vertex' && use) {
        const at = attributes(raw);
        const middle = middleOf(use.mesh.box);
        const own = ['x', 'y', 'z'].map(
          (axis, index) => finite(at.get(axis)) * use.mesh.unit - middle[index]!,
        );
        const { turn } = use;
        const point = turn
          ? [0, 1, 2].map((to) => own[0]! * turn[to]! + own[1]! * turn[3 + to]! + own[2]! * turn[6 + to]!)
          : own;
        // As exact as a slicer's numbers are; the difference alone would drag digits of the machine along.
        const [x, y, z] = point.map((value) => String(Number(value.toFixed(6))));
        return put(`<vertex x="${x}" y="${y}" z="${z}"/>\n`);
      } else if (name === 'triangles' && use) {
        return put('</vertices>\n<triangles>\n');
      } else if (name === 'triangle' && use) {
        const at = attributes(raw);
        const [a, b, c] = ['v1', 'v2', 'v3'].map((corner) => whole(at.get(corner), 0));
        let more = '';
        const paint = at.get('paint_color');
        if (paint && colours) {
          const text = repaint(paint, (colour) => colours.get(colour) ?? 0);
          if (text === null)
            throw unsupported('painted colours the bridge cannot read: print it in one colour');
          if (text !== '') more += ` paint_color="${text}"`;
        }
        for (const kind of ['paint_supports', 'paint_seam']) {
          const value = at.get(kind);
          if (value && /^[0-9A-Fa-f]+$/.test(value)) more += ` ${kind}="${value}"`;
        }
        return put(`<triangle v1="${a}" v2="${b}" v3="${c}"${more}/>\n`);
      }
      return undefined;
    },
    close(name) {
      if (name === 'object') inside.object = null;
      if (name !== 'mesh' || !inside.mesh) return undefined;
      inside.mesh = null;
      return put('</triangles>\n</mesh></object>\n');
    },
  });
}

/**
 * Reads the project at `from`, chooses the plate and writes its clean copy to `to` (which must not exist). Rejects
 * with a `ProjectError`; what was written by then stays for the caller to remove with its folder.
 */
export async function writeCleanCopy(input: {
  from: string;
  to: string;
  plate: number | null;
  /** Asked with the colours the chosen plate uses. */
  colours: (used: readonly number[]) => ColourMap;
  /** The slicer lays the object down: refused for a plate with several objects, as a turn is. */
  orient?: boolean;
  /** How the person turned what they saw; the slicer is given no angles then. */
  turn?: Turn;
  /**
   * The slicer makes several copies of the plate: every object is written on its own, also one the plate has several
   * times, and goes to the middle for OrcaSlicer to arrange. Of an object with several places OrcaSlicer 2.5.4 copies
   * all of them once for each: two copies of an object placed twice are six.
   */
  apart?: boolean;
  limits?: ProjectLimits;
  signal?: AbortSignal;
}): Promise<CleanCopy> {
  const { limits = PROJECT_LIMITS, apart = false } = input;
  const archive = await openArchive(input.from, limits, input.signal);
  try {
    const project = await readProjectFrom(archive);
    const chosen = choosePlate(project, input.plate);
    const single = chosen.placed.length === 1;
    const turn = input.turn ?? { x: 0, y: 0, z: 0 };
    // OrcaSlicer 2.5.4 turns an object by the job's angles before the item's own transform, and adds them to the angles
    // a part already has: both give something else than the person saw, and "auto" lays such an object down askew. So
    // the vertices of a single object are written with the whole turn, the author's and the person's: OrcaSlicer is
    // given no angles, and finds none.
    const plate = single ? { ...chosen, placed: [asOne(chosen.placed, turnMatrix(turn))] } : chosen;
    if (!single && (input.orient || turn.x !== 0 || turn.y !== 0 || turn.z !== 0))
      throw unsupported('a plate with several objects cannot be turned');
    const colours = input.colours(plate.colours);
    const missing = plate.colours.filter((colour) => !colours.has(colour));
    if (missing.length > 0)
      throw new ProjectError('colours_missing', `no filament for colour ${missing.join(', ')}`);
    const filament = (colour: number) => colours.get(colour) ?? 1;
    const filaments = (list: readonly number[]) => [...new Set(list.map(filament))].sort((a, b) => a - b);
    // With one filament nothing is painted: every value would say the same.
    const several = filaments(plate.colours).length > 1;
    if (several && plate.paintUnreadable)
      throw unsupported('painted colours the bridge cannot read: print it in one colour');

    const box = plateBox(plate);
    const room = BED_MM - 2 * BED_EDGE_MM;
    // With several filaments a prime tower needs its place as well, and OrcaSlicer may have to arrange after all
    // (`service.ts`): everything then has to lie on the bed the copy is taken as made for.
    const largest = several ? COPY_BED_MM : room;
    const arrange = single || apart || box.max[0] - box.min[0] > largest || box.max[1] - box.min[1] > largest;
    // The plates of a project lie beside each other: the author's arrangement goes to the middle of the bed. Where
    // OrcaSlicer arranges, every object goes there on its own: it leaves out, without a word, what lies beside the bed.
    const onBed = (placed: Placed): Matrix => {
      // An object without a normal part (a lone cut-out) has no box.
      const own = placed.box;
      const has = Number.isFinite(own.min[0]);
      const around = arrange && has ? own : box;
      const to = [
        COPY_CENTRE_MM - (around.min[0] + around.max[0]) / 2,
        COPY_CENTRE_MM - (around.min[1] + around.max[1]) / 2,
        // OrcaSlicer puts every object onto the bed, but takes one far above it for none of the plate's.
        has ? -own.min[2] : 0,
      ];
      return placed.matrix.map((value, index) => (index < 9 ? value : value + to[index - 9]!));
    };

    // Every use of a mesh is written on its own: OrcaSlicer knows a part by the id of its mesh.
    const placedOf = new Map<ProjectObject | Placed, Placed[]>();
    for (const entry of plate.placed) {
      const key = apart ? entry : entry.object;
      const known = placedOf.get(key);
      if (known) known.push(entry);
      else placedOf.set(key, [entry]);
    }
    const passes: Map<string, Map<number, Use>>[] = [];
    const seen = new Map<Mesh, number>();
    let nextId = 1;
    let bytes = 0;
    const written = [...placedOf.values()].map((placed) => {
      const { object } = placed[0]!;
      // A mesh and an object may lie far from their own origin. OrcaSlicer then loses the object in its lists, so both
      // are written around their middles, and their places say the rest.
      const own = emptyBox();
      for (const part of object.parts) addBox(own, part.mesh.box, part.matrix);
      const middle = middleOf(own);
      const back = moved(middle.map((value) => -value));
      const parts = object.parts.map((part) => {
        const pass = seen.get(part.mesh) ?? 0;
        seen.set(part.mesh, pass + 1);
        if (pass >= MAX_PASSES) throw unsupported('one part is used too often');
        const files = (passes[pass] ??= new Map<string, Map<number, Use>>());
        const ids = files.get(part.mesh.file) ?? new Map<number, Use>();
        files.set(part.mesh.file, ids);
        const id = nextId;
        nextId += 1;
        const place = combine(combine(moved(middleOf(part.mesh.box)), part.matrix), back);
        const { vertices, left } = baked(place);
        const turn = single && vertices.some((value, index) => value !== IDENTITY[index]) ? vertices : null;
        ids.set(part.mesh.id, { mesh: part.mesh, id, turn });
        // About what they take in the copy.
        bytes += part.mesh.vertices * (turn ? 65 : 50) + part.mesh.triangles * 45 + part.mesh.paintChars;
        return {
          ...part,
          matrix: single ? left : place,
          id,
        };
      });
      const id = nextId;
      nextId += 1;
      return { id, parts, items: placed.map((entry) => combine(moved(middle), onBed(entry))) };
    });
    // A small part used often, in a large file, would have the file read as often.
    const toRead = passes
      .flatMap((files) => [...files.keys()])
      .reduce((sum, file) => sum + archive.size(file), 0);
    if (toRead > 2 * limits.unpackedBytes) throw tooLarge('the parts of the plate take too much reading');
    if (bytes > limits.unpackedBytes) throw tooLarge('the parts of the plate are too large together');

    const copy = await createArchive(input.to, 0o640, MAX_COPY_BYTES);
    try {
      await copy.add('[Content_Types].xml', async (put) => await put(CONTENT_TYPES));
      await copy.add('_rels/.rels', async (put) => await put(RELATIONSHIPS));
      await copy.add('3D/3dmodel.model', async (put) => {
        await put(MODEL_START);
        for (const files of passes) {
          for (const [file, ids] of files)
            await writeMeshes(archive, file, ids, several ? colours : null, put);
        }
        for (const { id, parts } of written) {
          await put(`<object id="${id}" type="model"><components>\n`);
          for (const part of parts)
            await put(`<component objectid="${part.id}" transform="${matrixText(part.matrix)}"/>\n`);
          await put('</components></object>\n');
        }
        await put('</resources>\n<build>\n');
        for (const { id, items } of written) {
          for (const matrix of items)
            await put(`<item objectid="${id}" transform="${matrixText(matrix)}" printable="1"/>\n`);
        }
        await put('</build>\n</model>\n');
      });
      await copy.add('Metadata/model_settings.config', async (put) => {
        await put(`${XML}<config>\n`);
        for (const { id, parts } of written) {
          await put(`<object id="${id}">\n<metadata key="name" value="object ${id}"/>\n`);
          // Said twice: OrcaSlicer takes the colour of an object with a single part from the object alone.
          const first = parts.find((part) => part.kind === 'normal_part') ?? parts[0]!;
          await put(`<metadata key="extruder" value="${filament(first.colour)}"/>\n`);
          for (const part of parts) {
            const m = part.matrix;
            // Here a point is a column behind the matrix, and the matrix has its fourth row.
            const rows = [0, 1, 2].map((row) => [m[row], m[3 + row], m[6 + row], m[9 + row]].join(' '));
            await put(
              `<part id="${part.id}" subtype="${part.kind}">\n<metadata key="name" value="part ${part.id}"/>\n` +
                `<metadata key="matrix" value="${rows.join(' ')} 0 0 0 1"/>\n` +
                (part.kind === 'normal_part' || part.kind === 'modifier_part'
                  ? `<metadata key="extruder" value="${filament(part.colour)}"/>\n`
                  : '') +
                '</part>\n',
            );
          }
          await put('</object>\n');
        }
        await put('<plate>\n<metadata key="plater_id" value="1"/>\n');
        for (const { id, items } of written) {
          for (const instance of items.keys()) {
            await put(
              `<model_instance>\n<metadata key="object_id" value="${id}"/>\n` +
                `<metadata key="instance_id" value="${instance}"/>\n</model_instance>\n`,
            );
          }
        }
        await put('</plate>\n</config>\n');
      });
      await copy.end();
    } finally {
      await copy.close();
    }
    return {
      plate,
      plates: project.plates.length,
      printed: plate.placed.filter((entry) => entry.object.parts.some((part) => part.kind === 'normal_part'))
        .length,
      single,
      arrange,
      setDown: plate.offBed,
      shown: filaments(plate.shown),
      used: filaments(plate.colours),
    };
  } finally {
    archive.close();
  }
}
