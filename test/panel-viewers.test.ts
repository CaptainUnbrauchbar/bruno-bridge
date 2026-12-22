// The touch panel's badge of who watches the printer's camera: when it is there and what it says.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseLiveMessage, TEXTS, viewersView } from '../public/panel/logic.js';

const now = new Date('2026-12-22T14:30:00Z');
const guest = { id: 'user:7', name: 'Mara Beispiel', admin: false, since: '2026-12-22T14:03:00Z' };
const admin = { id: 'user:1', name: 'Jonas Muster', admin: true, since: '2026-12-22T14:10:00Z' };
const view = (viewers: unknown, lang: 'de' | 'en' = 'de') =>
  viewersView(viewers, TEXTS[lang], lang, now, 'UTC');

describe('the badge of who watches', () => {
  it('is not there while nobody does, nor for a list the panel cannot read', () => {
    expect(view([])).toBeNull();
    expect(view(undefined)).toBeNull();
    expect(view([null, { name: 'ohne id' }])).toBeNull();
  });

  it('counts the persons and names each with the time they started, in both languages', () => {
    expect(view([guest, admin])).toEqual({
      count: '2',
      label: 'Zuschauer der Kamera: 2',
      guest: true,
      rows: [
        { name: 'Mara Beispiel', since: 'seit 14:03' },
        { name: 'Jonas Muster', since: 'seit 14:10' },
      ],
    });
    expect(view([admin], 'en')).toEqual({
      count: '1',
      label: 'Watching the camera: 1',
      guest: false,
      rows: [{ name: 'Jonas Muster', since: 'since 14:10' }],
    });
  });

  it('calls an admin without a name "Admin", and gives the day of a start that is not today', () => {
    const rows = view([{ id: 'bridge:admin', name: null, admin: true, since: '2026-12-21T09:05:00Z' }])?.rows;
    expect(rows).toEqual([{ name: 'Admin', since: 'seit 21.12. 09:05' }]);
  });

  it('takes the list from the live message', () => {
    expect(parseLiveMessage(JSON.stringify({ type: 'camera_viewers', viewers: [guest] }))).toEqual({
      type: 'camera_viewers',
      viewers: [guest],
    });
    expect(parseLiveMessage('{"type":"camera_viewers"}')).toEqual({ type: 'invalid' });
  });

  it('is no part of the layout under the finger: a hold on the plate goes on when somebody starts to watch', () => {
    const script = readFileSync(new URL('../public/panel/panel.js', import.meta.url), 'utf8');
    const layout = /function currentLayout\(\) \{[\s\S]*?\n\}/.exec(script)?.[0] ?? '';
    expect(layout).toContain("$('btn-plug').hidden");
    expect(layout).not.toContain('btn-viewers');
  });
});
