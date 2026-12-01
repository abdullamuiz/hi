import { describe, expect, it } from 'vitest';
import { parseQuick } from '../../src/lib/quickadd';
import { fromWall, nextOccurrence, nextRemindAt, nthOccurrence, occurrencesIn, wallOf } from '../../src/lib/recur';
import {
  agreedOption, carriedLabel, colourOf, columns, expand, filterTasks, freeSlots, groupOf, groupTasks, OPEN, snoozeTo,
  stepsLabel, todaySummary, toIcs, tzPair, type Plan, type Task,
} from '../../src/lib/planner';

// Tuesday 1 December 2026, 10:00 local time.
const NOW = new Date(2026, 11, 1, 10, 0).getTime();
const local = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();

describe('quick add', () => {
  const q = (s: string, contacts: string[] = ['Sam', 'Maya', 'Mum']) => parseQuick(s, NOW, { contacts });

  it('reads a weekday and time, and the contact', () => {
    const r = q('Dinner with Sam Friday 7pm');
    expect(r.startMs).toBe(local(2026, 12, 4, 19));
    expect(r.allDay).toBe(false);
    expect(r.contactName).toBe('Sam');
    expect(r.title).toBe('Dinner with Sam');
    expect(r.understood).toBe(true);
  });
  it('reads monthly repeats on a day', () => {
    const r = q('Pay rent every 1st');
    expect(r.repeat).toBe('monthly');
    expect(r.startMs).toBe(local(2026, 12, 1)); // today is the 1st
    expect(r.allDay).toBe(true);
    expect(r.title).toBe('Pay rent');
    expect(q('Water plants every 15th').startMs).toBe(local(2026, 12, 15));
  });
  it('reads tomorrow + am', () => {
    const r = q('Gym tomorrow 6am');
    expect(r.startMs).toBe(local(2026, 12, 2, 6));
    expect(r.title).toBe('Gym');
  });
  it('reads "in 2 hours"', () => {
    const r = q('call mum in 2 hours');
    expect(r.startMs).toBe(NOW + 2 * 3_600_000);
    expect(r.title).toBe('Call mum');
  });
  it('reads numeric dates (unambiguous either way) with a time', () => {
    expect(q('dentist 12/14 3:30pm').startMs).toBe(local(2026, 12, 14, 15, 30));
    expect(q('dentist 14/12 3:30pm').startMs).toBe(local(2026, 12, 14, 15, 30));
    expect(parseQuick('x 3/4', NOW, { dayFirst: true }).startMs).toBe(local(2027, 4, 3));
    expect(parseQuick('x 3/4', NOW, { dayFirst: false }).startMs).toBe(local(2027, 3, 4));
    expect(q('dentist 12/14 3:30pm').title).toBe('Dentist');
  });
  it('reads month names', () => {
    expect(q('Concert 14 Dec 8pm').startMs).toBe(local(2026, 12, 14, 20));
    expect(q('Party on Jan 3rd').startMs).toBe(local(2027, 1, 3));
    expect(q('Party on Jan 3rd').allDay).toBe(true);
    expect(q('Mark 5 tasks').startMs).toBeNull();
  });
  it('a time alone is today if still ahead, else tomorrow', () => {
    expect(q('Standup 11:30').startMs).toBe(local(2026, 12, 1, 11, 30));
    expect(q('Run 7am').startMs).toBe(local(2026, 12, 2, 7));
    expect(q('Movie at 8').startMs).toBe(local(2026, 12, 1, 20));
    expect(q('Lunch noon').startMs).toBe(local(2026, 12, 1, 12));
  });
  it('a weekday that is today, with a passed time, means next week', () => {
    expect(q('Yoga tuesday 9am').startMs).toBe(local(2026, 12, 8, 9));
    expect(q('Yoga tuesday 6pm').startMs).toBe(local(2026, 12, 1, 18));
    expect(q('Yoga next tuesday 6pm').startMs).toBe(local(2026, 12, 8, 18));
  });
  it('reads repeats', () => {
    const w = q('Call home every Sunday 5pm');
    expect(w.repeat).toBe('weekly');
    expect(w.startMs).toBe(local(2026, 12, 6, 17));
    expect(w.title).toBe('Call home');
    expect(q('Vitamins every day 8am').repeat).toBe('daily');
    expect(q('Review budget monthly').repeat).toBe('monthly');
    expect(q('Anniversary dinner yearly').repeat).toBe('yearly');
  });
  it('reads tonight, weekend and next week', () => {
    expect(q('Pizza tonight').startMs).toBe(local(2026, 12, 1, 20));
    expect(q('Beach this weekend').startMs).toBe(local(2026, 12, 5));
    expect(q('Plan trip next week').startMs).toBe(local(2026, 12, 7));
  });
  it('leaves plain text alone', () => {
    const r = q('Buy milk');
    expect(r.startMs).toBeNull();
    expect(r.understood).toBe(false);
    expect(r.title).toBe('Buy milk');
    expect(r.contactName).toBeNull();
  });
  it('matches the longest contact name and ignores unknown names', () => {
    expect(parseQuick('Lunch with Sam Lee friday', NOW, { contacts: ['Sam', 'Sam Lee'] }).contactName).toBe('Sam Lee');
    expect(q('Lunch with Bob friday').contactName).toBeNull();
  });
});

