// The run-out cases of the review of 2026-12-22 through the whole bridge (./world.ts). What they share: the question
// "was the spool empty?" takes a spool to 0 g in the inventory, so it must never be about a spool that did not run out
// – whatever the order in which the slot is reported empty, a new spool is pushed in and the print stops.

import { describe, expect, it } from 'vitest';
import {
  fromA2,
  HMS_A2_RAN_OUT,
  NEW,
  OLD,
  ORDERS,
  pla,
  runDry,
  RUNOUT_CODE,
  RUNOUT_CODE_EXTERNAL,
  STANDBY,
  startWorld,
  WHITE,
  type World,
  type WorldSpool,
} from './world.ts';

const refusal = (work: () => unknown): string | null => {
  try {
    work();
    return null;
  } catch (error) {
    return (error as Error).message;
  }
};
const goOn = (world: World, percent = 64, layer = 128) =>
  world.say({ state: 'RUNNING', error: 0, feed: 1, percent, layer }, 3);

describe.each(ORDERS)('a slot reported empty %s the print stops', (order) => {
  it('asks about the spool that ran out, and a yes goes with its part of the print', async () => {
    const world = await fromA2();
    runDry(world, order);
    expect(world.runout()).toMatchObject({
      waiting: true,
      resume_blocked: true,
      question: true,
      spool: { id: OLD.id, name: OLD.name },
      left_g: 77,
      percent: 63,
      layer: 126,
    });
    world.answer(true);
    world.say({ trays: [null, pla(), null, null] });
    expect(world.runout()).toMatchObject({ choose_spool: true, resume_blocked: false, empty: true });
    await world.assign(1, NEW);
    goOn(world);
    world.finish();
    expect(world.booked()).toEqual([
      [OLD.id, 63, true],
      [NEW.id, 37, 'no run-out'],
    ]);
  });

  it('asks about it as well when the printer goes on from an equal slot by itself', async () => {
    const world = await fromA2({ spools: { 1: OLD, 3: STANDBY }, trays: [null, pla(), null, pla()] });
    if (order === 'before') world.say({ trays: [null, null, null, pla()] }, 2);
    if (order === 'at') world.say({ trays: [null, null, null, pla()], feed: 3, percent: 63, layer: 126 });
    world.say({ feed: 3, percent: 63, layer: 126 }, 3);
    if (order === 'after') {
      // Nothing proves it yet: the slot of the print still holds a spool.
      expect(world.runout()).toBeNull();
      world.say({ trays: [null, null, null, pla()], percent: 64, layer: 128 });
    }
    expect(world.runout()).toMatchObject({
      waiting: false,
      question: true,
      spool: { id: OLD.id },
      next: { by_itself: true, slot: { tray_id: 3 }, spool: { id: STANDBY.id } },
    });
    world.answer(true);
    world.finish();
    expect(world.booked()).toEqual([
      [OLD.id, 63, true],
      [STANDBY.id, 37, 'no run-out'],
    ]);
  });
});

