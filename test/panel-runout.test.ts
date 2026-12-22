// The run-out of the print that runs on the panel's print card and in the AMS row, for each of its states.

import { describe, expect, it } from 'vitest';
import { isRunoutCode, parseLiveMessage, runoutSlotHint, runoutView, TEXTS } from '../public/panel/logic.js';
import { isRunoutError } from '../src/services/channel/notices.ts';
import { answerRunout, switchFeed } from '../src/services/history/segments.ts';
import { runoutOf, type RunoutInput } from '../src/services/runout/rules.ts';
import type { RecordSegment } from '../src/shared/history.ts';
import { A2, A4, BLUE, emptySlot, NEW, OLD, ranOut, record, slot, spool, T1 } from './runout/fixtures.ts';

const de = TEXTS.de;
const clock = () => '14:32';
const PETG = slot(0, spool(12), {
  reported: { ...slot(0, null).reported!, tray_info_idx: 'GFG99', tray_type: 'PETG' },
});

/** What the bridge says while it waits, with these slots around. */
const said = (
  segments: RecordSegment[] = ranOut(),
  slots = [PETG, emptySlot(1)],
  change: Partial<RunoutInput> = {},
) =>
  runoutOf({
    record: record(segments),
    reading: { state: 'paused' },
    slots: { fresh: true, slots },
    spool: (id) => [OLD, NEW, BLUE].find((known) => known.id === id) ?? null,
    taken: () => 62,
    booked: true,
    ...change,
  });
const view = (runout = said(), changing = false) => runoutView(runout, de, 'de', clock, changing);

describe('the print card with a run-out', () => {
  it('waits for a spool: the question, what to do next, and no resume', () => {
    expect(view()).toEqual({
      word: 'filament leer',
      since: 'wartet seit 14:32',
      phase: { name: 'A2 · PLA Black', colorHex: '#161616' },
      blocked: true,
      ask: { kind: 'question', title: 'War die Spule leer?', hint: 'Ja setzt sie im Inventar auf 0 g.' },
      choose: null,
      other: null,
      line: 'Neue Spule scannen und in A2 schieben, dann fortsetzen.',
    });
  });

  it('answered: says what the inventory gets, and the question again on Change', () => {
    const yes = said(answerRunout(ranOut(), 0, true, T1) ?? []);
    expect(view(yes)?.ask).toEqual({
      kind: 'answered',
      title: 'Spule war leer',
      hint: 'Nach dem Druck 0 g statt 44 g im Inventar',
    });
    expect(view(yes, true)?.ask?.kind).toBe('question');
    expect(view(said(answerRunout(ranOut(), 0, false, T1) ?? []))?.ask).toEqual({
      kind: 'answered',
      title: 'Spule war nicht leer',
      hint: 'Der Rest bleibt im Inventar.',
    });
  });

  it('names a spool of the same filament in another slot, as a hint without an action', () => {
    expect(view(said(ranOut(), [PETG, emptySlot(1), slot(3, BLUE)]))).toMatchObject({
      other: { title: 'A4 · PLA Blue · 740 g', hint: 'Andere Farbe: Blue statt Black', colorHex: '#0A2CA5' },
      line: 'Diese oder eine neue Spule scannen und in A2 schieben.',
      blocked: true,
    });
    expect(view(said(ranOut(), [emptySlot(1), slot(3, NEW)]))).toMatchObject({
      other: { hint: 'Gleiches Filament, gleiche Farbe' },
      blocked: false,
    });
  });

  it('a spool pushed in that nobody scanned: which one is it', () => {
    expect(view(said(ranOut(), [slot(1, null)]))).toMatchObject({
      word: null,
      since: 'wartet seit 14:32',
      phase: { name: 'A2 · Spule eingeschoben', colorHex: null },
      blocked: false,
      choose: {
        title: 'Welche Spule steckt in A2?',
        hint: 'Ohne Auswahl bucht der Rest auf keine Spule.',
      },
      line: null,
    });
  });

  it('a new spool is ready; another colour is said, nothing more', () => {
    expect(view(said(ranOut({ id: 9, name: 'PLA Black' }), [slot(1, NEW)]))).toMatchObject({
      word: null,
      phase: { name: 'A2 · neue Spule bereit' },
      choose: null,
      line: null,
    });
    expect(view(said(ranOut({ id: 11, name: 'PLA Blue' }), [slot(1, BLUE)]))?.line).toBe(
      'Andere Farbe: ab Schicht 143 Blue statt Black. Fortsetzen druckt so weiter.',
    );
  });

  it('the printer went on by itself: from where, and the question only', () => {
    const segments = switchFeed(ranOut(), A2, A4, { id: 9, name: 'PLA Black' }, 62, T1, 142, true) ?? [];
    const runout = said(segments, [emptySlot(1), slot(3, NEW)], { reading: { state: 'printing' } });
    expect(view(runout)).toMatchObject({
      word: null,
      phase: { name: 'A2 leer · weiter aus A4' },
      blocked: false,
      ask: { kind: 'question' },
      other: null,
      line: null,
    });
    expect(runoutSlotHint(runout, 0, 1, de)).toEqual({ waits: false, text: 'leer', meta: 'weiter aus A4' });
  });

  it('is nothing without one, and works in English without names', () => {
    expect(runoutView(null, de, 'de', clock)).toBeNull();
    const nameless = said(ranOut(null, null), [emptySlot(1), slot(3, null)]);
    expect(runoutView(nameless, TEXTS.en, 'en', () => null)).toMatchObject({
      word: 'out of filament',
      since: null,
      phase: { name: 'A2 · PLA', colorHex: '#161616FF' },
      ask: null,
      other: { title: 'A4 · PLA', hint: 'Same filament, same colour' },
    });
  });
});

describe('the AMS row of the slot that ran out', () => {
  it('waits and says what it takes; every other row says nothing', () => {
    expect(runoutSlotHint(said(), 0, 1, de)).toEqual({
      waits: true,
      text: 'wartet',
      meta: 'nimmt PLA (GFL99)',
    });
    expect(runoutSlotHint(said(), 0, 0, de)).toBeNull();
    expect(runoutSlotHint(null, 0, 1, de)).toBeNull();
    expect(runoutSlotHint(said(ranOut(), [slot(1, null)]), 0, 1, de)).toBeNull();
  });
});

describe('the code of a run-out', () => {
  it('is the one the bridge knows', () => {
    for (const code of [
      0x0700_8011, 0x0703_801a, 0x1200_8011, 0x1800_801a, 0x0500_8051, 0x0300_8011, 0x0300_8004, 0x0300_8015,
      0x2a00_8011, 0,
    ])
      expect(isRunoutCode(code), code.toString(16)).toBe(isRunoutError(code));
    expect(isRunoutCode(null)).toBe(false);
  });
});

describe('the live message', () => {
  it('brings a run-out or its end', () => {
    expect(parseLiveMessage('{"type":"runout","runout":null}')).toEqual({ type: 'runout', runout: null });
    expect(parseLiveMessage(JSON.stringify({ type: 'runout', runout: said() }))).toMatchObject({
      type: 'runout',
      runout: { id: '41-0' },
    });
    expect(parseLiveMessage('{"type":"runout"}')).toEqual({ type: 'invalid' });
    expect(parseLiveMessage('{"type":"runout","runout":[]}')).toEqual({ type: 'invalid' });
  });
});
