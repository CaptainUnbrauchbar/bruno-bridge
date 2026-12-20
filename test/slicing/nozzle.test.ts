// The nozzle a slicing is for: what the printer reports, and what it reported last.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { createNozzleMemory, nozzleOf, type ReportedNozzle } from '../../src/services/slicing/nozzle.ts';

let db: Database;
beforeEach(() => {
  db = openDatabase(':memory:');
  migrate(db);
});
afterEach(() => db.close());

const reported = (diameter: number | null, type: string | null = 'HS01'): ReportedNozzle => ({
  diameter,
  flow: type === null ? null : type[1] === 'H' ? 'high_flow' : type[1] === 'S' ? 'standard' : null,
  type,
});
const NOTHING: ReportedNozzle = { diameter: null, flow: null, type: null };
const rows = () =>
  db.all<{ diameter: number; flow: string | null; type_code: string | null }>(
    'SELECT diameter, flow, type_code FROM printer_nozzle',
  );

describe('the nozzle to slice for', () => {
  it('is not known while the printer never reported one', () => {
    const memory = createNozzleMemory(db);

    expect(memory.current(null)).toEqual({ diameter_mm: null, flow: null, known: false });
    expect(memory.current(NOTHING)).toEqual({ diameter_mm: null, flow: null, known: false });
    expect(nozzleOf(memory.current(null))).toBeNull();
  });

  it('is the one the printer reports now', () => {
    const memory = createNozzleMemory(db);
    memory.observe(reported(0.4));

    const now = memory.current(reported(0.8, 'HH01'));

    expect(now).toEqual({ diameter_mm: 0.8, flow: 'high_flow', known: true });
    expect(nozzleOf(now)).toEqual({ diameter: 0.8, flow: 'high_flow' });
  });

  it('is the one the printer reported last while it reports none: the printer is off', () => {
    const memory = createNozzleMemory(db);
    memory.observe(reported(0.6));

    expect(memory.current(NOTHING)).toEqual({ diameter_mm: 0.6, flow: 'standard', known: true });
    expect(memory.current(null)).toEqual({ diameter_mm: 0.6, flow: 'standard', known: true });
  });

  it('is kept through a restart of the bridge', () => {
    createNozzleMemory(db).observe(reported(0.8, 'HH01'));

    const restarted = createNozzleMemory(db);

    expect(restarted.current(NOTHING)).toEqual({ diameter_mm: 0.8, flow: 'high_flow', known: true });
    expect(rows()).toEqual([{ diameter: 0.8, flow: 'high_flow', type_code: 'HH01' }]);
  });

  it('is not known with a diameter and a kind of nozzle the bridge cannot read', () => {
    const memory = createNozzleMemory(db);
    memory.observe(reported(0.4));

    // The flow type of the nozzle before is never kept for what may be another nozzle.
    const odd = reported(0.4, 'HZ01');
    memory.observe(odd);

    expect(memory.current(odd)).toEqual({ diameter_mm: 0.4, flow: null, known: false });
    expect(memory.current(NOTHING)).toEqual({ diameter_mm: 0.4, flow: null, known: false });
    expect(nozzleOf(memory.current(NOTHING))).toBeNull();
    expect(rows()).toEqual([{ diameter: 0.4, flow: null, type_code: 'HZ01' }]);
  });

  it('keeps what was reported while a report names no nozzle', () => {
    const memory = createNozzleMemory(db);
    memory.observe(reported(0.6));

    memory.observe(NOTHING);
    memory.observe({ diameter: 0, flow: 'standard', type: 'HS01' });

    expect(rows()).toEqual([{ diameter: 0.6, flow: 'standard', type_code: 'HS01' }]);
  });

  it('writes only when the nozzle changed, and one row for ever', () => {
    let writes = 0;
    const counting: Database = {
      ...db,
      run: (sql, ...params) => {
        writes += 1;
        return db.run(sql, ...params);
      },
    };
    const memory = createNozzleMemory(counting, { now: () => new Date('2026-12-20T12:00:00Z') });

    for (let report = 0; report < 50; report += 1) memory.observe(reported(0.4));
    // The printer says 0.4, a preset "0.40": the same nozzle.
    memory.observe(reported(0.4000001));
    expect(writes).toBe(1);

    memory.observe(reported(0.6));
    memory.observe(reported(0.6, 'HH01'));
    expect(writes).toBe(3);
    expect(rows()).toEqual([{ diameter: 0.6, flow: 'high_flow', type_code: 'HH01' }]);
    expect(db.get<{ reported_at: string }>('SELECT reported_at FROM printer_nozzle')?.reported_at).toBe(
      '2026-12-20T12:00:00Z',
    );
  });

  it('never throws when the database cannot be read or written, and says so', () => {
    const errors: unknown[] = [];
    const broken: Database = {
      ...db,
      get: () => {
        throw new Error('database is locked');
      },
      run: () => {
        throw new Error('database is locked');
      },
    };
    const memory = createNozzleMemory(broken, { onError: (err) => errors.push(err) });

    expect(() => memory.observe(reported(0.4))).not.toThrow();
    // What the printer reports now is still taken; without a report nothing is known.
    expect(memory.current(reported(0.4))).toEqual({ diameter_mm: 0.4, flow: 'standard', known: true });
    expect(memory.current(NOTHING)).toEqual({ diameter_mm: null, flow: null, known: false });
    expect(errors.length).toBeGreaterThan(0);
  });
});
