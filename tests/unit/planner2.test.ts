import { describe, expect, it, beforeEach } from 'vitest';
import {
  askHowItWas, birthdayHeadsUp, birthdayIn, birthdayPlan, isRepeating, liveStreak, mapLink, nextBirthday, nextMonday, nextTaskDue,
  planCountdowns, prefersAppleMaps, stars, streakAfter, taskRepeatLabel, validBirthday, weekReview,
} from '../../src/lib/planextra';
import { expand, OPEN, type Plan, type Task } from '../../src/lib/planner';

// Tuesday 1 December 2026, 10:00 local time.
const NOW = new Date(2026, 11, 1, 10, 0).getTime();
const local = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();

const plan = (p: Partial<Plan>): Plan => ({
  id: 'p', roomId: null, title: 'T', emoji: '', kind: 'plan', startMs: NOW, endMs: null, allDay: false, tz: Intl.DateTimeFormat().resolvedOptions().timeZone, repeat: null,
  place: '', note: '', mediaItemId: null, rsvp: {}, remind: null, remindAtMs: null, untilMs: NOW, createdBy: 'me', src: null,
  options: null, votes: {}, big: false, photoPath: null, checklist: [], ratings: {}, ...p,
});
const task = (t: Partial<Task>): Task => ({
  id: 't', roomId: null, title: 'T', dueMs: null, dueTime: false, assignee: 'me', createdBy: 'me', done: false, doneAt: null, doneBy: null,
  steps: [], planId: null, src: null, snoozedFrom: null, nudgedAtMs: null, closedAtMs: OPEN, everyDays: null, weekdays: null, streak: 0,
  doneLog: [], ...t,
});

describe('repeating tasks', () => {
  it('names the repeat', () => {
    expect(taskRepeatLabel({ everyDays: 3, weekdays: null })).toBe('Every 3 days');
    expect(taskRepeatLabel({ everyDays: 1, weekdays: null })).toBe('Every day');
    expect(taskRepeatLabel({ everyDays: null, weekdays: [1, 2, 3, 4, 5] })).toBe('Weekdays');
    expect(taskRepeatLabel({ everyDays: null, weekdays: [4, 1] })).toBe('Mon, Thu');
    expect(taskRepeatLabel({ everyDays: null, weekdays: [0, 6] })).toBe('Sat, Sun');
    expect(isRepeating(task({}))).toBe(false);
    expect(isRepeating(task({ weekdays: [] }))).toBe(false);
  });
  it('every N days counts from the day it was done, keeping the time', () => {
    const due = local(2026, 12, 1, 18);
    expect(nextTaskDue({ dueMs: due, everyDays: 3, weekdays: null }, local(2026, 12, 1, 20))).toBe(local(2026, 12, 4, 18));
    // Done late (on the 3rd): the next one is three days after that.
    expect(nextTaskDue({ dueMs: due, everyDays: 3, weekdays: null }, local(2026, 12, 3, 9))).toBe(local(2026, 12, 6, 18));
    expect(nextTaskDue({ dueMs: null, everyDays: 2, weekdays: null }, NOW)).toBe(local(2026, 12, 3));
  });
  it('weekdays pick the next listed day after the due day and today', () => {
    // Due Tue 1st, Mon & Thu: done on time → Thu 3rd; done early (Mon 30th) → still Thu 3rd.
    expect(nextTaskDue({ dueMs: local(2026, 12, 1), everyDays: null, weekdays: [1, 4] }, NOW)).toBe(local(2026, 12, 3));
    expect(nextTaskDue({ dueMs: local(2026, 12, 1), everyDays: null, weekdays: [1, 4] }, local(2026, 11, 30, 9))).toBe(local(2026, 12, 3));
    // Done late on Fri 4th → Mon 7th.
    expect(nextTaskDue({ dueMs: local(2026, 12, 1), everyDays: null, weekdays: [1, 4] }, local(2026, 12, 4, 9))).toBe(local(2026, 12, 7));
  });
  it('keeps a streak when done by the end of the due day', () => {
    expect(streakAfter(3, local(2026, 12, 1, 9), local(2026, 12, 1, 23, 59))).toBe(4);
    expect(streakAfter(3, local(2026, 12, 1, 9), local(2026, 12, 2, 0, 1))).toBe(1);
    expect(streakAfter(0, null, NOW)).toBe(1);
    expect(liveStreak(task({ streak: 4, dueMs: local(2026, 12, 1) }), NOW)).toBe(4);
    expect(liveStreak(task({ streak: 4, dueMs: local(2026, 11, 30) }), NOW)).toBe(0);
  });
});