describe('a new spool pushed into the emptied slot while the rest in the tube still feeds', () => {
  /** A2 empty at 60 %, the new spool in it and scanned at 61 %, the tube dry at 63 %. */
  async function early(options: Parameters<typeof fromA2>[0] = {}) {
    const world = await fromA2(options);
    const standby = world.look().trays[3] ?? null;
    world.say({ trays: [null, null, null, standby] });
    world.say({ percent: 61, layer: 122 });
    world.say({ trays: [null, pla(), null, standby] });
    await world.assign(1, NEW);
    world.say({ percent: 62, layer: 124 });
    return world;
  }

  it('the old spool has run out by then, and is asked about', async () => {
    const world = await early();
    expect(world.runout()).toMatchObject({
      waiting: false,
      question: true,
      spool: { id: OLD.id },
      next: { by_itself: false, spool: { id: NEW.id } },
    });
  });

  it('the pause that follows is that same run-out: the new spool is never asked about', async () => {
    const world = await early();
    const id = world.runout()?.id;
    world.say({ state: 'PAUSE', error: RUNOUT_CODE, percent: 63, layer: 126 }, 2);
    expect(world.runout()).toMatchObject({
      id,
      waiting: true,
      resume_blocked: false,
      spool: { id: OLD.id },
      percent: 63,
      layer: 126,
      next: { by_itself: false, spool: { id: NEW.id } },
    });
    world.answer(true);
    goOn(world, 70, 140);
    world.finish();
    // What the tube held went to the old spool.
    expect(world.booked()).toEqual([
      [OLD.id, 63, true],
      [NEW.id, 37, 'no run-out'],
    ]);
  });

  it('an answer given before that pause stays', async () => {
    const world = await early();
    world.answer(true);
    world.say({ state: 'PAUSE', error: RUNOUT_CODE, percent: 63, layer: 126 });
    expect(world.runout()).toMatchObject({ waiting: true, empty: true });
    world.stop();
    expect(world.booked()).toEqual([[OLD.id, 63, true]]);
  });

  it('through a restart of the bridge between them', async () => {
    const world = await early();
    world.restart();
    world.say({ state: 'PAUSE', error: RUNOUT_CODE, percent: 63, layer: 126 });
    expect(world.runout()).toMatchObject({ waiting: true, spool: { id: OLD.id }, percent: 63 });
  });

  it('the printer going on from an equal slot is that same run-out too', async () => {
    const world = await early({ spools: { 1: OLD, 3: STANDBY }, trays: [null, pla(), null, pla()] });
    world.say({ feed: 3, percent: 63, layer: 126 }, 3);
    expect(world.runout()).toMatchObject({
      waiting: false,
      spool: { id: OLD.id },
      next: { by_itself: true, spool: { id: STANDBY.id } },
    });
    world.answer(true);
    world.finish();
    expect(world.booked()).toEqual([
      [OLD.id, 63, true],
      [STANDBY.id, 37, 'no run-out'],
    ]);
  });

  it('pulled out and pushed in once more: still the old spool', async () => {
    const world = await early();
    world.say({ trays: [null, null, null, null] });
    world.say({ trays: [null, pla(), null, null] });
    await world.assign(1, NEW);
    world.say({ state: 'PAUSE', error: RUNOUT_CODE, percent: 63, layer: 126 });
    expect(world.runout()).toMatchObject({ waiting: true, spool: { id: OLD.id } });
    world.stop();
    expect(world.booked()).toEqual([[OLD.id, 63, null]]);
  });

  it('a pause soon after the resume, the new spool still in its slot: the same run-out again', async () => {
    const world = await early();
    world.say({ state: 'PAUSE', error: RUNOUT_CODE, percent: 63, layer: 126 });
    goOn(world, 64, 128);
    world.say({ state: 'PAUSE', error: RUNOUT_CODE });
    expect(world.runout()).toMatchObject({ waiting: true, spool: { id: OLD.id }, percent: 64 });
    world.stop();
    expect(world.booked()).toEqual([[OLD.id, 64, null]]);
  });

  it('the wrong spool chosen first and put right at once: neither is asked about', async () => {
    const world = await early();
    await world.assign(1, STANDBY);
    world.say({ state: 'PAUSE', error: RUNOUT_CODE, percent: 63, layer: 126 });
    expect(world.runout()).toMatchObject({ spool: { id: OLD.id }, next: { spool: { id: STANDBY.id } } });
    goOn(world, 70, 140);
    world.finish();
    expect(world.booked()).toEqual([
      [OLD.id, 63, null],
      [STANDBY.id, 37, 'no run-out'],
    ]);
  });

  it('much later the new spool can run out itself', async () => {
    const world = await early();
    world.say({ percent: 80, layer: 160 });
    world.say({ trays: [null, null, null, null] });
    world.say({ state: 'PAUSE', error: RUNOUT_CODE, percent: 82, layer: 164, feed: null });
    expect(world.runout()).toMatchObject({ waiting: true, spool: { id: NEW.id }, percent: 82 });
  });

  // A file of 400 g over 200 layers: 2 g a layer by the average, though a thin top may take next to nothing.
  const heavy = { filaments: [{ grams: 400, slot: 1 }] };

  it('more printed since than the tube holds, by the average: still the old spool', async () => {
    const world = await early(heavy);
    world.say({ state: 'PAUSE', error: RUNOUT_CODE, percent: 64, layer: 128 }, 3);
    expect(world.runout()).toMatchObject({
      waiting: true,
      resume_blocked: false,
      spool: { id: OLD.id },
      percent: 64,
      next: { by_itself: false, spool: { id: NEW.id } },
    });
    world.answer(true);
    // Taking the new spool out in that pause proves nothing about it.
    world.say({ trays: [null, null, null, null] }, 3);
    expect(world.runout()).toMatchObject({ waiting: true, spool: { id: OLD.id }, empty: true });
    world.stop();
    expect(world.booked()).toEqual([[OLD.id, 256, true]]);
  });

  it('and as well after the wrong spool was chosen first and put right that late', async () => {
    const world = await early(heavy);
    world.say({ percent: 64, layer: 128 });
    await world.assign(1, STANDBY);
    world.say({ state: 'PAUSE', error: RUNOUT_CODE, percent: 65, layer: 130 }, 3);
    expect(world.runout()).toMatchObject({
      waiting: true,
      spool: { id: OLD.id },
      next: { spool: { id: STANDBY.id } },
    });
    world.stop();
    expect(world.booked()).toEqual([[OLD.id, 260, null]]);
  });

  it('and as well when the printer goes on from an equal slot', async () => {
    const world = await early({
      ...heavy,
      spools: { 1: OLD, 3: STANDBY },
      trays: [null, pla(), null, pla()],
    });
    world.say({ feed: 3, percent: 64, layer: 128 }, 3);
    expect(world.runout()).toMatchObject({
      waiting: false,
      spool: { id: OLD.id },
      next: { by_itself: true, spool: { id: STANDBY.id } },
    });
    world.finish();
    expect(world.booked()).toEqual([
      [OLD.id, 256, null],
      [STANDBY.id, 144, 'no run-out'],
    ]);
  });

  it.each(ORDERS)(
    'the printer never stopped for the old one, and the new one runs out long after, reported empty %s the pause',
    async (order) => {
      const world = await early();
      world.say({ percent: 84, layer: 168 });
      if (order === 'before') world.say({ trays: [null, null, null, null] }, 2);
      const pause = { state: 'PAUSE', error: RUNOUT_CODE, percent: 85, layer: 170 } as const;
      if (order === 'after') world.say(pause);
      world.say({ ...pause, trays: [null, null, null, null] }, 3);
      expect(world.runout()).toMatchObject({ waiting: true, percent: 85, spool: { id: NEW.id } });
      world.answer(true);
      world.stop();
      expect(world.booked()).toEqual([
        [OLD.id, 61, null],
        [NEW.id, 24, true],
      ]);
    },
  );

  it('the old spool put into another slot was not empty: no run-out', async () => {
    const world = await fromA2();
    world.say({ trays: [null, null, null, null] });
    world.say({ percent: 61, layer: 122, trays: [null, pla(), null, pla()] });
    world.moved(OLD, 3);
    await world.assign(1, NEW);
    world.say({ percent: 62, layer: 124 });
    expect(world.runout()).toBeNull();
    expect(world.spans()[0]).toEqual(['A2', OLD.id, 0, 60, 'spool_change']);
  });
});

