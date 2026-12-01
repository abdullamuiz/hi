// Planner: plans (events) and tasks, personal or shared in a chat. Pure helpers only.
import { nextOccurrence, occurrencesIn, type Repeat } from './recur';

export type { Repeat } from './recur';
export type Rsvp = 'in' | 'maybe' | 'out';

/** Open tasks sort with this "closed at" (so one range query finds open + recently done). */
export const OPEN = 8_000_000_000_000_000;
/** A repeating plan never ends (for the "until" range query). */
export const FOREVER = 8_000_000_000_000_000;
export const REMIND_CHOICES = [null, 10, 60, 1440] as const;

export interface MsgLink { tabId: string; msgId: string }

/** users/{uid}/plans/{id} (personal) or rooms/{roomId}/plans/{id} (shared). */
export interface Plan {
  id: string;
  /** Set on the client: where it lives. null = personal. */
  roomId: string | null;
  title: string;
  emoji: string;
  kind: PlanKind;
  startMs: number;
  endMs: number | null;
  allDay: boolean;
  tz: string;
  repeat: Repeat | null;
  place: string;
  note: string;
  mediaItemId: string | null;
  rsvp: Record<string, Rsvp>;
  remind: number | null;
  remindAtMs: number | null;
  untilMs: number;
  createdBy: string;
  src: MsgLink | null;
  /** Find a time: up to 3 suggested starts; null once one is agreed. */
  options: number[] | null;
  votes: Record<string, number[]>;
  /** ⭐ A big plan: shows a countdown at the top of the chat. */
  big: boolean;
  /** A photo or ticket (shared plans): rooms/{id}/photos/{uid}/{file}.jpg */
  photoPath: string | null;
  /** "Bring charger" — a small checklist for the plan. */
  checklist: Step[];
  /** After it's happened: how was it? uid → 1..5. */
  ratings: Record<string, number>;
  /** Made on this phone, not stored (a contact's birthday). Read-only. */
  virtual?: boolean;
  /** From Google Calendar (read-only, only on my own phone). */
  google?: { link: string | null; color: string | null };
}

export type PlanKind = 'plan' | 'movie' | 'anniversary';

export interface Step { text: string; done: boolean }

/** users/{uid}/tasks/{id} or rooms/{roomId}/tasks/{id}. */
export interface Task {
  id: string;
  roomId: string | null;
  title: string;
  dueMs: number | null;
  /** The due time matters (otherwise just the day). */
  dueTime: boolean;
  /** A uid, or 'both'. */
  assignee: string;
  createdBy: string;
  done: boolean;
  doneAt: number | null;
  doneBy: string | null;
  steps: Step[];
  planId: string | null;
  src: MsgLink | null;
  snoozedFrom: number | null;
  nudgedAtMs: number | null;
  closedAtMs: number;
  /** Repeating task: every N days, or on these weekdays (0 = Sunday). */
  everyDays: number | null;
  weekdays: number[] | null;
  /** Times in a row it was done on time. */
  streak: number;
  /** When it was done (repeating tasks: the last 30 times). */
  doneLog: number[];
}

/** One visible occurrence of a plan. */
export interface Occ { plan: Plan; startMs: number; endMs: number }

// ---------------------------------------------------------------- days

export const DAY = 86_400_000;
export function startOfDay(ms: number): number { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); }
export function addDays(ms: number, n: number): number { const d = new Date(ms); d.setDate(d.getDate() + n); return d.getTime(); }
/** Monday of the week that holds `ms`. */
export function startOfWeek(ms: number): number { const d = new Date(startOfDay(ms)); const wd = (d.getDay() + 6) % 7; return addDays(d.getTime(), -wd); }
export function startOfMonth(ms: number): number { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), 1).getTime(); }
export function addMonths(ms: number, n: number): number { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth() + n, 1).getTime(); }
export const sameDay = (a: number, b: number) => startOfDay(a) === startOfDay(b);
export const dayKey = (ms: number) => { const d = new Date(ms); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };

/** Default length when a plan has no end: 1 hour (all day: the whole day). */
export function occEnd(p: Pick<Plan, 'allDay' | 'endMs' | 'startMs'>, start: number): number {
  if (p.allDay) return addDays(startOfDay(start), 1);
  const len = p.endMs && p.endMs > p.startMs ? p.endMs - p.startMs : 3_600_000;
  return start + len;
}