describe('birthdays', () => {
  it('checks dates', () => {
    expect(validBirthday({ m: 2, d: 29 })).toBe(true);
    expect(validBirthday({ m: 2, d: 30 })).toBe(false);
    expect(validBirthday({ m: 13, d: 1 })).toBe(false);
    expect(validBirthday(null)).toBe(false);
  });
  it('moves Feb 29 to Feb 28 outside leap years', () => {
    expect(birthdayIn({ m: 2, d: 29 }, 2027)).toBe(local(2027, 2, 28));
    expect(birthdayIn({ m: 2, d: 29 }, 2028)).toBe(local(2028, 2, 29));
    expect(nextBirthday({ m: 2, d: 29 }, NOW)).toBe(local(2027, 2, 28));
    expect(nextBirthday({ m: 12, d: 1 }, NOW)).toBe(local(2026, 12, 1));
    expect(nextBirthday({ m: 11, d: 30 }, NOW)).toBe(local(2027, 11, 30));
  });
  it('shows a contact’s birthday as a yearly all-day plan (Feb 29 every year)', () => {
    const b = birthdayPlan('u1', 'r1', 'Maya', { m: 2, d: 29 });
    expect(b.virtual).toBe(true);
    expect(b.title).toBe('Maya’s birthday');
    const occ = expand([b], local(2027, 1, 1), local(2029, 1, 1)).map((o) => new Date(o.startMs).toDateString());
    expect(occ).toEqual([new Date(2027, 1, 28).toDateString(), new Date(2028, 1, 29).toDateString()]);
  });
  it('gives a heads-up a week before', () => {
    expect(birthdayHeadsUp('Maya', { m: 12, d: 8 }, NOW)).toBe('🎂 Maya’s birthday is next Tue. Plan something?');
    expect(birthdayHeadsUp('Maya', { m: 12, d: 9 }, NOW)).toBeNull();
  });
});

describe('week review', () => {
  it('counts each time a repeating task was done, and what was missed', () => {
    const tasks = [
      task({ id: 'a', done: true, doneAt: local(2026, 11, 29, 9), doneLog: [local(2026, 11, 29, 9)] }),
      task({ id: 'b', everyDays: 1, doneLog: [local(2026, 11, 27), local(2026, 11, 28), local(2026, 11, 10)], dueMs: local(2026, 12, 1) }),
      task({ id: 'c', dueMs: local(2026, 11, 28) }),
      task({ id: 'd', dueMs: local(2026, 12, 4) }),
      task({ id: 'e', dueMs: local(2026, 12, 20) }),
    ];
    const plans = [plan({ id: 'p1', startMs: local(2026, 12, 3, 19) }), plan({ id: 'p2', startMs: local(2026, 12, 30, 19) })];
    const r = weekReview(tasks, plans, NOW);
    expect(r.done.map((d) => d.task.id)).toEqual(['a', 'b', 'b']);
    expect(r.missed.map((t) => t.id)).toEqual(['c']);
    expect(r.comingTasks.map((t) => t.id)).toEqual(['b', 'd']);
    expect(r.comingPlans.map((o) => o.plan.id)).toEqual(['p1']);
  });
  it('moves missed tasks to Monday 9 AM', () => {
    expect(nextMonday(NOW)).toBe(local(2026, 12, 7, 9));
  });
});

