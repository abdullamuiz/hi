// Planner pushes: reminders, the morning summary, nudges and "done". Pure helpers.
import { fromWall, nextRemindAt, occurrencesIn, wallOf, type Repeat } from './recur.js';

export interface PlanLike {
  title?: string; emoji?: string; kind?: string; startMs?: number; endMs?: number | null; allDay?: boolean; tz?: string;
  repeat?: Repeat | null; remind?: number | null; remindAtMs?: number | null; options?: unknown; rsvp?: Record<string, string>;
}
export interface TaskLike {
  title?: string; dueMs?: number | null; assignee?: string; createdBy?: string; done?: boolean; doneBy?: string | null; nudgedAt?: { toMillis(): number } | null;
}

const timeIn = (ms: number, tz: string) => {
  try { return new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: tz }); } catch { return new Date(ms).toISOString().slice(11, 16); }
};
const lead = (m: number) => (m >= 1440 ? 'tomorrow' : m >= 60 ? `in ${m / 60 === 1 ? '1 hour' : `${m / 60} hours`}` : `in ${m} minutes`);

/** "⏰ In 1 hour" / "🎬 Movie night · 8:00 PM" for the person's own time zone. */
export function reminderPush(p: PlanLike, occurrenceMs: number, recipientTz: string): { title: string; body: string } {
  const emoji = p.emoji || (p.kind === 'movie' ? '🎬' : '📅');
  const when = p.allDay ? 'all day' : timeIn(occurrenceMs, recipientTz || p.tz || 'UTC');
  const l = lead(p.remind ?? 60);
  return { title: `⏰ ${l[0].toUpperCase()}${l.slice(1)}`, body: `${emoji} ${p.title || 'Plan'} · ${when}` };
}

/** After a reminder: when the next one is due (repeating plans), else null. */
export function rollReminder(p: PlanLike, nowMs: number): number | null {
  if (!p.repeat || p.startMs == null) return null;
  return nextRemindAt(p.startMs, p.repeat, p.remind ?? null, nowMs + 60_000, p.tz || 'UTC');
}

/** Who to remind about a plan: everyone in it who hasn't said they can't come. */
export function reminderRecipients(members: string[], rsvp: Record<string, string> | undefined): string[] {
  return members.filter((u) => (rsvp || {})[u] !== 'out');
}

export interface SummarySettings { on?: boolean; at?: string; tz?: string; lastDay?: string }

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
export const localDayKey = (ms: number, tz: string) => { const w = wallOf(ms, tz); return `${w.y}-${String(w.mo).padStart(2, '0')}-${String(w.d).padStart(2, '0')}`; };

/** Is it time for today's summary? (At or up to 3 hours after the chosen time, once a day.) */
export function summaryDue(s: SummarySettings | null | undefined, nowMs: number): string | null {
  if (!s || s.on === false || !s.at || !HHMM.test(s.at)) return null;
  const tz = s.tz || 'UTC';
  const w = wallOf(nowMs, tz);
  const [h, m] = s.at.split(':').map(Number);
  const mins = w.h * 60 + w.mi - (h * 60 + m);
  if (mins < 0 || mins >= 180) return null;
  const key = localDayKey(nowMs, tz);
  return s.lastDay === key ? null : key;
}

/** Start and end of the person's local day. */
export function dayBounds(nowMs: number, tz: string): [number, number] {
  const w = wallOf(nowMs, tz);
  const start = fromWall({ y: w.y, mo: w.mo, d: w.d, h: 0, mi: 0 }, tz);
  const next = new Date(Date.UTC(w.y, w.mo - 1, w.d + 1));
  return [start, fromWall({ y: next.getUTCFullYear(), mo: next.getUTCMonth() + 1, d: next.getUTCDate(), h: 0, mi: 0 }, tz)];
}

export function plansToday(plans: PlanLike[], nowMs: number, tz: string): number {
  const [a, b] = dayBounds(nowMs, tz);
  return plans.filter((p) => !p.options && p.startMs != null).reduce((n, p) => n + occurrencesIn(p.startMs!, p.repeat ?? null, a, b, p.tz || tz).length, 0);
}

/** Open tasks for `uid` due by the end of today (overdue ones count too). */
export function tasksDue(tasks: TaskLike[], uid: string, nowMs: number, tz: string): TaskLike[] {
  const [, b] = dayBounds(nowMs, tz);
  return tasks.filter((t) => !t.done && t.dueMs != null && t.dueMs < b && (t.assignee === uid || t.assignee === 'both'));
}

