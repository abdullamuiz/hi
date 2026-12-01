import { describe, expect, it } from 'vitest';
import { birthdayHeadsUp, reviewDue, reviewPush, summaryPush, weekCounts } from '../src/planner';
import { feedIcs, feedPlans, parseFeedPath, sameKey } from '../src/feed';
import { fromWall } from '../src/recur';

const TZ = 'Indian/Maldives'; // UTC+5
const at = (y: number, mo: number, d: number, h = 9, mi = 0) => fromWall({ y, mo, d, h, mi }, TZ);
const KEY = '0123456789abcdef0123456789abcdef';

describe('calendar feed', () => {
  it('reads the uid and key from the link', () => {
    expect(parseFeedPath(`/feed/u1/${KEY}.ics`)).toEqual({ uid: 'u1', key: KEY });
    expect(parseFeedPath(`/plannerFeed/feed/u1/${KEY}`)).toEqual({ uid: 'u1', key: KEY });
    expect(parseFeedPath('/', { u: 'u1', k: KEY })).toEqual({ uid: 'u1', key: KEY });
    expect(parseFeedPath('/feed/u1/short.ics')).toBeNull();
    expect(parseFeedPath('/feed/../x/' + KEY)).toBeNull();
  });
  it('compares keys exactly', () => {
    expect(sameKey(KEY, KEY)).toBe(true);
    expect(sameKey(KEY, KEY.replace('0', '1'))).toBe(false);
    expect(sameKey(KEY, KEY.slice(1))).toBe(false);
  });
  it('leaves out plans still being voted on and ones I can’t make', () => {
    const plans = feedPlans([
      { id: 'a', roomId: null, title: 'Gym', startMs: 1 },
      { id: 'b', roomId: 'r', title: 'Vote', startMs: 1, options: [1, 2] },
      { id: 'c', roomId: 'r', title: 'Out', startMs: 1, rsvp: { me: 'out' } },
      { id: 'd', roomId: 'r', title: 'In', startMs: 1, rsvp: { me: 'in' } },
    ], 'me');
    expect(plans.map((p) => p.id)).toEqual(['a', 'd']);
  });
  it('writes a valid iCalendar file', () => {
    const start = at(2026, 12, 4, 20);
    const ics = feedIcs([
      { id: 'm1', roomId: 'r1', title: 'Movie night, finally', kind: 'movie', startMs: start, endMs: null, tz: TZ, place: 'Cinema; Hall 2' },
      { id: 'b1', roomId: null, title: 'Mum', emoji: '🎂', allDay: true, startMs: at(2026, 12, 9, 0), tz: TZ, repeat: 'yearly' },
    ], Date.UTC(2026, 11, 1), { r1: 'Sam' });
    expect(ics.startsWith('BEGIN:VCALENDAR\r\nVERSION:2.0\r\n')).toBe(true);
    expect(ics.endsWith('END:VCALENDAR\r\n')).toBe(true);
    expect(ics.match(/BEGIN:VEVENT/g)).toHaveLength(2);
    expect(ics).toContain('UID:r1-m1@hi-dropchat');
    expect(ics).toContain('DTSTART:20261204T150000Z');
    expect(ics).toContain('DTEND:20261204T160000Z');
    expect(ics).toContain(String.raw`SUMMARY:🎬 Movie night\, finally (with Sam)`);
    expect(ics).toContain(String.raw`LOCATION:Cinema\; Hall 2`);
    // All day, in the plan's own time zone (UTC would put it on the 8th).
    expect(ics).toContain('DTSTART;VALUE=DATE:20261209');
    expect(ics).toContain('DTEND;VALUE=DATE:20261210');
    expect(ics).toContain('RRULE:FREQ=YEARLY');
    for (const line of ics.split('\r\n')) expect(Array.from(line).length).toBeLessThanOrEqual(61);
  });
});

describe('birthdays', () => {
  it('gives a heads-up exactly a week before', () => {
    expect(birthdayHeadsUp('Maya', { m: 12, d: 9 }, at(2026, 12, 2), TZ)).toBe('🎂 Maya’s birthday is next Wed. Plan something?');
    expect(birthdayHeadsUp('Maya', { m: 12, d: 9 }, at(2026, 12, 3), TZ)).toBeNull();
    expect(birthdayHeadsUp('Maya', null, at(2026, 12, 2), TZ)).toBeNull();
  });
  it('uses the person’s own date (a late-evening UTC time is already tomorrow in Maldives)', () => {
    // 2 Dec 21:00 UTC is 3 Dec 02:00 in Maldives.
    expect(birthdayHeadsUp('Maya', { m: 12, d: 10 }, Date.UTC(2026, 11, 2, 21), TZ)).toContain('Maya');
  });
  it('moves Feb 29 to Feb 28 outside leap years', () => {
    expect(birthdayHeadsUp('Leo', { m: 2, d: 29 }, at(2027, 2, 21), TZ)).toContain('Leo');
    expect(birthdayHeadsUp('Leo', { m: 2, d: 29 }, at(2028, 2, 22), TZ)).toContain('Leo');
    expect(birthdayHeadsUp('Leo', { m: 2, d: 29 }, at(2028, 2, 21), TZ)).toBeNull();
  });
  it('adds the heads-up to the morning summary', () => {
    expect(summaryPush(0, 0, null, ['🎂 x'])).toEqual({ title: '☀️ Good morning', body: '🎂 x' });
    expect(summaryPush(1, 0, null, ['🎂 x'])!.body).toBe('Today: 1 plan\n🎂 x');
    expect(summaryPush(0, 0, null, [])).toBeNull();
  });
});

describe('week review', () => {
  it('is due on Sunday evening, once', () => {
    const sun = at(2026, 12, 6, 19, 5);
    expect(reviewDue({ tz: TZ }, sun)).toBe('2026-12-06');
    expect(reviewDue({ tz: TZ, lastReview: '2026-12-06' }, sun)).toBeNull();
    expect(reviewDue({ tz: TZ, review: false }, sun)).toBeNull();
    expect(reviewDue({ tz: TZ }, at(2026, 12, 6, 18))).toBeNull();
    expect(reviewDue({ tz: TZ }, at(2026, 12, 7, 19))).toBeNull();
  });
  it('counts what got done (every time, for repeating tasks) and what was missed', () => {
    const now = at(2026, 12, 6, 19);
    const c = weekCounts([
      { assignee: 'me', done: true, doneAt: at(2026, 12, 4) },
      { assignee: 'both', done: false, doneLog: [at(2026, 12, 2), at(2026, 12, 5)] },
      { assignee: 'me', done: false, dueMs: at(2026, 12, 3) },
      { assignee: 'them', done: false, dueMs: at(2026, 12, 3) },
      { assignee: 'me', done: true, doneAt: at(2026, 11, 1) },
    ], 'me', now, TZ);
    expect(c).toEqual({ done: 3, missed: 1 });
    expect(reviewPush(3, 1, 2)).toEqual({ title: '🗓 Your week', body: '3 done · 1 missed · 2 coming up. Tap to look back and plan ahead.' });
    expect(reviewPush(0, 0, 0)).toBeNull();
  });
});