describe('a slot named as feeding that does not feed', () => {
  const withA4 = (color?: string) =>
    fromA2({ spools: { 1: OLD, 3: STANDBY }, trays: [null, pla(), null, pla(color)] });

  it('in one report, while the print runs on from its own: nothing ran out', async () => {
    const world = await withA4();
    world.say({ feed: 3 });
    world.say({ feed: 1, percent: 61, layer: 122 }, 3);
    expect(world.runout()).toBeNull();
    expect(world.spans()).toEqual([['A2', OLD.id, 0, null, null]]);
  });

  it('again and again, while the slot of the print is not reported empty', async () => {
    const world = await withA4();
    world.say({ feed: 3 }, 20);
    expect(world.runout()).toBeNull();
    world.finish();
    expect(world.booked()).toEqual([[OLD.id, 100, 'no run-out']]);
  });

  it('in fewer than three reports in a row, although the slot of the print is empty', async () => {
    const world = await withA4();
    world.say({ trays: [null, null, null, pla()], percent: 61, layer: 122 }, 2);
    for (let round = 0; round < 5; round += 1) {
      world.say({ feed: 3 }, 2);
      world.say({ feed: null });
    }
    expect(world.runout()).toBeNull();
  });

  it('while the AMS reads a slot', async () => {
    const world = await withA4();
    world.say({ trays: [null, null, null, pla()], percent: 61, layer: 122 }, 2);
    world.say({ feed: 3, reading: 3 }, 10);
    expect(world.runout()).toBeNull();
    world.say({ reading: null }, 3);
    expect(world.runout()).toMatchObject({ next: { by_itself: true } });
  });

  it('with another colour than the print', async () => {
    const world = await withA4(WHITE);
    world.say({ trays: [null, null, null, pla(WHITE)], percent: 61, layer: 122 }, 2);
    world.say({ feed: 3 }, 10);
    expect(world.runout()).toBeNull();
  });
});

