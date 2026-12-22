import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import type { Line } from './evaluate-lib.ts';
import {
  bitChanges,
  changesAround,
  pauses,
  readTimeline,
  spaghettiResult,
  stops,
  switchesThatFollow,
  switchSteps,
} from './evaluate-lib.ts';
import { openBox, stl, volume } from './make-test-part.ts';
import { repositoryOf, startSession } from './session.ts';
import { JpegSplitter, stillName, stillTime } from './stills.ts';

const tmp = mkdtempSync(join(tmpdir(), 'detection-'));
const picture = (fill: number, size = 20): Buffer =>
  Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(size, fill), Buffer.from([0xff, 0xd9])]);

describe('the stills', () => {
  test('pictures come out whole, whatever the chunks look like', () => {
    const all = Buffer.concat([Buffer.from('noise'), picture(1), picture(2), picture(3)]);
    for (const size of [1, 3, 25, all.length]) {
      const splitter = new JpegSplitter();
      const out: Buffer[] = [];
      for (let i = 0; i < all.length; i += size) out.push(...splitter.push(all.subarray(i, i + size)));
      assert.deepEqual(out, [picture(1), picture(2), picture(3)], `chunks of ${size}`);
    }
  });

  test('a stream without an end does not grow for ever', () => {
    const splitter = new JpegSplitter(100);
    for (let i = 0; i < 50; i++)
      splitter.push(i === 0 ? picture(1, 90).subarray(0, 60) : Buffer.alloc(60, 7));
    assert.deepEqual(splitter.push(picture(2)), [picture(2)]);
  });

  test('a name holds the time and gives it back', () => {
    const at = new Date('2026-12-22T14:54:41.123Z');
    assert.equal(stillName(at), '2026-12-22T14-54-41.123Z.jpg');
    assert.equal(stillTime(stillName(at))?.getTime(), at.getTime());
    assert.equal(stillTime('session.json'), undefined);
  });
});

test('the test part is a closed, hollow box of the size the test names', () => {
  const box = openBox(20, 40, 0.84, 1);
  const edges = new Map<string, number>();
  for (const tri of box)
    for (let i = 0; i < 3; i++) {
      const [a, b] = [String(tri[i]), String(tri[(i + 1) % 3])];
      edges.set(`${a}>${b}`, (edges.get(`${a}>${b}`) ?? 0) + 1);
    }
  for (const [edge, times] of edges) {
    const [a, b] = edge.split('>');
    assert.equal(times, 1, edge);
    assert.equal(edges.get(`${b}>${a}`), 1, `the other side of ${edge}`);
  }
  const inner = 20 - 2 * 0.84;
  assert.ok(Math.abs(volume(box) - (20 * 20 * 40 - inner * inner * 39)) < 1e-6);
  assert.equal(stl(box).length, 84 + box.length * 50);
});