describe('repeats (wall clock)', () => {
  const tz = 'America/New_York';
  it('keeps the local hour across a DST change', () => {
    // Sun 1 Mar 2026 17:00 New York → weekly; 8 Mar is after the DST switch.
    const start = fromWall({ y: 2026, mo: 3, d: 1, h: 17, mi: 0 }, tz);
    const next = nthOccurrence(start, 'weekly', 1, tz);
    expect(wallOf(next, tz)).toEqual({ y: 2026, mo: 3, d: 8, h: 17, mi: 0 });
    expect(next - start).toBe(7 * 86_400_000 - 3_600_000);
  });
  it('monthly on the 31st falls on the last day', () => {
    const start = fromWall({ y: 2026, mo: 1, d: 31, h: 9, mi: 0 }, 'UTC');
    expect(wallOf(nthOccurrence(start, 'monthly', 1, 'UTC'), 'UTC').d).toBe(28);
    expect(wallOf(nthOccurrence(start, 'monthly', 2, 'UTC'), 'UTC').d).toBe(31);
  });
  it('finds the next occurrence and the ones in a range', () => {
    const start = Date.UTC(2026, 0, 5, 9); // Mon
    const from = Date.UTC(2026, 11, 1);
    const n = nextOccurrence(start, 'weekly', from, 'UTC')!;
    expect(new Date(n).toISOString()).toBe('2026-12-07T09:00:00.000Z');
    expect(occurrencesIn(start, 'weekly', from, Date.UTC(2026, 11, 31), 'UTC')).toHaveLength(4);
    expect(occurrencesIn(start, null, from, Date.UTC(2026, 11, 31), 'UTC')).toEqual([]);
    expect(nextOccurrence(start, null, from, 'UTC')).toBeNull();
    expect(occurrencesIn(start, 'daily', Date.UTC(2026, 0, 1), Date.UTC(2026, 0, 8), 'UTC')).toHaveLength(3);
  });
  it('works out the next reminder', () => {
    const start = Date.UTC(2026, 11, 4, 20);
    expect(nextRemindAt(start, null, 60, Date.UTC(2026, 11, 1), 'UTC')).toBe(start - 3_600_000);
    expect(nextRemindAt(start, null, 60, start, 'UTC')).toBeNull();
    expect(nextRemindAt(start, 'daily', 60, start, 'UTC')).toBe(start + 86_400_000 - 3_600_000);
    expect(nextRemindAt(start, 'daily', null, start, 'UTC')).toBeNull();
  });
});

const plan = (p: Partial<Plan>): Plan => ({
  id: 'p', roomId: null, title: 'T', emoji: '', kind: 'plan', startMs: NOW, endMs: null, allDay: false, tz: 'UTC', repeat: null,
  place: '', note: '', mediaItemId: null, rsvp: {}, remind: null, remindAtMs: null, untilMs: NOW, createdBy: 'me', src: null,
  options: null, votes: {}, big: false, photoPath: null, checklist: [], ratings: {}, ...p,
});
const task = (t: Partial<Task>): Task => ({
  id: 't', roomId: null, title: 'T', dueMs: null, dueTime: false, assignee: 'me', createdBy: 'me', done: false, doneAt: null, doneBy: null,
  steps: [], planId: null, src: null, snoozedFrom: null, nudgedAtMs: null, closedAtMs: OPEN, everyDays: null, weekdays: null, streak: 0, doneLog: [], ...t,
});

