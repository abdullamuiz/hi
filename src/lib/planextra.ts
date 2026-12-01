// Planner, part two: repeating tasks and streaks, birthdays, the week review, map links and
// big-plan countdowns. Pure helpers only.
import { addDays, DAY, expand, occEnd, startOfDay, startOfWeek, type Occ, type Plan, type Task } from './planner';
import { localTz, nextOccurrence } from './recur';

// ---------------------------------------------------------------- repeating tasks

export interface TaskRepeat { everyDays: number | null; weekdays: number[] | null }

export const isRepeating = (t: Pick<Task, 'everyDays' | 'weekdays'>) => !!(t.everyDays || (t.weekdays && t.weekdays.length));

const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** "Every 3 days", "Every day", "Mon, Thu". */
export function taskRepeatLabel(r: TaskRepeat): string {
  if (r.weekdays && r.weekdays.length) {
    const ds = [...r.weekdays].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
    if (ds.length === 7) return 'Every day';
    if (ds.join() === '1,2,3,4,5') return 'Weekdays';
    return ds.map((d) => WD[d]).join(', ');
  }
  if (r.everyDays === 1) return 'Every day';
  if (r.everyDays === 7) return 'Every week';
  if (r.everyDays) return `Every ${r.everyDays} days`;
  return '';
}

/** Keeps the due time of day (if any) on a new day. */
function onDay(day: number, dueMs: number | null): number {
  if (dueMs == null) return day;
  const t = new Date(dueMs);
  const d = new Date(day);
  d.setHours(t.getHours(), t.getMinutes(), 0, 0);
  return d.getTime();
}

/**
 * When a repeating task is due next, once it's done at `doneAt`. Every N days counts from the
 * day it was done (water the plants 3 days after you last did); weekdays pick the next listed
 * day after both the due day and today.
 */
export function nextTaskDue(t: Pick<Task, 'dueMs' | 'everyDays' | 'weekdays'>, doneAt: number): number | null {
  const doneDay = startOfDay(doneAt);
  if (t.weekdays && t.weekdays.length) {
    const from = Math.max(doneDay, t.dueMs != null ? startOfDay(t.dueMs) : doneDay);
    for (let i = 1; i <= 7; i++) {
      const d = addDays(from, i);
      if (t.weekdays.includes(new Date(d).getDay())) return onDay(d, t.dueMs);
    }
    return null;
  }
  if (t.everyDays && t.everyDays > 0) return onDay(addDays(doneDay, t.everyDays), t.dueMs);
  return null;
}

/** Done on time (by the end of its due day) keeps the streak going; late starts again at 1. */
export function streakAfter(streak: number, dueMs: number | null, doneAt: number): number {
  const onTime = dueMs == null || doneAt < addDays(startOfDay(dueMs), 1);
  return onTime ? Math.max(0, streak) + 1 : 1;
}

/** The streak as it stands now: a missed due day breaks it. */
export function liveStreak(t: Pick<Task, 'streak' | 'dueMs' | 'done'>, now: number): number {
  if (t.dueMs != null && !t.done && now >= addDays(startOfDay(t.dueMs), 1)) return 0;
  return t.streak || 0;
}

// ---------------------------------------------------------------- birthdays

export interface Birthday { m: number; d: number; y?: number | null }

export function validBirthday(b: unknown): b is Birthday {
  const x = b as Birthday;
  if (!x || typeof x.m !== 'number' || typeof x.d !== 'number') return false;
  if (x.m < 1 || x.m > 12 || x.d < 1) return false;
  return x.d <= [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][x.m - 1];
}

const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

/** This year's (or the given year's) birthday at local midnight. Feb 29 falls on Feb 28 in other years. */
export function birthdayIn(b: Birthday, year: number): number {
  const d = b.m === 2 && b.d === 29 && !isLeap(year) ? 28 : b.d;
  return new Date(year, b.m - 1, d).getTime();
}

/** The next birthday on or after today. */
export function nextBirthday(b: Birthday, now: number): number {
  const today = startOfDay(now);
  const y = new Date(now).getFullYear();
  const t = birthdayIn(b, y);
  return t >= today ? t : birthdayIn(b, y + 1);
}

/** A contact's birthday as a read-only yearly all-day plan in my planner. */
export function birthdayPlan(uid: string, roomId: string, name: string, b: Birthday): Plan {
  // A leap-year start, so Feb 29 comes back every four years (and the 28th in between).
  const start = new Date(2000, b.m - 1, b.d).getTime();
  return {
    id: `bday-${uid}`, roomId, title: `${name}’s birthday`, emoji: '🎂', kind: 'plan', startMs: start, endMs: null, allDay: true,
    tz: localTz(), repeat: 'yearly', place: '', note: '', mediaItemId: null, rsvp: {}, remind: null, remindAtMs: null,
    untilMs: Number.MAX_SAFE_INTEGER, createdBy: uid, src: null, options: null, votes: {}, big: false, photoPath: null,
    checklist: [], ratings: {}, virtual: true,
  };
}