describe('a run', () => {
  const script = (name: string, code: string): { file: string; args: string[] } => {
    const file = join(tmp, name);
    writeFileSync(file, code);
    return { file: process.execPath, args: [file] };
  };
  const waiting = "process.on('SIGINT', () => process.exit(0)); setInterval(() => {}, 1000);";
  const until = async (ok: () => boolean): Promise<void> => {
    for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(ok(), 'did not happen in 10 s');
  };
  const cam = `process.stdout.write(Buffer.from('${picture(5).toString('hex')}', 'hex'));`;

  test('saves the stills, brings a stopped camera back and ends cleanly', async () => {
    const lines: string[] = [];
    const { stop, done } = startSession({
      label: 'test 1',
      outDir: join(tmp, 'runs'),
      camera: script('camera-that-stops.mjs', cam),
      recorder: (dir) => {
        const c = script(
          'recorder.mjs',
          `import fs from 'node:fs'; fs.writeFileSync(process.argv[2], 'x'); ${waiting}`,
        );
        return { ...c, args: [...c.args, join(dir, 'a.ndjson')] };
      },
      maxMs: 60_000,
      againMs: 50,
      log: (line) => lines.push(line),
    });
    await until(() => lines.filter((l) => l.includes('the camera stopped')).length >= 3);
    stop();
    stop();
    const result = await done;
    assert.ok(result.ok);
    assert.ok(result.stills >= 3);
    assert.match(result.dir, /\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z-test-1$/);
    assert.equal(readdirSync(join(result.dir, 'stills')).length, result.stills);
    assert.ok(existsSync(join(result.dir, 'a.ndjson')));
    const session = JSON.parse(readFileSync(join(result.dir, 'session.json'), 'utf8')) as {
      stills: number;
      ended: string;
    };
    assert.equal(session.stills, result.stills);
    assert.ok(session.ended);
  });

  test('a recorder that does not start ends the run at once, and says so', async () => {
    const { done } = startSession({
      label: 'bad',
      outDir: join(tmp, 'runs'),
      camera: script('camera-stays.mjs', cam + waiting),
      recorder: () => script('recorder-fails.mjs', "console.error('error: no login'); process.exit(1);"),
      maxMs: 60_000,
      log: () => {},
    });
    const result = await done;
    assert.equal(result.ok, false);
    assert.match(result.problems.join('\n'), /did not start/);
  });

  test('the time limit ends a run nobody stopped', async () => {
    const { done } = startSession({
      label: 'long',
      outDir: join(tmp, 'runs'),
      camera: script('camera-stays2.mjs', cam + waiting),
      recorder: () => script('recorder-stays.mjs', waiting),
      maxMs: 500,
      log: () => {},
    });
    assert.ok((await done).ok);
  });

  test('without stills only the reports are recorded', async () => {
    const { stop, done } = startSession({
      label: 'runout',
      outDir: join(tmp, 'runs'),
      recorder: () => script('recorder-alone.mjs', waiting),
      maxMs: 60_000,
      log: () => {},
    });
    setTimeout(stop, 300);
    const result = await done;
    assert.deepEqual([result.ok, result.stills, result.problems], [true, 0, []]);
  });

  test('a folder inside a repository is refused', () => {
    const repo = join(tmp, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    assert.equal(repositoryOf(join(repo, 'a', 'b')), repo);
    assert.throws(
      () =>
        startSession({
          label: 'x',
          outDir: join(repo, 'runs'),
          camera: { file: 'x', args: [] },
          recorder: () => ({ file: 'x', args: [] }),
          maxMs: 1,
        }),
      /lies in the repository/,
    );
  });
});

describe('the evaluation', () => {
  const fixture = (label: string): Line[] => {
    const dir = fileURLToPath(new URL('../../test/fixtures/printer/', import.meta.url));
    const name = readdirSync(dir).find((n) => n.endsWith(`-${label}.ndjson.gz`));
    assert.ok(name, label);
    return gunzipSync(readFileSync(join(dir, name)))
      .toString('utf8')
      .split('\n')
      .filter((l) => l !== '')
      .map((l) => JSON.parse(l) as Line);
  };
  const t0 = Date.parse('2026-12-22T15:00:00Z');
  const at = (s: number): string => new Date(t0 + s * 1000).toISOString();
  /** A made-up recording: one report a second, with what changes at which second. */
  const record = (
    seconds: number,
    steps: Record<number, object>,
    commands: Record<number, object> = {},
  ): Line[] => {
    let print: Record<string, unknown> = {
      command: 'push_status',
      gcode_state: 'RUNNING',
      print_error: 0,
      hms: [],
      xcam: { cfg: 7, spaghetti_detector: true, print_halt: true },
    };
    const out: Line[] = [];
    for (let s = 0; s <= seconds; s++) {
      if (commands[s]) out.push({ t: at(s), topic: 'device/X/report', payload: { print: commands[s] } });
      print = { ...print, ...steps[s], wifi_signal: `-${s % 7}dBm` };
      out.push({ t: at(s), topic: 'device/X/report', payload: { print } });
    }
    return out;
  };
  const resumed = { 5: { gcode_state: 'PAUSE' }, 20: { gcode_state: 'RUNNING' } };
  const asked = {
    4: { command: 'pause', is_from_mqtt: true },
    19: { command: 'resume', is_from_mqtt: true },
  };

  test('test 2 on a real recording: a resume, nothing detected, a stop from the network', () => {
    const timeline = readTimeline(fixture('pause-resume-stop'));
    const result = spaghettiResult(timeline);
    assert.equal(result.verdict, 'nothing');
    assert.equal(Math.round(result.afterS ?? 0), 43);
    assert.deepEqual(
      pauses(timeline).map((p) => p.asked),
      [true],
    );
    const [stop] = stops(timeline);
    assert.equal(stop?.asked, true);
    assert.ok(stop?.codeAfterS !== undefined && stop.codeAfterS > 16 && stop.codeAfterS < 17);
    // The printer's own camera at work for a print started over MQTT.
    assert.ok(timeline.commands.some((c) => c.by === 'camera' && c.text === 'M981 S14'));
    assert.deepEqual(switchesThatFollow(timeline), []);
  });

  test('test 2: detected, and the printer paused by itself', () => {
    const lines = record(
      200,
      { ...resumed, 110: { print_error: 0x0c008042 }, 111: { gcode_state: 'PAUSE' } },
      asked,
    );
    const result = spaghettiResult(readTimeline(lines));
    assert.equal(result.verdict, 'paused');
    assert.equal(result.detection?.code, '0C00-8042');
    assert.equal(result.afterS, 90);
    assert.equal(result.pausedAt, t0 + 111_000);
  });

  test('test 2: only the warning, and a pause a person made does not count as the printer own one', () => {
    const lines = record(
      200,
      { ...resumed, 80: { hms: [{ attr: 0x0c000300, code: 0x00030008 }] }, 90: { gcode_state: 'PAUSE' } },
      { ...asked, 89: { command: 'pause', is_from_mqtt: true } },
    );
    const result = spaghettiResult(readTimeline(lines));
    assert.equal(result.verdict, 'warned');
    assert.equal(result.detection?.code, '0C00-0300-0003-0008');
    assert.equal(result.afterS, 60);
  });

  test('test 2: a camera without a picture is no detection', () => {
    const lines = record(100, { ...resumed, 50: { hms: [{ attr: 0x0c000100, code: 0x00020008 }] } }, asked);
    const timeline = readTimeline(lines);
    assert.equal(spaghettiResult(timeline).verdict, 'nothing');
    assert.match(timeline.codes[0]?.blind ?? '', /no camera image/);
  });

  test('test 1: one step for each press, with the bits, and which switches came back', () => {
    const xcam = (spaghetti: boolean, halt: boolean, cfg: number): object => ({
      xcam: { cfg, spaghetti_detector: spaghetti, print_halt: halt },
    });
    const timeline = readTimeline(
      record(60, { 10: xcam(false, true, 5), 20: xcam(true, true, 7), 30: xcam(true, false, 3) }),
    );
    assert.deepEqual(
      switchSteps(timeline).map((s) => [(s.t - t0) / 1000, s.what]),
      [
        [10, ['xcam.cfg bits -1', 'xcam.spaghetti_detector true → false']],
        [20, ['xcam.cfg bits +1', 'xcam.spaghetti_detector false → true']],
        [30, ['xcam.cfg bits -2', 'xcam.print_halt true → false']],
      ],
    );
    assert.deepEqual(switchesThatFollow(timeline), [
      { name: 'xcam.spaghetti_detector', followed: true },
      { name: 'xcam.print_halt', followed: false },
    ]);
  });

  test('test 1: the guess for the AMS auto refill, and slots that stand in for each other', () => {
    const flag = (on: boolean): number => -1066969704 ^ (on ? 0 : 1 << 10);
    const report = (on: boolean): object => ({
      cfg: on ? '4C10057DA99' : '4C10053DA99',
      home_flag: flag(on),
      device: { extruder: { info: [{ id: 0, filam_bak: on ? [3] : [], temp: 1 }] } },
    });
    const timeline = readTimeline(record(40, { 0: report(true), 10: report(false), 20: report(true) }));
    assert.deepEqual(
      switchSteps(timeline).map((s) => s.what),
      [
        [
          'cfg bits -18',
          'home_flag bits -10',
          'refill.home_flag bit 10 1 → 0',
          'refill.cfg bit 18 1 → 0',
          'refill.filam_bak [[3]] → [[]]',
        ],
        [
          'cfg bits +18',
          'home_flag bits +10',
          'refill.home_flag bit 10 0 → 1',
          'refill.cfg bit 18 0 → 1',
          'refill.filam_bak [[]] → [[3]]',
        ],
      ],
    );
    assert.ok(switchesThatFollow(timeline).every((s) => s.followed));
    // The real recording with the same filament in two slots.
    const real = readTimeline(fixture('slot-insert')).changes.filter((c) => c.path === 'refill.filam_bak');
    assert.deepEqual(real[0]?.to, [[3]]);
  });

  test('bits of numbers and of hex strings', () => {
    assert.deepEqual(bitChanges(-1066969704, -1066969704 ^ (1 << 10)), ['-10']);
    assert.deepEqual(bitChanges('4C10057DA99', '5C10057DA99'), ['+40']);
    assert.deepEqual(bitChanges(8089015, 8089013), ['-1']);
    assert.deepEqual(bitChanges(undefined, 3), []);
  });

  test('test 4: a pause at the screen shows what else changed, without what changes all the time', () => {
    const timeline = readTimeline(record(120, { 70: { gcode_state: 'PAUSE', who: 'screen' } }));
    assert.deepEqual(
      pauses(timeline).map((p) => p.asked),
      [false],
    );
    assert.deepEqual(
      changesAround(timeline, t0 + 70_000).map((c) => c.path),
      ['gcode_state', 'who'],
    );
  });
});