describe('plans', () => {
  it('expands in a range, all-day first, skipping proposals', () => {
    const a = plan({ id: 'a', startMs: local(2026, 12, 1, 18) });
    const b = plan({ id: 'b', startMs: local(2026, 12, 1), allDay: true });
    const c = plan({ id: 'c', startMs: local(2026, 12, 1, 9), options: [1] });
    const out = expand([a, b, c], local(2026, 12, 1), local(2026, 12, 2));
    expect(out.map((o) => o.plan.id)).toEqual(['b', 'a']);
    expect(out[1].endMs - out[1].startMs).toBe(3_600_000);
  });
  it('lays out overlapping events side by side', () => {
    const o = expand([
      plan({ id: 'a', startMs: local(2026, 12, 1, 9) }),
      plan({ id: 'b', startMs: local(2026, 12, 1, 9, 30) }),
      plan({ id: 'c', startMs: local(2026, 12, 1, 12) }),
    ], local(2026, 12, 1), local(2026, 12, 2));
    const cols = columns(o);
    expect([...cols.values()].map((v) => `${v.col}/${v.cols}`)).toEqual(['0/2', '1/2', '0/1']);
  });
  it('gives each chat a stable colour, personal green', () => {
    expect(colourOf('room1')).toBe(colourOf('room1'));
    expect(colourOf(null)).toBe('sage');
  });
  it('shows both times when time zones differ', () => {
    const at = Date.UTC(2026, 11, 4, 15);
    expect(tzPair(at, 'Indian/Maldives', 'Europe/London', 'Sam')).toMatch(/^8:00\sPM for you · 3:00\sPM for Sam$/);
    expect(tzPair(at, 'UTC', 'UTC', 'Sam')).toBe('');
    expect(tzPair(at, 'UTC', null, 'Sam')).toBe('');
    expect(tzPair(Date.UTC(2026, 11, 4, 22), 'UTC', 'Asia/Tokyo', 'Sam')).toContain('(next day)');
  });
  it('agrees on the first option both picked', () => {
    expect(agreedOption([1, 2, 3], { a: [2, 3], b: [3, 2] }, ['a', 'b'])).toBe(2);
    expect(agreedOption([1, 2], { a: [1] }, ['a', 'b'])).toBeNull();
    expect(agreedOption(null, {}, ['a', 'b'])).toBeNull();
  });
  it('suggests free evening and weekend slots', () => {
    const busy: [number, number][] = [[local(2026, 12, 1, 18), local(2026, 12, 1, 22)]];
    const s = freeSlots(busy, NOW, 3);
    expect(s).toEqual([local(2026, 12, 2, 19), local(2026, 12, 3, 19), local(2026, 12, 4, 19)]);
    const wk = freeSlots([], local(2026, 12, 5, 9), 3);
    expect(wk).toEqual([local(2026, 12, 5, 11), local(2026, 12, 5, 15), local(2026, 12, 5, 19)]);
  });
  it('writes a calendar file', () => {
    const ics = toIcs(plan({ id: 'x1', title: 'Movie, night', emoji: '🎬', startMs: Date.UTC(2026, 11, 4, 20), repeat: 'weekly', remind: 60, place: 'Home' }), Date.UTC(2026, 11, 1));
    expect(ics).toContain('BEGIN:VEVENT');
    expect(ics).toContain('DTSTART:20261204T200000Z');
    expect(ics).toContain('DTEND:20261204T210000Z');
    expect(ics).toContain('SUMMARY:🎬 Movie\\, night');
    expect(ics).toContain('RRULE:FREQ=WEEKLY');
    expect(ics).toContain('TRIGGER:-PT60M');
    expect(ics).toContain('LOCATION:Home');
    expect(ics.endsWith('\r\n')).toBe(true);
    const day = toIcs(plan({ startMs: local(2026, 12, 4), allDay: true }));
    expect(day).toContain('DTSTART;VALUE=DATE:20261204');
    expect(day).toContain('DTEND;VALUE=DATE:20261205');
  });
});