/** "Maya’s birthday is next Wed — plan something?" when it's exactly `days` away. */
export function birthdayHeadsUp(name: string, b: Birthday, now: number, days = 7): string | null {
  const target = addDays(startOfDay(now), days);
  if (nextBirthday(b, now) !== target) return null;
  return `🎂 ${name}’s birthday is next ${new Date(target).toLocaleDateString('en-US', { weekday: 'short' })}. Plan something?`;
}

// ---------------------------------------------------------------- week review

export interface WeekReview {
  done: { task: Task; at: number }[];
  missed: Task[];
  comingPlans: Occ[];
  comingTasks: Task[];
}

/**
 * The last 7 days and the next 7: what got done (repeating tasks count each time), what was
 * missed (still open, due before today), and what's coming up.
 */
export function weekReview(tasks: Task[], plans: Plan[], now: number): WeekReview {
  const today = startOfDay(now);
  const weekAgo = addDays(today, -7);
  const next = addDays(today, 8);
  const done: { task: Task; at: number }[] = [];
  for (const t of tasks) {
    const log = t.doneLog && t.doneLog.length ? t.doneLog : t.done && t.doneAt ? [t.doneAt] : [];
    for (const at of log) if (at >= weekAgo && at <= now) done.push({ task: t, at });
  }
  done.sort((a, b) => b.at - a.at);
  const missed = tasks.filter((t) => !t.done && t.dueMs != null && t.dueMs < today && t.dueMs >= addDays(weekAgo, -7))
    .sort((a, b) => (a.dueMs || 0) - (b.dueMs || 0));
  const comingTasks = tasks.filter((t) => !t.done && t.dueMs != null && t.dueMs >= today && t.dueMs < next)
    .sort((a, b) => (a.dueMs || 0) - (b.dueMs || 0));
  return { done, missed, comingPlans: expand(plans, today, next), comingTasks };
}

/** Monday 9 AM next week (where "Move to next week" puts missed tasks). */
export function nextMonday(now: number): number {
  const d = new Date(addDays(startOfWeek(now), 7));
  d.setHours(9, 0, 0, 0);
  return d.getTime();
}

// ---------------------------------------------------------------- places

/** A link that opens the place in Maps (Apple Maps on iPhone/iPad/Mac Safari, else Google). */
export function mapLink(place: string, apple: boolean): string | null {
  const p = place.trim();
  if (!p) return null;
  if (/^https?:\/\//i.test(p)) return p;
  const q = encodeURIComponent(p);
  return apple ? `https://maps.apple.com/?q=${q}` : `https://www.google.com/maps/search/?api=1&query=${q}`;
}

export const prefersAppleMaps = (ua = typeof navigator !== 'undefined' ? navigator.userAgent : '') =>
  /iPhone|iPad|iPod|Macintosh/.test(ua) && !/Android/.test(ua);

// ---------------------------------------------------------------- big plans

export interface PlanCountdown { dropId: string; title: string; atMs: number }

/** Big plans (and anniversaries) coming up in the next 60 days, as countdown banner items. */
export function planCountdowns(plans: Plan[], now: number, horizonDays = 60): PlanCountdown[] {
  const out: PlanCountdown[] = [];
  for (const p of plans) {
    if (!(p.big || p.kind === 'anniversary') || p.options) continue;
    // Still show it for a day once it starts (the banner says "It's here!").
    const at = nextOccurrence(p.startMs, p.repeat, now - DAY + 1, p.tz);
    if (at == null || at > now + horizonDays * DAY) continue;
    out.push({ dropId: `plan:${p.id}`, title: `${p.emoji || (p.kind === 'movie' ? '🎬' : '⭐')} ${p.title}`.slice(0, 80), atMs: at });
  }
  return out.sort((a, b) => a.atMs - b.atMs);
}

// ---------------------------------------------------------------- memories

/** A shared plan that's over (in the last two weeks): time to ask "How was it?". */
export function askHowItWas(p: Plan, now: number): boolean {
  if (!p.roomId || p.virtual || p.repeat || p.options) return false;
  const end = occEnd(p, p.startMs);
  return end <= now && now - end < 14 * DAY;
}

export const stars = (n: number) => '★'.repeat(Math.max(0, Math.min(5, n))) + '☆'.repeat(5 - Math.max(0, Math.min(5, n)));