/** Every occurrence of these plans that starts in [from, to), sorted. Proposed plans (voting) are left out. */
export function expand(plans: Plan[], from: number, to: number): Occ[] {
  const out: Occ[] = [];
  for (const p of plans) {
    if (p.options) continue;
    for (const s of occurrencesIn(p.startMs, p.repeat, from, to, p.tz)) out.push({ plan: p, startMs: s, endMs: occEnd(p, s) });
  }
  return out.sort((a, b) => (Number(b.plan.allDay) - Number(a.plan.allDay)) || a.startMs - b.startMs);
}

/** The next occurrence of a plan from now on (for "📅 Fri" chips). */
export const nextOf = (p: Plan, now: number) => (p.options ? null : nextOccurrence(p.startMs, p.repeat, startOfDay(now), p.tz));

/** Lays out overlapping timed events side by side: column index and how many columns. */
export function columns(occ: Occ[]): Map<Occ, { col: number; cols: number }> {
  const out = new Map<Occ, { col: number; cols: number }>();
  const sorted = [...occ].sort((a, b) => a.startMs - b.startMs);
  let group: Occ[] = [];
  let groupEnd = -Infinity;
  const flush = () => {
    const ends: number[] = [];
    const cols = new Map<Occ, number>();
    for (const o of group) {
      let c = ends.findIndex((e) => e <= o.startMs);
      if (c < 0) { c = ends.length; ends.push(o.endMs); } else ends[c] = o.endMs;
      cols.set(o, c);
    }
    for (const o of group) out.set(o, { col: cols.get(o)!, cols: ends.length });
    group = [];
  };
  for (const o of sorted) {
    if (o.startMs >= groupEnd && group.length) flush();
    group.push(o);
    groupEnd = Math.max(groupEnd, o.endMs);
  }
  if (group.length) flush();
  return out;
}

// ---------------------------------------------------------------- tasks

export type TaskFilter = 'all' | 'mine' | 'assigned' | 'done';
export type TaskGroup = 'today' | 'week' | 'later' | 'someday' | 'done';
export const GROUP_LABEL: Record<TaskGroup, string> = { today: 'Today', week: 'This week', later: 'Later', someday: 'Someday', done: 'Done' };

/** Is this task (also) mine to do? */
export const isForMe = (t: Pick<Task, 'assignee' | 'roomId' | 'createdBy'>, me: string) => t.assignee === me || t.assignee === 'both' || (!t.roomId && t.createdBy === me);

export function filterTasks(tasks: Task[], f: TaskFilter, me: string): Task[] {
  switch (f) {
    case 'done': return tasks.filter((t) => t.done);
    case 'mine': return tasks.filter((t) => !t.done && isForMe(t, me));
    case 'assigned': return tasks.filter((t) => !t.done && t.createdBy === me && t.roomId && t.assignee !== me);
    default: return tasks.filter((t) => !t.done);
  }
}

/** Which list a task sits in. Overdue, unfinished tasks are carried over to Today. */
export function groupOf(t: Pick<Task, 'done' | 'dueMs'>, now: number): TaskGroup {
  if (t.done) return 'done';
  if (t.dueMs == null) return 'someday';
  const today = startOfDay(now);
  if (t.dueMs < addDays(today, 1)) return 'today';
  if (t.dueMs < addDays(startOfWeek(now), 7)) return 'week';
  return 'later';
}

/** "from yesterday" / "overdue · Mon 30" for a carried-over task, else ''. */
export function carriedLabel(t: Pick<Task, 'done' | 'dueMs'>, now: number): string {
  if (t.done || t.dueMs == null) return '';
  const today = startOfDay(now);
  if (t.dueMs >= today) return '';
  if (t.dueMs >= addDays(today, -1)) return 'from yesterday';
  return `overdue · ${new Date(t.dueMs).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })}`;
}

export function groupTasks(tasks: Task[], now: number): { group: TaskGroup; tasks: Task[] }[] {
  const order: TaskGroup[] = ['today', 'week', 'later', 'someday', 'done'];
  const by = new Map<TaskGroup, Task[]>();
  for (const t of tasks) { const g = groupOf(t, now); by.set(g, [...(by.get(g) || []), t]); }
  const due = (t: Task) => t.dueMs ?? Infinity;
  return order.filter((g) => by.get(g)?.length).map((g) => ({
    group: g,
    tasks: by.get(g)!.sort((a, b) => (g === 'done' ? (b.doneAt || 0) - (a.doneAt || 0) : due(a) - due(b) || a.title.localeCompare(b.title))),
  }));
}

