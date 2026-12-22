// A large project, made up here: a fluted column of many triangles with a band in a second colour and a hole cut out of
// it by a negative part, stored as Bambu Studio does.
import { createArchive } from '../../src/services/slicing/project/archive.ts';

const HEAD = '<?xml version="1.0" encoding="UTF-8"?>\n';
const [RADIUS, HEIGHT] = [35, 80];

/** Writes it with about `wanted` triangles in the column; answers how many it has. */
export async function writeLargeProject(path, wanted) {
  const around = Math.max(12, Math.round(Math.sqrt(wanted / 2) * 1.2));
  const up = Math.max(8, Math.round(wanted / 2 / around));
  const triangles = 2 * around * up + 2 * around;
  const archive = await createArchive(path, 0o600, 512 * 1024 * 1024);
  await archive.add('[Content_Types].xml', async (put) => {
    await put(
      `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>',
    );
  });
  await archive.add('_rels/.rels', async (put) => {
    await put(
      `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        '<Relationship Target="/3D/3dmodel.model" Id="rel-1" ' +
        'Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>',
    );
  });
  await archive.add('3D/3dmodel.model', async (put) => {
    await put(
      `${HEAD}<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" ` +
        'xmlns:BambuStudio="http://schemas.bambulab.com/package/2021">' +
        '<metadata name="Application">BambuStudio-02.04.00.70</metadata><resources>' +
        '<object id="1" type="model"><mesh><vertices>',
    );
    for (let ring = 0; ring <= up; ring += 1)
      for (let step = 0; step < around; step += 1) {
        const angle = (2 * Math.PI * step) / around;
        const z = (HEIGHT * ring) / up;
        const r = RADIUS + 2 * Math.sin(12 * angle + z / 8) + 0.2 * Math.sin(90 * angle) * Math.sin(z * 3);
        const [x, y] = [r * Math.cos(angle), r * Math.sin(angle)];
        await put(`<vertex x="${x.toFixed(5)}" y="${y.toFixed(5)}" z="${z.toFixed(5)}"/>`);
      }
    const bottom = (up + 1) * around;
    await put(`<vertex x="0" y="0" z="0"/><vertex x="0" y="0" z="${HEIGHT}"/></vertices><triangles>`);
    for (let step = 0; step < around; step += 1) {
      const next = (step + 1) % around;
      const top = up * around;
      await put(`<triangle v1="${bottom}" v2="${next}" v3="${step}"/>`);
      await put(`<triangle v1="${bottom + 1}" v2="${top + step}" v3="${top + next}"/>`);
    }
    for (let ring = 0; ring < up; ring += 1) {
      const z = (HEIGHT * ring) / up;
      const paint = z >= 20 && z < 22 ? ' paint_color="8"' : '';
      for (let step = 0; step < around; step += 1) {
        const [a, b] = [ring * around + step, ring * around + ((step + 1) % around)];
        await put(`<triangle v1="${a}" v2="${b}" v3="${b + around}"${paint}/>`);
        await put(`<triangle v1="${a}" v2="${b + around}" v3="${a + around}"${paint}/>`);
      }
    }
    // The cut-out: a square hole through the column.
    const corners = [-5, HEIGHT + 5].flatMap((z) =>
      [-10, 10].flatMap((y) => [-10, 10].map((x) => [x, y, z])),
    );
    const box = '021 123 456 576 014 154 263 367 042 246 135 375'.split(' ');
    await put(
      '</triangles></mesh></object><object id="2" type="model"><mesh><vertices>' +
        corners.map(([x, y, z]) => `<vertex x="${x}" y="${y}" z="${z}"/>`).join('') +
        '</vertices><triangles>' +
        box.map(([a, b, c]) => `<triangle v1="${a}" v2="${b}" v3="${c}"/>`).join('') +
        '</triangles></mesh></object><object id="3" type="model"><components><component objectid="1"/>' +
        '<component objectid="2"/></components></object></resources>' +
        '<build><item objectid="3" transform="1 0 0 0 1 0 0 0 1 128 128 0" printable="1"/></build></model>\n',
    );
  });
  const set = (key, value) => `<metadata key="${key}" value="${value}"/>`;
  await archive.add('Metadata/model_settings.config', async (put) => {
    await put(
      `${HEAD}<config><object id="3">${set('name', 'column')}${set('extruder', 1)}` +
        `<part id="1" subtype="normal_part">${set('name', 'column')}</part>` +
        `<part id="2" subtype="negative_part">${set('name', 'hole')}</part></object>` +
        `<plate>${set('plater_id', 1)}<model_instance>${set('object_id', 3)}${set('instance_id', 0)}` +
        '</model_instance></plate></config>\n',
    );
  });
  await archive.add('Metadata/project_settings.config', async (put) => {
    await put(
      JSON.stringify({ filament_colour: ['#FFFFFF', '#1A1A1A'], printer_model: 'Bambu Lab P2S' }) + '\n',
    );
  });
  await archive.end();
  await archive.close();
  return triangles;
}