describe('the external holder', () => {
  const EXT: WorldSpool = { id: 13, name: 'PLA external', quantity: 140 };
  const EXT2: WorldSpool = { id: 15, name: 'PLA external 2', quantity: 1000 };
  const onHolder = () =>
    startWorld({
      filaments: [{ grams: 100, slot: 'ext' }],
      spools: { ext: EXT },
      others: [EXT2],
      trays: [null, null, null, null],
      feed: 'ext',
    });
  const pause = (world: World) =>
    world.say({ state: 'PAUSE', error: RUNOUT_CODE_EXTERNAL, percent: 62, layer: 124 });
  const on = (world: World, percent = 70) =>
    world.say({ state: 'RUNNING', error: 0, percent, layer: percent * 2 }, 2);

  it('empty: which spool is on it next is not known, and is asked', async () => {
    const world = await onHolder();
    pause(world);
    expect(world.runout()).toMatchObject({
      waiting: true,
      question: true,
      choose_spool: false,
      spool: { id: EXT.id },
    });
    expect(world.answer(true)).toMatchObject({ empty: true, choose_spool: true, next: null });
    on(world);
    expect(world.runout()).toMatchObject({ waiting: false, empty: true, choose_spool: true });
    world.finish();
    expect(world.booked()).toEqual([
      [EXT.id, 62, true],
      [null, 38, 'no run-out'],
    ]);
  });

  it('the next spool, assigned while the print goes on, takes everything since the run-out', async () => {
    const world = await onHolder();
    pause(world);
    world.answer(true);
    on(world, 66);
    await world.assign('ext', EXT2);
    expect(world.runout()).toMatchObject({
      choose_spool: false,
      empty: true,
      next: { spool: { id: EXT2.id } },
    });
    world.finish();
    expect(world.booked()).toEqual([
      [EXT.id, 62, true],
      [EXT2.id, 38, 'no run-out'],
    ]);
  });

  it('not empty: the same spool goes on, and nothing is asked any more', async () => {
    const world = await onHolder();
    pause(world);
    expect(world.answer(false)).toMatchObject({ empty: false, choose_spool: false });
    on(world);
    expect(world.runout()).toBeNull();
    world.finish();
    expect(world.booked()).toEqual([[EXT.id, 100, 'no run-out']]);
  });

  it('the answer can be changed both ways while the printer waits', async () => {
    const world = await onHolder();
    pause(world);
    world.answer(true);
    expect(world.answer(false)).toMatchObject({ choose_spool: false });
    expect(world.answer(true)).toMatchObject({ choose_spool: true });
    world.answer(false);
    on(world);
    world.finish();
    expect(world.booked()).toEqual([[EXT.id, 100, 'no run-out']]);
  });

  it('unanswered: the question stays while the print goes on, and the rest is nobody’s', async () => {
    const world = await onHolder();
    pause(world);
    on(world);
    expect(world.runout()).toMatchObject({ waiting: false, question: true, empty: null, choose_spool: true });
    world.restart();
    world.say({ percent: 80, layer: 160 });
    world.finish();
    expect(world.booked()).toEqual([
      [EXT.id, 62, null],
      [null, 38, 'no run-out'],
    ]);
  });
});

