import { describe, expect, it } from 'vitest';
import { dayBounds, nudgeTarget, plansToday, reminderPush, reminderRecipients, rollReminder, summaryDue, summaryPush, taskEvent, tasksDue } from '../src/planner';
import { fromWall } from '../src/recur';

const ts = (ms: number) => ({ toMillis: () => ms });
const TZ = 'Indian/Maldives'; // UTC+5
const at = (d: number, h: number, mi = 0) => fromWall({ y: 2026, mo: 12, d, h, mi }, TZ);

describe('planner pushes', () => {
  it('words a reminder in the reader’s time zone', () => {
    const r = reminderPush({ title: 'Movie night', kind: 'movie', remind: 60, tz: TZ }, at(4, 20), TZ);
    expect(r).toEqual({ title: '⏰ In 1 hour', body: '🎬 Movie night · 8:00 PM' });
    expect(reminderPush({ title: 'Call', remind: 10 }, at(4, 20), 'Europe/London').body).toBe('📅 Call · 3:00 PM');
    expect(reminderPush({ title: 'Trip', remind: 1440, allDay: true }, at(4, 0), TZ).title).toBe('⏰ Tomorrow');
  });
  it('rolls a repeating reminder forward', () => {
    const start = at(6, 17);
    expect(rollReminder({ startMs: start, repeat: 'weekly', remind: 60, tz: TZ }, start - 3_600_000)).toBe(at(13, 16));
    expect(rollReminder({ startMs: start, repeat: null, remind: 60 }, start)).toBeNull();
  });
  it('reminds everyone but those who can’t come', () => {
    expect(reminderRecipients(['a', 'b'], { b: 'out' })).toEqual(['a']);
    expect(reminderRecipients(['a'], undefined)).toEqual(['a']);
  });
  it('sends the morning summary once, in the window', () => {
    const s = { on: true, at: '08:00', tz: TZ };
    expect(summaryDue(s, at(1, 7, 59))).toBeNull();
    expect(summaryDue(s, at(1, 8, 5))).toBe('2026-12-01');
    expect(summaryDue({ ...s, lastDay: '2026-12-01' }, at(1, 9))).toBeNull();
    expect(summaryDue(s, at(1, 11, 30))).toBeNull();
    expect(summaryDue({ ...s, on: false }, at(1, 8, 5))).toBeNull();
    expect(summaryDue(null, at(1, 8, 5))).toBeNull();
  });
  it('counts today’s plans and tasks in the local day', () => {
    const [a, b] = dayBounds(at(1, 10), TZ);
    expect(b - a).toBe(86_400_000);
    expect(plansToday([{ startMs: at(1, 19) }, { startMs: at(2, 1) }, { startMs: at(1, 9), options: [1] }, { startMs: at(-5 + 6, 6), repeat: 'daily', tz: TZ }], at(1, 10), TZ)).toBe(2);
    const due = tasksDue([
      { dueMs: at(1, 0), assignee: 'me' }, { dueMs: at(1, 0), assignee: 'sam' }, { dueMs: at(30 - 30, 0), assignee: 'both' },
      { dueMs: at(2, 9), assignee: 'me' }, { dueMs: at(1, 0), assignee: 'me', done: true },
    ], 'me', at(1, 10), TZ);
    expect(due).toHaveLength(2);
  });
  it('words the summary', () => {
    expect(summaryPush(2, 3, { name: 'Sam', title: 'Book tickets' })).toEqual({ title: '☀️ Good morning', body: 'Today: 2 plans, 3 tasks · Sam’s waiting on ‘Book tickets’' });
    expect(summaryPush(1, 0, null)!.body).toBe('Today: 1 plan');
    expect(summaryPush(0, 0, null)).toBeNull();
  });
  it('spots nudges and finished tasks', () => {
    expect(taskEvent({ nudgedAt: null }, { nudgedAt: ts(5) })).toBe('nudge');
    expect(taskEvent({ done: false, createdBy: 'a' }, { done: true, doneBy: 'b', createdBy: 'a' })).toBe('done');
    expect(taskEvent({ done: false, createdBy: 'a' }, { done: true, doneBy: 'a', createdBy: 'a' })).toBeNull();
    expect(taskEvent(undefined, { done: true })).toBeNull();
    expect(nudgeTarget({ assignee: 'b', createdBy: 'a' }, ['a', 'b'])).toBe('b');
    expect(nudgeTarget({ assignee: 'both', createdBy: 'a' }, ['a', 'b'])).toBe('b');
    expect(nudgeTarget({ assignee: 'a', createdBy: 'a' }, ['a', 'b'])).toBeNull();
  });
});
