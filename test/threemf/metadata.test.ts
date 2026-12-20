import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/lib/errors.ts';
import {
  normalizeColorHex,
  normalizeZipPath,
  parseMd5,
  parseModelSettingsXml,
  parsePlateJson,
  parseProjectSettingsJson,
  parseSliceInfoXml,
} from '../../src/services/threemf/metadata.ts';
import { API_MESSAGES } from '../../src/shared/i18n/api/index.ts';
import {
  isKnownPlateType,
  normalizePlateType,
  PLATE_TYPES,
  PlateTypeSchema,
} from '../../src/shared/plate.ts';

function expectValidationError(fn: () => unknown): AppError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(AppError);
    const appErr = err as AppError;
    expect(appErr.code).toBe('validation_error');
    expect(appErr.status).toBe(400);
    return appErr;
  }
  throw new Error('Expected validation_error to be thrown');
}

describe('plate types (B16)', () => {
  it.each(PLATE_TYPES)('recognises canonical plate type %s', (plateType) => {
    expect(isKnownPlateType(plateType)).toBe(true);
    expect(PlateTypeSchema.safeParse(plateType).success).toBe(true);
    expect(normalizePlateType(plateType)).toBe(plateType);
  });

  it.each([
    ['Textured PEI Plate', 'textured_plate'],
    ['textured pei plate', 'textured_plate'],
    ['Cool Plate', 'cool_plate'],
    ['Engineering Plate', 'eng_plate'],
    ['engineering_plate', 'eng_plate'],
    ['High Temp Plate', 'hot_plate'],
    ['Smooth High Temp Plate', 'hot_plate'],
    ['Smooth PEI Plate', 'hot_plate'],
    ['Textured Cool Plate', 'textured_cool_plate'],
    ['Supertack Plate', 'supertack_plate'],
    ['Cool Plate (SuperTack)', 'supertack_plate'],
    ['Bambu Cool Plate SuperTack', 'supertack_plate'],
  ])('normalises slicer display name %s → %s', (raw, expected) => {
    expect(normalizePlateType(raw)).toBe(expected);
  });

  it.each([null, undefined, '', '   ', 'auto', 'AUTO', 'unknown', '0'])(
    'treats %s as unset (null)',
    (raw) => {
      expect(normalizePlateType(raw)).toBeNull();
    },
  );

  it('preserves an unrecognised future plate type trimmed instead of losing it', () => {
    expect(normalizePlateType('  Future Cryo Plate  ')).toBe('Future Cryo Plate');
    expect(isKnownPlateType('Future Cryo Plate')).toBe(false);
  });
});

describe('primitive helpers', () => {
  it.each([
    ['#ffaa00', '#FFAA00'],
    ['FFAA00', '#FFAA00'],
    ['#001122aa', '#001122AA'],
    ['001122FF', '#001122FF'],
    ['  #abc123  ', '#ABC123'],
    ['', null],
    ['#12345', null],
    ['#GGGGGG', null],
    [null, null],
    [undefined, null],
  ])('normalizeColorHex(%s) → %s', (input, expected) => {
    expect(normalizeColorHex(input)).toBe(expected);
  });

  it.each([
    ['Metadata/slice_info.config', 'Metadata/slice_info.config'],
    ['Metadata\\plate_1.gcode', 'Metadata/plate_1.gcode'],
    ['./Metadata/plate_1.png', 'Metadata/plate_1.png'],
    ['/Metadata/plate_1.png', 'Metadata/plate_1.png'],
    ['Metadata/../secret.txt', null],
    ['../evil.gcode', null],
    ['Metadata/', null],
    ['Metadata/plate\0.gcode', null],
    ['', null],
  ])('normalizeZipPath(%s) → %s', (input, expected) => {
    expect(normalizeZipPath(input)).toBe(expected);
  });

  it.each([
    ['6c196557369032c6c4dd846594a41bd5\r\n', '6C196557369032C6C4DD846594A41BD5'],
    ['6C196557369032C6C4DD846594A41BD5', '6C196557369032C6C4DD846594A41BD5'],
    ['not-an-md5', null],
    ['6C196557369032C6', null],
    ['', null],
  ])('parseMd5(%s) → %s', (input, expected) => {
    expect(parseMd5(input)).toBe(expected);
  });
});