describe('the resume', () => {
  it('is not refused while another slot is reported as feeding, whatever its colour', async () => {
    const white: WorldSpool = { id: 21, name: 'PLA White', quantity: 500, color: WHITE };
    const world = await fromA2({ spools: { 1: OLD, 0: white }, trays: [pla(WHITE), pla(), null, null] });
    runDry(world, 'at');
    expect(refusal(() => world.requireResumable())).not.toBeNull();
    world.say({ feed: 0, error: 0 });
    expect(world.runout()).toMatchObject({ waiting: true, resume_blocked: false });
    expect(refusal(() => world.requireResumable())).toBeNull();
    // Another colour is not taken for the filament of the print: the rest is booked to no spool.
    world.say({ state: 'RUNNING', percent: 65, layer: 130 }, 5);
    expect(world.runout()).toMatchObject({ spool: { id: OLD.id }, next: null });
    world.finish();
    expect(world.booked()).toEqual([
      [OLD.id, 63, null],
      [null, 37, 'no run-out'],
    ]);
  });
});

describe('a yes that no booking could carry', () => {
  it('is not asked for in the first layer, which a split by layers gives to the next spool', async () => {
    const world = await fromA2({ percent: 1, layer: 0 });
    world.say({ percent: 6 });
    world.say({ state: 'PAUSE', error: RUNOUT_CODE, trays: [null, null, null, null], feed: null });
    expect(world.runout()).toMatchObject({ waiting: true, question: false, spool: { id: OLD.id } });
    expect(refusal(() => world.answer(true))).not.toBeNull();
  });

  it('nor for a file without weights', async () => {
    const world = await fromA2({ filaments: [{ grams: null, slot: 1 }] });
    runDry(world, 'at');
    expect(world.runout()).toMatchObject({ waiting: true, question: false });
  });
});