describe('plan details', () => {
  it('links a place to Maps', () => {
    expect(mapLink('Odeon, Leicester Sq', true)).toBe('https://maps.apple.com/?q=Odeon%2C%20Leicester%20Sq');
    expect(mapLink('Odeon', false)).toBe('https://www.google.com/maps/search/?api=1&query=Odeon');
    expect(mapLink('https://maps.app.goo.gl/x', true)).toBe('https://maps.app.goo.gl/x');
    expect(mapLink('  ', true)).toBeNull();
    expect(prefersAppleMaps('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)')).toBe(true);
    expect(prefersAppleMaps('Mozilla/5.0 (Linux; Android 15)')).toBe(false);
  });
  it('counts down big plans and anniversaries within 60 days', () => {
    const items = planCountdowns([
      plan({ id: 'a', big: true, title: 'Trip', emoji: '✈️', startMs: local(2026, 12, 20) }),
      plan({ id: 'b', big: false, startMs: local(2026, 12, 5) }),
      plan({ id: 'c', kind: 'anniversary', title: 'Us', emoji: '💞', repeat: 'yearly', allDay: true, startMs: local(2020, 12, 10) }),
      plan({ id: 'd', big: true, startMs: local(2027, 6, 1) }),
      plan({ id: 'e', big: true, startMs: local(2026, 12, 4), options: [1, 2] }),
    ], NOW);
    expect(items.map((i) => i.dropId)).toEqual(['plan:c', 'plan:a']);
    expect(items[0]).toEqual({ dropId: 'plan:c', title: '💞 Us', atMs: local(2026, 12, 10) });
  });
  it('asks how a shared plan went, for two weeks after', () => {
    expect(askHowItWas(plan({ roomId: 'r', startMs: local(2026, 11, 28, 19) }), NOW)).toBe(true);
    expect(askHowItWas(plan({ roomId: 'r', startMs: local(2026, 12, 3, 19) }), NOW)).toBe(false);
    expect(askHowItWas(plan({ roomId: 'r', startMs: local(2026, 11, 1, 19) }), NOW)).toBe(false);
    expect(askHowItWas(plan({ roomId: null, startMs: local(2026, 11, 28, 19) }), NOW)).toBe(false);
    expect(askHowItWas(plan({ roomId: 'r', repeat: 'weekly', startMs: local(2026, 11, 28, 19) }), NOW)).toBe(false);
    expect(stars(4)).toBe('★★★★☆');
  });
});

describe('overlays and the back button', () => {
  // A tiny stand-in for the browser's history.
  let entries: any[];
  let idx: number;
  let onPop: ((s: any) => void) | null;
  beforeEach(() => {
    entries = [{ hiChat: 'r1' }];
    idx = 0;
    onPop = null;
    (globalThis as any).location = { href: 'https://x/' };
    (globalThis as any).history = {
      get state() { return entries[idx]; },
      pushState(s: any) { entries = entries.slice(0, idx + 1); entries.push(s); idx++; },
      back() { if (idx > 0) { idx--; queueMicrotask(() => onPop?.(entries[idx])); } },
    };
  });

  it('steps past an entry whose overlay closed some other way', async () => {
    const m = await import('../../src/lib/overlay');
    const closed: string[] = [];
    onPop = () => { m.handleOverlayPop(); };
    const media = () => closed.push('media');
    m.openOverlay(media);
    // The media panel swaps for the watch-together view without going back.
    m.forgetOverlay(media);
    m.openOverlay(() => closed.push('together'));
    expect(entries).toHaveLength(3);
    m.closeOverlay();
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(closed).toEqual(['together']);
    // Back on the chat's own entry, so one more "back" leaves the chat.
    expect(idx).toBe(0);
    expect(m.overlayDepth()).toBe(0);
  });
});