export type Snooze = 'tomorrow' | 'weekend' | 'nextweek' | 'someday';
export const SNOOZE_LABEL: Record<Snooze, string> = { tomorrow: 'Tomorrow', weekend: 'This weekend', nextweek: 'Next week', someday: 'Someday' };

/** New due time for a snooze: keeps the time of day when the task has one (else 9 AM-free "day only"). */
export function snoozeTo(s: Snooze, t: Pick<Task, 'dueMs' | 'dueTime'>, now: number): number | null {
  if (s === 'someday') return null;
  const today = startOfDay(now);
  let day: number;
  if (s === 'tomorrow') day = addDays(today, 1);
  else if (s === 'nextweek') day = addDays(startOfWeek(now), 7);
  else {
    const wd = new Date(today).getDay();
    // Saturday; on Saturday → tomorrow (Sunday); on Sunday → next Saturday.
    day = wd === 6 ? addDays(today, 1) : wd === 0 ? addDays(today, 6) : addDays(today, 6 - wd);
  }
  if (t.dueTime && t.dueMs != null) {
    const d = new Date(t.dueMs);
    const x = new Date(day);
    x.setHours(d.getHours(), d.getMinutes(), 0, 0);
    return x.getTime();
  }
  return day;
}

export const stepsLabel = (steps: Step[]) => (steps.length ? `${steps.filter((s) => s.done).length}/${steps.length}` : '');

// ---------------------------------------------------------------- colours

/** Contact colours (shared plans): stable per chat. Personal is green, tasks purple. */
export const CONTACT_COLOURS = ['teal', 'coral', 'sun', 'blue', 'rose', 'olive'] as const;
export type PlanColour = typeof CONTACT_COLOURS[number] | 'sage' | 'plum';
export function colourOf(roomId: string | null): PlanColour {
  if (!roomId) return 'sage';
  let h = 0;
  for (let i = 0; i < roomId.length; i++) h = (h * 31 + roomId.charCodeAt(i)) >>> 0;
  return CONTACT_COLOURS[h % CONTACT_COLOURS.length];
}

// ---------------------------------------------------------------- labels

export const timeOf = (ms: number, tz?: string) => new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', ...(tz ? { timeZone: tz } : {}) });
export function whenLabel(startMs: number, allDay: boolean, now = Date.now()): string {
  const today = startOfDay(now);
  const d = startOfDay(startMs);
  const day = d === today ? 'Today' : d === addDays(today, 1) ? 'Tomorrow' : d === addDays(today, -1) ? 'Yesterday'
    : new Date(startMs).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', ...(new Date(startMs).getFullYear() !== new Date(now).getFullYear() ? { year: 'numeric' } : {}) });
  return allDay ? day : `${day} · ${timeOf(startMs)}`;
}

/** "8:00 PM for you · 3:00 PM for Sam" when the other person lives in another time zone, else ''. */
export function tzPair(startMs: number, myTz: string, theirTz: string | null | undefined, theirName: string): string {
  if (!theirTz || theirTz === myTz) return '';
  const mine = timeOf(startMs, myTz);
  const theirs = timeOf(startMs, theirTz);
  if (mine === theirs) return '';
  const theirDay = new Date(startMs).toLocaleDateString('en-CA', { timeZone: theirTz });
  const myDay = new Date(startMs).toLocaleDateString('en-CA', { timeZone: myTz });
  const dayNote = theirDay === myDay ? '' : theirDay > myDay ? ' (next day)' : ' (day before)';
  return `${mine} for you · ${theirs}${dayNote} for ${theirName}`;
}

export const REPEAT_LABEL: Record<Repeat, string> = { daily: 'Every day', weekly: 'Every week', monthly: 'Every month', yearly: 'Every year' };
export const REMIND_LABEL = (m: number | null) => (m == null ? 'No reminder' : m === 10 ? '10 min before' : m === 60 ? '1 hour before' : '1 day before');

// ---------------------------------------------------------------- find a time

/**
 * Up to `count` free 1½-hour slots in the next week: weekday evenings (7 PM) and weekend
 * daytime (11 AM, 3 PM, 7 PM), skipping anything that overlaps a busy range.
 */