describe('a pause after a run-out', () => {
  it('the slot that stood in is empty as well before anything was printed: the printer waits again', async () => {
    const world = await fromA2({ spools: { 1: OLD, 3: STANDBY }, trays: [null, pla(), null, pla()] });
    world.say({ percent: 62, layer: 124, trays: [null, null, null, pla()] });
    world.say({ feed: 3 }, 3);
    expect(world.runout()).toMatchObject({ waiting: false, next: { by_itself: true } });
    world.say({ trays: [null, null, null, null], state: 'PAUSE', error: RUNOUT_CODE });
    expect(world.runout()).toMatchObject({
      waiting: true,
      resume_blocked: true,
      next: null,
      spool: { id: OLD.id },
    });
  });

  it('the slot that stood in runs out a little later: that spool is asked about, not taken for the first', async () => {
    const world = await fromA2({ spools: { 1: OLD, 3: STANDBY }, trays: [null, pla(), null, pla()] });
    world.say({ percent: 62, layer: 124, trays: [null, null, null, pla()] });
    world.say({ feed: 3 }, 3);
    world.say({ percent: 64, layer: 128 });
    world.say({ state: 'PAUSE', error: RUNOUT_CODE });
    expect(world.runout()).toMatchObject({
      waiting: true,
      slot: { tray_id: 3 },
      spool: { id: STANDBY.id },
      percent: 64,
    });
  });

  /** The old spool ran out at 63 % and was not empty, the new one is in A2 and prints. */
  async function second(spool: WorldSpool = NEW) {
    const world = await fromA2({ spools: { 1: OLD, 3: STANDBY }, trays: [null, pla(), null, pla(WHITE)] });
    runDry(world, 'at');
    world.answer(false);
    world.say({ trays: [null, pla(), null, pla(WHITE)] });
    await world.assign(1, spool);
    goOn(world, 64, 128);
    return world;
  }
  const empty = { trays: [null, null, null, pla(WHITE)] };
  const pause = { state: 'PAUSE', error: RUNOUT_CODE } as const;

  it.each(ORDERS)('the next spool runs out long after, reported empty %s the pause', async (order) => {
    const world = await second();
    world.say({ percent: 84, layer: 168 });
    if (order === 'before') world.say(empty, 2);
    if (order === 'after') world.say({ ...pause, percent: 85, layer: 170 });
    world.say({ ...pause, ...empty, percent: 85, layer: 170 }, 3);
    expect(world.runout()).toMatchObject({ waiting: true, percent: 85, spool: { id: NEW.id }, empty: null });
    world.answer(true);
    world.stop();
    expect(world.booked()).toEqual([
      [OLD.id, 63, false],
      [NEW.id, 22, true],
    ]);
  });

  it('long after, with the next spool still in its slot: that one has not run out', async () => {
    const world = await second();
    world.say({ percent: 84, layer: 168 });
    world.say({ ...pause, percent: 85, layer: 170 }, 5);
    // Not after somebody has taken it out either.
    world.say(empty, 3);
    expect(world.runout()).toMatchObject({ waiting: false, percent: 63, spool: { id: OLD.id } });
    world.stop();
    expect(world.booked()).toEqual([
      [OLD.id, 63, false],
      [NEW.id, 22, 'no run-out'],
    ]);
  });

  it('long after, another slot is named while the next spool is still in its own: no switch', async () => {
    const world = await fromA2({ spools: { 1: OLD, 3: STANDBY }, trays: [null, pla(), null, pla()] });
    world.say({
      state: 'PAUSE',
      error: RUNOUT_CODE,
      percent: 63,
      layer: 126,
      trays: [null, null, null, pla()],
    });
    world.say({ trays: [null, pla(), null, pla()] });
    await world.assign(1, NEW);
    goOn(world, 64, 128);
    world.say({ percent: 85, layer: 170 });
    world.say({ feed: 3 }, 10);
    world.say({ feed: 1 });
    world.finish();
    expect(world.booked()).toEqual([
      [OLD.id, 63, null],
      [NEW.id, 37, 'no run-out'],
    ]);
  });

  it.each([
    ['the same spool', OLD],
    ['another one', NEW],
  ])('%s, pushed in after a "no", runs out soon: asked anew', async (_which, spool) => {
    const world = await second(spool);
    world.say({ ...pause, ...empty, percent: 65, layer: 130 }, 2);
    expect(world.runout()).toMatchObject({
      waiting: true,
      percent: 65,
      question: true,
      spool: { id: spool.id },
      empty: null,
    });
  });

  it('by a person, with the message of the run-out still listed, is none', async () => {
    const world = await fromA2();
    runDry(world, 'at', { hms: [HMS_A2_RAN_OUT] });
    world.answer(true);
    world.say({ trays: [null, pla(), null, null] });
    await world.assign(1, NEW);
    goOn(world, 70, 140);
    world.say({ percent: 80, layer: 160 });
    world.say({ state: 'PAUSE' }, 2);
    expect(world.runout()).toMatchObject({ waiting: false, spool: { id: OLD.id }, percent: 63 });
    expect(world.spans()).toHaveLength(2);
    // Also after a restart in that pause.
    world.restart();
    expect(world.spans()).toHaveLength(2);
    // The new spool running out is one, though the message never went away.
    world.say({ state: 'RUNNING' });
    world.say({ percent: 90, layer: 180, trays: [null, null, null, null] });
    world.say({ state: 'PAUSE', percent: 91, layer: 182 });
    expect(world.runout()).toMatchObject({ waiting: true, spool: { id: NEW.id } });
  });

  it('a resume the printer refuses, with the same message, waits on for the same run-out', async () => {
    const world = await fromA2();
    runDry(world, 'at', { hms: [HMS_A2_RAN_OUT] });
    world.say({ state: 'RUNNING', error: 0 });
    expect(world.runout()).toMatchObject({ waiting: false });
    world.say({ state: 'PAUSE', error: RUNOUT_CODE });
    expect(world.runout()).toMatchObject({ waiting: true, spool: { id: OLD.id } });
  });
});