describe('parseSliceInfoXml', () => {
  it('parses header, single plate, multiple filaments (OrcaSlicer OF... and Bambu GF...) and objects', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <header>
    <header_item key="X-BBL-Client-Type" value="slicer"/>
    <header_item key="X-BBL-Client-Version" value="02.05.04.00"/>
  </header>
  <plate>
    <metadata key="index" value="1"/>
    <metadata key="printer_model_id" value="N7"/>
    <metadata key="nozzle_diameters" value="0.4"/>
    <metadata key="prediction" value="5450"/>
    <metadata key="weight" value="26.91"/>
    <metadata key="support_used" value="true"/>
    <object identify_id="139" name="Nut &amp; Bolt" skipped="false"/>
    <object identify_id="69" name="Cover &quot;A&quot;" skipped="true"/>
    <filament id="3" tray_info_idx="GFG97" type="PCTG" color="#112233ff" used_m="1.10" used_g="3.40"/>
    <filament id="1" tray_info_idx="OFu1evlr" type="PETG" color="#ffffff" used_m="5.20" used_g="15.50"/>
  </plate>
</config>`;

    const info = parseSliceInfoXml(xml);

    expect(info.slicer_version).toBe('02.05.04.00');
    expect([...info.plates.keys()]).toEqual([1]);
    const plate = info.plates.get(1);
    expect(plate).toEqual({
      index: 1,
      printer_model_id: 'N7',
      nozzle_diameter: 0.4,
      // Nothing in the plate says the kind of nozzle.
      nozzle_flow: { said: false, flow: null },
      prediction_seconds: 5450,
      weight_grams: 26.91,
      support_used: true,
      filaments: [
        {
          id: 1,
          type: 'PETG',
          color_hex: '#FFFFFF',
          tray_info_idx: 'OFu1evlr',
          used_grams: 15.5,
          used_meters: 5.2,
        },
        {
          id: 3,
          type: 'PCTG',
          color_hex: '#112233FF',
          tray_info_idx: 'GFG97',
          used_grams: 3.4,
          used_meters: 1.1,
        },
      ],
      objects: [
        { id: 139, name: 'Nut & Bolt', skipped: false },
        { id: 69, name: 'Cover "A"', skipped: true },
      ],
    });
  });

  it('handles empty printer_model_id (OrcaSlicer 2.5.4 CLI) and comma-separated nozzle_diameters', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <plate>
    <metadata key="index" value="2"/>
    <metadata key="printer_model_id" value=""/>
    <metadata key="nozzle_diameters" value="0.6,0.6"/>
    <metadata key="prediction" value="120.7"/>
    <metadata key="weight" value="4.2"/>
    <filament id="1" tray_info_idx="" type="PLA" color="" used_m="1.0" used_g="4.2"/>
  </plate>
</config>`;

    const plate = parseSliceInfoXml(xml).plates.get(2);
    expect(plate).toMatchObject({
      index: 2,
      printer_model_id: null,
      nozzle_diameter: 0.6,
      prediction_seconds: 121,
      weight_grams: 4.2,
      support_used: null,
      filaments: [
        { id: 1, type: 'PLA', color_hex: null, tray_info_idx: null, used_grams: 4.2, used_meters: 1.0 },
      ],
      objects: [],
    });
  });

  it('rejects malformed XML, non-config root, invalid plate index and DOCTYPE/ENTITY declarations', () => {
    const malformed = expectValidationError(() => parseSliceInfoXml('<config><plate></config>'));
    expect(malformed.toBody(API_MESSAGES.en).error.message).toContain('Metadata/slice_info.config');
    expect(malformed.toBody(API_MESSAGES.de).error.message).toContain('Metadata/slice_info.config');

    expectValidationError(() => parseSliceInfoXml('<other/>'));
    expectValidationError(() =>
      parseSliceInfoXml('<config><plate><metadata key="index" value="0"/></plate></config>'),
    );
    expectValidationError(() =>
      parseSliceInfoXml(
        '<config><plate><metadata key="index" value="1"/><filament id="0" type="PLA"/></plate></config>',
      ),
    );
    expectValidationError(() =>
      parseSliceInfoXml(
        '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY lol "lol">]><config><plate><metadata key="index" value="1"/></plate></config>',
      ),
    );
  });
});