/** "Today: 2 plans, 3 tasks · Sam's waiting on 'Book tickets'". null on an empty day. */
export function summaryPush(plans: number, tasks: number, waiting: { name: string; title: string } | null, extra: string[] = []): { title: string; body: string } | null {
  if (!plans && !tasks && !waiting && !extra.length) return null;
  const parts = [plans ? `${plans} ${plans === 1 ? 'plan' : 'plans'}` : '', tasks ? `${tasks} ${tasks === 1 ? 'task' : 'tasks'}` : ''].filter(Boolean);
  const head = parts.length ? `Today: ${parts.join(', ')}` : '';
  const t = waiting ? (waiting.title.length > 40 ? waiting.title.slice(0, 39) + '…' : waiting.title) : '';
  const first = waiting ? `${head || 'Today'} · ${waiting.name}’s waiting on ‘${t}’` : head;
  return { title: '☀️ Good morning', body: [first, ...extra].filter(Boolean).join('\n') };
}

// ---------------------------------------------------------------- birthdays

export interface Bday { m: number; d: number }
const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

/** "🎂 Maya’s birthday is next Wed. Plan something?" when it's exactly 7 days away (their local calendar). */
export function birthdayHeadsUp(name: string, b: Bday | null | undefined, nowMs: number, tz: string, days = 7): string | null {
  if (!b || typeof b.m !== 'number' || typeof b.d !== 'number') return null;
  const w = wallOf(nowMs, tz);
  const target = new Date(Date.UTC(w.y, w.mo - 1, w.d + days));
  const y = target.getUTCFullYear();
  const day = b.m === 2 && b.d === 29 && !isLeap(y) ? 28 : b.d;
  if (target.getUTCMonth() + 1 !== b.m || target.getUTCDate() !== day) return null;
  const wd = target.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
  return `🎂 ${name}’s birthday is next ${wd}. Plan something?`;
}

// ---------------------------------------------------------------- week review

export interface ReviewSettings { review?: boolean; tz?: string; lastReview?: string }

/** Sunday from 7 PM (for 3 hours), once a week, unless turned off. Returns the week's key. */
export function reviewDue(s: ReviewSettings | null | undefined, nowMs: number): string | null {
  if (!s || s.review === false) return null;
  const tz = s.tz || 'UTC';
  const w = wallOf(nowMs, tz);
  const weekday = new Date(Date.UTC(w.y, w.mo - 1, w.d)).getUTCDay();
  if (weekday !== 0 || w.h < 19 || w.h >= 22) return null;
  const key = localDayKey(nowMs, tz);
  return s.lastReview === key ? null : key;
}

export function weekCounts(tasks: (TaskLike & { doneLog?: number[]; doneAt?: number | null })[], uid: string, nowMs: number, tz: string): { done: number; missed: number } {
  const [today] = dayBounds(nowMs, tz);
  const weekAgo = today - 7 * 86_400_000;
  let done = 0;
  let missed = 0;
  for (const t of tasks) {
    const mine = t.assignee === uid || t.assignee === 'both';
    if (!mine) continue;
    const log = Array.isArray(t.doneLog) && t.doneLog.length ? t.doneLog : t.done && typeof t.doneAt === 'number' ? [t.doneAt] : [];
    done += log.filter((x) => typeof x === 'number' && x >= weekAgo && x <= nowMs).length;
    if (!t.done && t.dueMs != null && t.dueMs < today && t.dueMs >= weekAgo - 7 * 86_400_000) missed++;
  }
  return { done, missed };
}

export function reviewPush(done: number, missed: number, coming: number): { title: string; body: string } | null {
  if (!done && !missed && !coming) return null;
  const bits = [`${done} done`, missed ? `${missed} missed` : '', coming ? `${coming} coming up` : ''].filter(Boolean);
  return { title: '🗓 Your week', body: `${bits.join(' · ')}. Tap to look back and plan ahead.` };
}

/** What a task update means for pushes. */
export function taskEvent(before: TaskLike | undefined, after: TaskLike | undefined): 'nudge' | 'done' | null {
  if (!before || !after) return null;
  const nb = before.nudgedAt?.toMillis?.() ?? 0;
  const na = after.nudgedAt?.toMillis?.() ?? 0;
  if (na > nb && !after.done) return 'nudge';
  if (!before.done && after.done && after.doneBy && after.doneBy !== after.createdBy) return 'done';
  return null;
}

/** Who gets the nudge: the assignee (for "both", the one who didn't send it). */
export function nudgeTarget(t: TaskLike, members: string[]): string | null {
  if (!t.assignee || !t.createdBy) return null;
  if (t.assignee === 'both') return members.find((u) => u !== t.createdBy) || null;
  return t.assignee !== t.createdBy ? t.assignee : null;
}