describe('tasks', () => {
  it('groups tasks, carrying overdue ones to Today', () => {
    const ts = [
      task({ id: 'over', dueMs: local(2026, 11, 30) }),
      task({ id: 'today', dueMs: local(2026, 12, 1, 15) }),
      task({ id: 'week', dueMs: local(2026, 12, 4) }),
      task({ id: 'later', dueMs: local(2026, 12, 20) }),
      task({ id: 'some' }),
      task({ id: 'done', done: true, doneAt: NOW }),
    ];
    expect(groupTasks(ts, NOW).map((g) => `${g.group}:${g.tasks.map((t) => t.id).join(',')}`))
      .toEqual(['today:over,today', 'week:week', 'later:later', 'someday:some', 'done:done']);
    expect(carriedLabel(ts[0], NOW)).toBe('from yesterday');
    expect(carriedLabel(task({ dueMs: local(2026, 11, 25) }), NOW)).toMatch(/^overdue · /);
    expect(carriedLabel(ts[1], NOW)).toBe('');
    expect(groupOf(task({ dueMs: local(2026, 12, 7) }), NOW)).toBe('later');
  });
  it('filters: for me, I assigned, done', () => {
    const ts = [
      task({ id: 'personal' }),
      task({ id: 'fromSam', roomId: 'r', createdBy: 'sam', assignee: 'me' }),
      task({ id: 'toSam', roomId: 'r', createdBy: 'me', assignee: 'sam' }),
      task({ id: 'both', roomId: 'r', createdBy: 'sam', assignee: 'both' }),
      task({ id: 'finished', done: true }),
    ];
    expect(filterTasks(ts, 'mine', 'me').map((t) => t.id)).toEqual(['personal', 'fromSam', 'both']);
    expect(filterTasks(ts, 'assigned', 'me').map((t) => t.id)).toEqual(['toSam']);
    expect(filterTasks(ts, 'done', 'me').map((t) => t.id)).toEqual(['finished']);
    expect(filterTasks(ts, 'all', 'me')).toHaveLength(4);
  });
  it('snoozes', () => {
    const t = task({ dueMs: local(2026, 12, 1, 15), dueTime: true });
    expect(snoozeTo('tomorrow', t, NOW)).toBe(local(2026, 12, 2, 15));
    expect(snoozeTo('weekend', task({}), NOW)).toBe(local(2026, 12, 5));
    expect(snoozeTo('weekend', task({}), local(2026, 12, 5, 9))).toBe(local(2026, 12, 6));
    expect(snoozeTo('weekend', task({}), local(2026, 12, 6, 9))).toBe(local(2026, 12, 12));
    expect(snoozeTo('nextweek', task({}), NOW)).toBe(local(2026, 12, 7));
    expect(snoozeTo('someday', t, NOW)).toBeNull();
  });
  it('labels steps and sums up today', () => {
    expect(stepsLabel([{ text: 'a', done: true }, { text: 'b', done: false }])).toBe('1/2');
    expect(stepsLabel([])).toBe('');
    const occ = expand([plan({ startMs: local(2026, 12, 1, 18) }), plan({ id: 'tmrw', startMs: local(2026, 12, 2, 18) })], local(2026, 12, 1), local(2026, 12, 8));
    const s = todaySummary(occ, [
      task({ dueMs: local(2026, 12, 1) }),
      task({ roomId: 'r', createdBy: 'sam', assignee: 'me', dueMs: local(2026, 11, 29) }),
      task({ dueMs: local(2026, 12, 3) }),
    ], 'me', NOW);
    expect(s.plans).toHaveLength(1);
    expect(s.due).toBe(2);
    expect(s.fromThem).toBe(1);
  });
});

import { countdown as _cd, nextUp as _nu } from '../../src/lib/planner';
describe('Today card: next up', () => {
  const mk = (id: string, s: number, e: number, extra: any = {}) => ({ plan: { id, allDay: false, options: null, rsvp: {}, ...extra }, startMs: s, endMs: e }) as any;
  const now = 1_000_000_000_000;
  it('counts down', () => {
    expect(_cd(25 * 60_000)).toBe('25m');
    expect(_cd(135 * 60_000)).toBe('2h 15m');
    expect(_cd(120 * 60_000)).toBe('2h');
    expect(_cd((31 * 60) * 60_000)).toBe('1d 7h');
    expect(_cd(10_000)).toBe('1m');
  });
  it('prefers what is on now, else the soonest start', () => {
    const later = mk('a', now + 3_600_000, now + 7_200_000);
    const soon = mk('b', now + 600_000, now + 1_200_000);
    expect(_nu([later, soon], now)?.occ.plan.id).toBe('b');
    const live = mk('c', now - 600_000, now + 600_000);
    expect(_nu([later, soon, live], now)).toMatchObject({ live: true });
  });
  it('skips all-day, past, votes and ones I can’t make', () => {
    const items = [
      mk('allday', now + 1000, now + 2000, { allDay: true }),
      mk('past', now - 7200_000, now - 3600_000),
      mk('vote', now + 1000, now + 2000, { options: [1] }),
      mk('out', now + 1000, now + 2000, { rsvp: { me: 'out' } }),
    ];
    expect(_nu(items, now, 'me')).toBeNull();
  });
});