describe('parseModelSettingsXml', () => {
  it('parses per-plate names, bed types and safe thumbnail paths', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <plate>
    <metadata key="plater_id" value="1"/>
    <metadata key="plater_name" value="Left Bracket"/>
    <metadata key="bed_type" value="Textured PEI Plate"/>
    <metadata key="thumbnail_file" value="Metadata/plate_1.png"/>
  </plate>
  <plate>
    <metadata key="plater_id" value="2"/>
    <metadata key="bed_type" value="auto"/>
    <metadata key="thumbnail_file" value="../escape.png"/>
  </plate>
</config>`;

    const plates = parseModelSettingsXml(xml);
    expect(plates.get(1)).toEqual({
      index: 1,
      name: 'Left Bracket',
      plate_type: 'textured_plate',
      thumbnail_file: 'Metadata/plate_1.png',
    });
    expect(plates.get(2)).toEqual({
      index: 2,
      name: null,
      plate_type: null,
      thumbnail_file: null,
    });
  });
});

describe('the kind of nozzle a file is sliced for', () => {
  /** A plate of `slice_info.config` as OrcaSlicer 2.5.4 writes it, with what it says of the nozzle. */
  const plate = (lines: string[]) =>
    parseSliceInfoXml(
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<config>',
        '  <plate>',
        '    <metadata key="index" value="1"/>',
        '    <metadata key="nozzle_diameters" value="0.4"/>',
        ...lines,
        '  </plate>',
        '</config>',
      ].join('\n'),
    ).plates.get(1)!.nozzle_flow;
  const filament = (volumeType: string | null, id = 1) =>
    `    <filament id="${id}" tray_info_idx="GFA00" type="PLA" color="#FFFFFF" used_m="1.0" used_g="3.0" ` +
    `group_id="0" nozzle_diameter="0.40"${volumeType === null ? '' : ` volume_type="${volumeType}"`}/>`;
  const nozzle = (volumeType: string) =>
    `    <nozzle id="0" extruder_id="1" nozzle_diameter="0.4" volume_type="${volumeType}"/>`;
  const number = (value: string) => `    <metadata key="nozzle_volume_type" value="${value}"/>`;

  it('is read as OrcaSlicer 2.5.4 writes it: a number for the plate, words for the filament and the nozzle', () => {
    // From files of its command line, sliced with a standard and a high-flow printer preset.
    expect(plate([number('0'), filament('Standard'), nozzle('Standard')])).toEqual({
      said: true,
      flow: 'standard',
    });
    expect(plate([number('1'), filament('High Flow'), nozzle('High Flow')])).toEqual({
      said: true,
      flow: 'high_flow',
    });
  });

  it.each([
    ['the number alone', [number('1')], 'high_flow'],
    ['the filament alone', [filament('High Flow')], 'high_flow'],
    ['the nozzle alone', [filament(null), nozzle('Standard')], 'standard'],
    ['the words in another case', [filament('high flow'), nozzle('HIGH FLOW ')], 'high_flow'],
    [
      'several filaments of one kind',
      [number('0'), filament('Standard'), filament('Standard', 2)],
      'standard',
    ],
    ['a number per nozzle, all the same', [number('1 1')], 'high_flow'],
    ['numbers by a comma', [number('0,0')], 'standard'],
    // As another version may write the plate's kind: in words, as the filament and the nozzle have it.
    ['a word for the plate', [number('High Flow'), filament('High Flow')], 'high_flow'],
    ['a word for the plate in another case', [number(' standard ')], 'standard'],
    ['a word per nozzle', [number('High Flow;high flow')], 'high_flow'],
  ] as const)('takes %s', (_name, lines, flow) => {
    expect(plate([...lines])).toEqual({ said: true, flow });
  });

  it.each([
    // A kind the bridge does not print with, by number or by word.
    ['a hybrid extruder', [number('2'), filament('Hybrid')]],
    ['a TPU high-flow nozzle', [number('3'), filament('TPU High Flow')]],
    ["E3D's high-flow nozzle", [number('5'), nozzle('E3D High Flow')]],
    ['a word nobody knows', [filament('Turbo')]],
    // A word that names something of every JavaScript object is no kind either.
    ['a word of the language', [filament('constructor')]],
    ['another word of the language', [number('toString')]],
    ['a number nobody knows', [number('9')]],
    ['no number at all', [number('x')]],
    // Statements that differ: never the one that fits.
    ['a number and a word that differ', [number('0'), filament('High Flow')]],
    ['two filaments of two kinds', [filament('Standard'), filament('High Flow', 2)]],
    ['a filament and a nozzle that differ', [filament('Standard'), nozzle('High Flow')]],
    ['two nozzles of two kinds', [number('0 1')]],
    ['a word for the plate that differs from the filament', [number('Standard'), filament('High Flow')]],
    ['a word for the plate the bridge does not print with', [number('TPU High Flow')]],
    ['words for the plate of two kinds', [number('Standard, High Flow')]],
    ['words by a space alone', [number('High Flow High Flow')]],
  ] as const)('is no clear kind with %s, and that is said', (_name, lines) => {
    expect(plate([...lines])).toEqual({ said: true, flow: null });
  });

  it('is not said by a plate without any of them, nor by empty ones', () => {
    expect(plate([filament(null)])).toEqual({ said: false, flow: null });
    expect(plate([number(''), filament('')])).toEqual({ said: false, flow: null });
  });

  it.each([
    [['Standard'], { said: true, flow: 'standard' }],
    [['High Flow'], { said: true, flow: 'high_flow' }],
    ['High Flow', { said: true, flow: 'high_flow' }],
    [['High Flow', 'High Flow'], { said: true, flow: 'high_flow' }],
    [['Standard', 'High Flow'], { said: true, flow: null }],
    [['Hybrid'], { said: true, flow: null }],
    [[1], { said: true, flow: null }],
    [[], { said: false, flow: null }],
    [undefined, { said: false, flow: null }],
  ] as const)('is read from the project settings: nozzle_volume_type %j', (value, expected) => {
    const settings = parseProjectSettingsJson(
      JSON.stringify({ printer_model: 'Bambu Lab P2S', nozzle_volume_type: value }),
    );

    expect(settings.nozzle_flow).toEqual(expected);
  });
});

describe('parseProjectSettingsJson & parsePlateJson', () => {
  it('parses printer_model, nozzle_diameter and curr_bed_type from project_settings.config', () => {
    const settings = parseProjectSettingsJson(
      JSON.stringify({
        printer_model: 'Bambu Lab P2S',
        nozzle_diameter: ['0.4'],
        curr_bed_type: 'Cool Plate (SuperTack)',
      }),
    );

    expect(settings).toEqual({
      printer_model: 'Bambu Lab P2S',
      nozzle_diameter: 0.4,
      nozzle_flow: { said: false, flow: null },
      plate_type: 'supertack_plate',
    });
  });

  it('ignores legacy non-JSON project_settings.config and rejects broken JSON', () => {
    expect(parseProjectSettingsJson('printer_model = Legacy\n')).toEqual({
      printer_model: null,
      nozzle_diameter: null,
      nozzle_flow: { said: false, flow: null },
      plate_type: null,
    });
    expectValidationError(() => parseProjectSettingsJson('{ broken json'));
  });

  it('parses plate_N.json bed_type, nozzle_diameter and bbox_objects', () => {
    const info = parsePlateJson(
      JSON.stringify({
        version: 2,
        bed_type: 'textured_plate',
        nozzle_diameter: 0.4,
        bbox_objects: [
          { id: 139, name: 'Bracket', bbox: [5, 10, 100, 120] },
          { id: 140, name: 'NoBox' },
        ],
      }),
      'Metadata/plate_1.json',
    );

    expect(info).toEqual({
      plate_type: 'textured_plate',
      nozzle_diameter: 0.4,
      bbox_objects: [
        { id: 139, name: 'Bracket', bbox: [5, 10, 100, 120] },
        { id: 140, name: 'NoBox', bbox: null },
      ],
    });
    expectValidationError(() => parsePlateJson('not json', 'Metadata/plate_1.json'));
  });
});