export function freeSlots(busy: [number, number][], now: number, count = 3, days = 7): number[] {
  const out: number[] = [];
  const LEN = 90 * 60_000;
  for (let i = 0; i <= days && out.length < count; i++) {
    const day = addDays(startOfDay(now), i);
    const wd = new Date(day).getDay();
    const hours = wd === 0 || wd === 6 ? [11, 15, 19] : [19];
    for (const h of hours) {
      const d = new Date(day);
      d.setHours(h, 0, 0, 0);
      const s = d.getTime();
      if (s < now + 60 * 60_000) continue;
      if (busy.some(([b0, b1]) => s < b1 && s + LEN > b0)) continue;
      out.push(s);
      if (out.length >= count) break;
    }
  }
  return out;
}

/** The first option both people picked, or null. */
export function agreedOption(options: number[] | null, votes: Record<string, number[]>, members: string[]): number | null {
  if (!options || members.length < 2) return null;
  for (const o of options) if (members.every((u) => (votes[u] || []).includes(o))) return o;
  return null;
}

// ---------------------------------------------------------------- summary (Today card)

export interface TodaySummary { plans: Occ[]; due: number; fromThem: number }
export function todaySummary(occ: Occ[], tasks: Task[], me: string, now: number): TodaySummary {
  const t0 = startOfDay(now);
  const t1 = addDays(t0, 1);
  const open = tasks.filter((t) => !t.done && isForMe(t, me) && t.dueMs != null && t.dueMs < t1);
  return {
    plans: occ.filter((o) => o.startMs >= t0 && o.startMs < t1),
    due: open.length,
    fromThem: open.filter((t) => t.roomId && t.createdBy !== me).length,
  };
}

/** The plan happening now, or the next one to start (timed plans only; votes and ones I said I can't make are skipped). */
export function nextUp(occ: Occ[], now: number, me = ''): { occ: Occ; live: boolean } | null {
  let best: Occ | null = null;
  let live = false;
  for (const o of occ) {
    if (o.plan.allDay || o.plan.options || (me && o.plan.rsvp?.[me] === 'out')) continue;
    const isLive = o.startMs <= now && o.endMs > now;
    if (!isLive && o.startMs <= now) continue;
    if (isLive && (!live || !best || o.endMs < best.endMs)) { best = o; live = true; continue; }
    if (!live && (!best || o.startMs < best.startMs)) best = o;
  }
  return best ? { occ: best, live } : null;
}

/** "25m", "2h 15m", "1d 7h". */
export function countdown(ms: number): string {
  const m = Math.max(1, Math.ceil(ms / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
}

// ---------------------------------------------------------------- .ics

const icsEsc = (s: string) => s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
const icsUtc = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
const icsDate = (ms: number) => { const d = new Date(ms); return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`; };
/** Folds lines at 75 octets-ish (RFC 5545). */
function fold(line: string): string {
  const cps = Array.from(line);
  if (cps.length <= 60) return line;
  const parts: string[] = [];
  for (let i = 0; i < cps.length; i += 60) parts.push(cps.slice(i, i + 60).join(''));
  return parts.join('\r\n ');
}

/** A one-event calendar file for "Add to my calendar". */
export function toIcs(p: Pick<Plan, 'id' | 'title' | 'emoji' | 'startMs' | 'endMs' | 'allDay' | 'repeat' | 'place' | 'note' | 'remind'>, nowMs = Date.now()): string {
  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Hi//Planner//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${p.id}@hi-dropchat`,
    `DTSTAMP:${icsUtc(nowMs)}`,
    ...(p.allDay
      ? [`DTSTART;VALUE=DATE:${icsDate(p.startMs)}`, `DTEND;VALUE=DATE:${icsDate(addDays(startOfDay(p.startMs), 1))}`]
      : [`DTSTART:${icsUtc(p.startMs)}`, `DTEND:${icsUtc(occEnd(p, p.startMs))}`]),
    `SUMMARY:${icsEsc(`${p.emoji ? p.emoji + ' ' : ''}${p.title}`)}`,
    ...(p.place ? [`LOCATION:${icsEsc(p.place)}`] : []),
    ...(p.note ? [`DESCRIPTION:${icsEsc(p.note)}`] : []),
    ...(p.repeat ? [`RRULE:FREQ=${p.repeat.toUpperCase()}`] : []),
    ...(p.remind != null ? ['BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${icsEsc(p.title)}`, `TRIGGER:-PT${p.remind}M`, 'END:VALARM'] : []),
    'END:VEVENT', 'END:VCALENDAR',
  ];
  return lines.map(fold).join('\r\n') + '\r\n';
}
