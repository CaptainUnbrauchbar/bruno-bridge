// GET /api/runout and PUT /api/runout/answer with tokens, and the resume that is refused while the slot is empty.

import { beforeEach, describe, expect, it } from 'vitest';
import { createSimulatedPrinterControl } from '../../src/adapters/printer/control-mock.ts';
import { createPrinterSimulation } from '../../src/adapters/printer/simulation.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { answerRunout } from '../../src/services/history/segments.ts';
import type { PrinterControlService } from '../../src/services/printer/control.ts';
import { emptyReading } from '../../src/services/printer/source.ts';
import { createRunoutService } from '../../src/services/runout/service.ts';
import type { PrintRecord } from '../../src/shared/history.ts';
import type { PrinterReading } from '../../src/shared/printer.ts';
import { RunoutStateSchema } from '../../src/shared/runout.ts';
import type { ErrorResponse } from '../../src/shared/schemas.ts';
import type { Slot } from '../../src/shared/slots.ts';
import type { Role } from '../../src/shared/roles.ts';
import { as, testApp } from '../helpers.ts';
import { emptySlot, NEW, OLD, ranOut, record, slot, T1 } from './fixtures.ts';

let print: PrintRecord | null;
let reading: PrinterReading;
let slots: Slot[];
let resumes: number;

beforeEach(() => {
  print = record(ranOut());
  reading = { ...emptyReading(null), state: 'paused' };
  slots = [emptySlot(1)];
  resumes = 0;
});

function app(booked = true) {
  const runout = createRunoutService({
    history: {
      open: () => print,
      answerRunout: (recordId, index, empty) => {
        if (print?.id !== recordId) return false;
        print = { ...print, segments: answerRunout(print.segments, index, empty, T1) ?? print.segments };
        return true;
      },
    },
    reading: () => reading,
    slots: {
      list: () => ({
        slots,
        fresh: true,
        stale_since: null,
        stale_reason: null,
        spools_stale: false,
        spools_synced_at: null,
      }),
    },
    spools: { find: (id) => [OLD, NEW].find((spool) => spool.id === id) ?? null },
    booked,
  });
  const control: PrinterControlService = {
    ...createSimulatedPrinterControl({
      source: createPrinterSimulation(),
      plate: () => ({ state: 'unknown', type: null }),
      log: silentLogger,
    }).control,
    resume: async () => {
      resumes += 1;
      return { state: 'printing', confirmed_at: T1 };
    },
  };
  return testApp({}, silentLogger, undefined, { runout, control });
}

const answer = (to: ReturnType<typeof app>, body: unknown, role: Role = 'panel', language = 'en') =>
  to.request('/api/runout/answer', {
    method: 'PUT',
    headers: as(role, { 'Content-Type': 'application/json', 'Accept-Language': language }),
    body: JSON.stringify(body),
  });
const message = async (res: Response) => ((await res.json()) as ErrorResponse).error.message;

describe('the run-out of the print that runs', () => {
  it('is read by the panel and the app, not by the slicer', async () => {
    for (const role of ['panel', 'admin'] as const) {
      const res = await app().request('/api/runout', { headers: as(role) });
      expect(res.status).toBe(200);
      expect(RunoutStateSchema.parse(await res.json()).runout).toMatchObject({ id: '41-0', waiting: true });
    }
    expect((await app().request('/api/runout', { headers: as('slicer') })).status).toBe(403);
    expect((await answer(app(), { id: '41-0', empty: true }, 'slicer')).status).toBe(403);
  });

  it('is null without one', async () => {
    print = null;
    const res = await app().request('/api/runout', { headers: as() });
    expect(await res.json()).toEqual({ runout: null });
  });

  it('takes the answer from the panel, and another one from the app', async () => {
    const running = app();
    const yes = await answer(running, { id: '41-0', empty: true });
    expect(yes.status).toBe(200);
    expect(RunoutStateSchema.parse(await yes.json()).runout?.empty).toBe(true);
    const no = await answer(running, { id: '41-0', empty: false }, 'admin');
    expect(RunoutStateSchema.parse(await no.json()).runout?.empty).toBe(false);
  });

  it('refuses an answer to another run-out, after the end, and where nothing is asked', async () => {
    expect((await answer(app(), { id: '41-2', empty: true })).status).toBe(409);
    expect((await answer(app(), { id: 'x', empty: true })).status).toBe(409);
    expect((await answer(app(false), { id: '41-0', empty: true })).status).toBe(409);
    print = null;
    const late = await answer(app(), { id: '41-0', empty: true }, 'panel', 'de');
    expect(late.status).toBe(409);
    expect(await message(late)).toBe(
      'Diese Frage ist nicht mehr offen. Das Gewicht der Spule lässt sich im Inventar ändern.',
    );
  });

  it('refuses a body without the answer', async () => {
    expect((await answer(app(), { id: '41-0' })).status).toBe(400);
    expect((await answer(app(), { empty: true })).status).toBe(400);
  });

  it('is not available on a bridge without print records', async () => {
    const res = await testApp().request('/api/runout', { headers: as() });
    expect(res.status).toBe(503);
  });
});

describe('the resume', () => {
  const resume = (to = app()) =>
    to.request('/api/printer/resume', { method: 'POST', headers: as('panel', { 'Accept-Language': 'de' }) });

  it('is refused while the slot that ran out is reported empty, and nothing is sent', async () => {
    const res = await resume();
    expect(res.status).toBe(409);
    expect(await message(res)).toBe('Slot A2 ist leer. Schieb zuerst eine Spule ein, dann fortsetzen.');
    expect(resumes).toBe(0);
  });

  it('goes out once a spool sits in it, and in every other pause', async () => {
    slots = [slot(1, null)];
    expect((await resume()).status).toBe(200);
    print = null;
    slots = [emptySlot(1)];
    expect((await resume()).status).toBe(200);
    expect(resumes).toBe(2);
  });
});
