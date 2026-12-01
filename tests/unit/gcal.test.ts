import { describe, expect, it } from 'vitest';
import { busyLabel, googlePlans, localDay, planColour, type ShownEvent } from '../../src/lib/gcal';
import { expand, freeSlots } from '../../src/lib/planner';

const ev = (o: Partial<ShownEvent>): ShownEvent => ({ id: 'e', calId: 'primary', title: 'X', startMs: 0, endMs: 0, allDay: false, startDay: null, endDay: null, link: 'https://g/e', color: '#123', ...o });

describe('Google events in the planner', () => {
  it('timed events keep their times and are read-only, with a link', () => {
    const s = new Date(2026, 11, 4, 9, 30).getTime();
    const [p] = googlePlans([ev({ title: 'Standup', startMs: s, endMs: s + 30 * 60_000 })]);
    expect(p).toMatchObject({ title: 'Standup', startMs: s, endMs: s + 1_800_000, allDay: false, virtual: true, roomId: null });
    expect(p.google).toEqual({ link: 'https://g/e', color: '#123' });
    expect(p.id).toBe('g-primary-e');
    expect(expand([p], s - 1, s + 1)).toHaveLength(1);
  });
  it('all-day events land on this phone’s own days (Google’s end date is the day after)', () => {
    const [one] = googlePlans([ev({ allDay: true, startDay: '2026-12-05', endDay: '2026-12-06' })]);
    expect(one.startMs).toBe(localDay('2026-12-05'));
    expect(one.endMs).toBeNull();
    const three = googlePlans([ev({ allDay: true, startDay: '2026-12-05', endDay: '2026-12-08' })]);
    expect(three.map((p) => p.startMs)).toEqual([localDay('2026-12-05'), localDay('2026-12-06'), localDay('2026-12-07')]);
    expect(new Set(three.map((p) => p.id)).size).toBe(3);
    expect(expand(three, localDay('2026-12-07'), localDay('2026-12-08'))).toHaveLength(1);
  });
  it('their colour is Google’s, not a chat’s', () => {
    const [p] = googlePlans([ev({})]);
    expect(planColour(p)).toBe('google');
    expect(planColour({ roomId: null })).toBe('sage');
  });
  it('Find a time skips Google busy times too', () => {
    const now = new Date(2026, 11, 7, 8, 0).getTime(); // a Monday morning
    const sevenPm = new Date(2026, 11, 7, 19, 0).getTime();
    expect(freeSlots([], now, 1)[0]).toBe(sevenPm);
    expect(freeSlots([[sevenPm - 30 * 60_000, sevenPm + 30 * 60_000]], now, 1)[0]).not.toBe(sevenPm);
  });
  it('says whose calendars were used', () => {
    expect(busyLabel(true, true, 'Sam')).toMatch(/both/);
    expect(busyLabel(true, false, 'Sam')).toMatch(/Sam hasn’t connected/);
    expect(busyLabel(false, true, 'Sam')).toMatch(/Sam’s Google Calendar/);
    expect(busyLabel(false, false, 'Sam')).toBe('');
  });
});
