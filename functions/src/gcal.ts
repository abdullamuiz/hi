// Google Calendar sync: pure helpers (no network, no Firestore), so they're easy to test.
//  - Hi plan → Google event (in the person's own "Hi" calendar)
//  - Google event → changes to the Hi plan (when they edit it in Google)
//  - Google events / free-busy → what the planner and Find a time show
import { createHash } from 'node:crypto';
import { fromWall, wallOf, type Repeat } from './recur.js';

export const APP_URL = 'https://hi-dropchat.web.app';
export const REDIRECT_PATH = '/gcal/callback';
export const HOOK_PATH = '/gcal/hook';
/** The narrowest scopes that cover what Hi does (no access to edit your other calendars). */
export const SCOPES = [
  'https://www.googleapis.com/auth/calendar.app.created', // the "Hi" calendar and its events
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly', // which calendars to show
  'https://www.googleapis.com/auth/calendar.events.readonly', // your events (to show in Hi)
  'https://www.googleapis.com/auth/calendar.freebusy', // busy times for Find a time
];
/** Same value as the client's FOREVER/OPEN: "no end" for the range query. */
export const FOREVER = 8_000_000_000_000_000;
const FOOTER = '\n\n— From Hi: ';

/** The fields of a plan that go to Google. */
export interface SyncPlan {
  id: string;
  roomId: string | null;
  title?: string;
  emoji?: string;
  kind?: string;
  startMs?: number;
  endMs?: number | null;
  allDay?: boolean;
  tz?: string;
  repeat?: string | null;
  place?: string;
  note?: string;
  options?: unknown;
  rsvp?: Record<string, string>;
  remind?: number | null;
  updatedAtMs?: number;
}

export interface GDate { date?: string; dateTime?: string; timeZone?: string }
export interface GEvent {
  id?: string;
  status?: string;
  summary?: string;
  description?: string;
  location?: string;
  start?: GDate;
  end?: GDate;
  recurrence?: string[];
  recurringEventId?: string;
  updated?: string;
  htmlLink?: string;
  colorId?: string;
  transparency?: string;
  extendedProperties?: { private?: Record<string, string> };
}

const pad = (n: number) => String(n).padStart(2, '0');
const dateStr = (ms: number, tz: string) => { const w = wallOf(ms, tz); return `${w.y}-${pad(w.mo)}-${pad(w.d)}`; };
function addDaysStr(s: string, n: number): string {
  const [y, m, d] = s.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}
/** Midnight of a YYYY-MM-DD day in `tz`. */
export function dayStart(s: string, tz: string): number {
  const [y, mo, d] = s.split('-').map(Number);
  return fromWall({ y, mo, d, h: 0, mi: 0 }, tz);
}

/** A stable Google event id for a plan (Google ids allow 0-9 a-v, so hex is fine). */
export function eventIdFor(roomId: string | null, planId: string): string {
  return 'hi' + createHash('sha256').update(`${roomId || 'me'}/${planId}`).digest('hex').slice(0, 40);
}

/** Should this person get the plan in their Hi calendar? Voting plans and "can't" are left out. */
export function wantsPlan(p: SyncPlan | null | undefined, uid: string): boolean {
  if (!p || typeof p.startMs !== 'number' || (Array.isArray(p.options) && p.options.length)) return false;
  return !p.roomId || p.rsvp?.[uid] !== 'out';
}

const emojiOf = (p: SyncPlan) => p.emoji || (p.kind === 'movie' ? '🎬' : p.kind === 'anniversary' ? '💞' : '');
export function summaryOf(p: SyncPlan, withName?: string): string {
  const e = emojiOf(p);
  return `${e ? `${e} ` : ''}${p.title || 'Plan'}${withName ? ` (with ${withName})` : ''}`;
}
export function descriptionOf(p: SyncPlan): string {
  return `${p.note || ''}${FOOTER}${APP_URL}/?planner=1`.replace(/^\n+/, '');
}
const RRULE = (r: string) => `RRULE:FREQ=${r.toUpperCase()}`;

/** The Google event body for a plan. */
export function toGoogleEvent(p: SyncPlan, withName?: string): GEvent {
  const tz = p.tz || 'UTC';
  const start = p.startMs || 0;
  let s: GDate;
  let e: GDate;
  if (p.allDay) {
    const d0 = dateStr(start, tz);
    const last = p.endMs != null && p.endMs > start ? dateStr(p.endMs, tz) : d0;
    s = { date: d0 };
    e = { date: addDaysStr(last < d0 ? d0 : last, 1) };
  } else {
    const end = p.endMs != null && p.endMs > start ? p.endMs : start + 3_600_000;
    s = { dateTime: new Date(start).toISOString(), timeZone: tz };
    e = { dateTime: new Date(end).toISOString(), timeZone: tz };
  }
  const summary = summaryOf(p, withName);
  const description = descriptionOf(p);
  return {
    summary, description, location: p.place || '', start: s, end: e,
    recurrence: p.repeat && ['daily', 'weekly', 'monthly', 'yearly'].includes(p.repeat) ? [RRULE(p.repeat)] : [],
    // Hi sends its own reminders; don't double up.
    reminders: { useDefault: false, overrides: [] },
    extendedProperties: { private: { hiPlan: p.id, hiRoom: p.roomId || '', hiSum: summary, hiDesc: description } },
  } as GEvent;
}

/** Only the parts that matter when deciding whether anything changed. */
function shape(e: GEvent) {
  const t = (d?: GDate) => (d?.date ? `d:${d.date}` : d?.dateTime ? `t:${Date.parse(d.dateTime)}` : '');
  return JSON.stringify([e.summary || '', e.description || '', e.location || '', t(e.start), t(e.end), (e.recurrence || []).join('|')]);
}
export const sameEvent = (a: GEvent, b: GEvent) => shape(a) === shape(b);

/** A simple "every day/week/month/year" rule, null for none, 'keep' for rules Hi can't show. */
function repeatOf(rec: string[] | undefined): Repeat | null | 'keep' {
  const rules = (rec || []).filter((r) => r.startsWith('RRULE:'));
  if (!rules.length) return (rec || []).length ? 'keep' : null;
  const m = rules.length === 1 && rules[0].match(/^RRULE:FREQ=(DAILY|WEEKLY|MONTHLY|YEARLY)$/);
  return m ? (m[1].toLowerCase() as Repeat) : 'keep';
}

export interface PlanPatch {
  title: string; startMs: number; endMs: number | null; allDay: boolean; place: string; note: string; repeat: Repeat | null;
}

/**
 * What to do with the Hi plan after its event changed in Google.
 *  - 'same': nothing (it's our own write coming back, or Hi changed it more recently)
 *  - 'gone': deleted in Google
 *  - a patch for the plan
 */
export function fromGoogleEvent(ev: GEvent, plan: SyncPlan, withName?: string): 'same' | 'gone' | PlanPatch {
  if (ev.status === 'cancelled') return 'gone';
  const ours = toGoogleEvent(plan, withName);
  if (sameEvent(ev, ours)) return 'same';
  // Last write wins: Hi changed it after Google did, so Hi's version goes back out.
  const gUpdated = ev.updated ? Date.parse(ev.updated) : 0;
  if (plan.updatedAtMs && gUpdated && plan.updatedAtMs > gUpdated) return 'same';
  const tz = plan.tz || 'UTC';
  const priv = ev.extendedProperties?.private || {};
  // Title: unchanged if the summary is what we wrote; else drop our emoji / "(with …)" decoration.
  let title = plan.title || 'Plan';
  const sum = (ev.summary || '').trim();
  if (sum !== (priv.hiSum ?? ours.summary)) {
    let t = sum;
    const e = emojiOf(plan);
    if (e && t.startsWith(`${e} `)) t = t.slice(e.length + 1);
    if (withName && t.endsWith(` (with ${withName})`)) t = t.slice(0, -(` (with ${withName})`.length));
    title = t.trim().slice(0, 120) || title;
  }
  let note = plan.note || '';
  const desc = ev.description || '';
  if (desc !== (priv.hiDesc ?? ours.description)) {
    const i = desc.indexOf(FOOTER.trim());
    note = (i >= 0 ? desc.slice(0, i) : desc).replace(/\s+$/, '').slice(0, 1000);
  }
  let startMs = plan.startMs || 0;
  let endMs: number | null = plan.endMs ?? null;
  let allDay = !!plan.allDay;
  if (ev.start?.date) {
    allDay = true;
    startMs = dayStart(ev.start.date, tz);
    const lastDay = ev.end?.date ? addDaysStr(ev.end.date, -1) : ev.start.date;
    endMs = lastDay > ev.start.date ? dayStart(lastDay, tz) : null;
  } else if (ev.start?.dateTime) {
    allDay = false;
    startMs = Date.parse(ev.start.dateTime);
    const end = ev.end?.dateTime ? Date.parse(ev.end.dateTime) : startMs + 3_600_000;
    // A one-hour plan with no end set stays "no end".
    endMs = end - startMs === 3_600_000 && plan.endMs == null ? null : end > startMs ? end : null;
  }
  const r = repeatOf(ev.recurrence);
  const repeat = r === 'keep' ? ((plan.repeat as Repeat) || null) : r;
  return { title, startMs, endMs, allDay, place: (ev.location || '').slice(0, 200), note, repeat };
}

/** A plan made in Google, in the Hi calendar, becomes a personal Hi plan. */
export function newPlanFromGoogle(ev: GEvent, tz: string): PlanPatch | null {
  if (ev.status === 'cancelled' || (!ev.start?.date && !ev.start?.dateTime)) return null;
  const p = fromGoogleEvent({ ...ev, updated: undefined }, { id: '', roomId: null, title: 'Plan', tz, startMs: 0, allDay: false }, undefined);
  return typeof p === 'string' ? null : { ...p, title: (ev.summary || 'Plan').trim().slice(0, 120) || 'Plan', note: (ev.description || '').slice(0, 1000) };
}

/** untilMs (for the range query) for a plan after a change. */
export const untilOf = (p: Pick<PlanPatch, 'startMs' | 'endMs' | 'repeat'>) => (p.repeat ? FOREVER : Math.max(p.endMs ?? 0, p.startMs));

// ------------------------------------------------------------------ showing Google events in Hi

export interface ShownEvent {
  id: string; calId: string; title: string; startMs: number; endMs: number; allDay: boolean;
  /** All-day events: the days as YYYY-MM-DD (the phone turns them into its own midnights). */
  startDay: string | null; endDay: string | null;
  link: string | null; color: string | null;
}

/** Google events → what the planner shows. Hi's own events and cancelled/free ones are left out. */
export function shownEvents(items: GEvent[], calId: string, color: string | null): ShownEvent[] {
  const out: ShownEvent[] = [];
  for (const ev of items) {
    if (ev.status === 'cancelled' || ev.extendedProperties?.private?.hiPlan) continue;
    if (ev.start?.date) {
      const s = ev.start.date;
      const e = ev.end?.date || addDaysStr(s, 1);
      out.push({ id: ev.id || '', calId, title: (ev.summary || '(busy)').slice(0, 120), startMs: Date.parse(`${s}T00:00:00Z`), endMs: Date.parse(`${e}T00:00:00Z`), allDay: true, startDay: s, endDay: e, link: ev.htmlLink || null, color });
    } else if (ev.start?.dateTime) {
      const s = Date.parse(ev.start.dateTime);
      const e = ev.end?.dateTime ? Date.parse(ev.end.dateTime) : s + 3_600_000;
      out.push({ id: ev.id || '', calId, title: (ev.summary || '(busy)').slice(0, 120), startMs: s, endMs: e, allDay: false, startDay: null, endDay: null, link: ev.htmlLink || null, color });
    }
  }
  return out;
}

/** freeBusy response → sorted, merged [start, end] ranges. */
export function busyRanges(fb: { calendars?: Record<string, { busy?: { start: string; end: string }[] }> } | null | undefined): [number, number][] {
  const all: [number, number][] = [];
  for (const c of Object.values(fb?.calendars || {})) for (const b of c.busy || []) {
    const s = Date.parse(b.start);
    const e = Date.parse(b.end);
    if (Number.isFinite(s) && Number.isFinite(e) && e > s) all.push([s, e]);
  }
  return mergeRanges(all);
}

export function mergeRanges(r: [number, number][]): [number, number][] {
  const s = [...r].sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const x of s) {
    const last = out[out.length - 1];
    if (last && x[0] <= last[1]) last[1] = Math.max(last[1], x[1]);
    else out.push([x[0], x[1]]);
  }
  return out;
}

// ------------------------------------------------------------------ connecting

/** Where the sign-in page sends people back to: only our own sites (and local dev). */
export function okReturn(origin: unknown, emulator: boolean): string | null {
  if (typeof origin !== 'string') return null;
  if (/^https:\/\/hi-dropchat\.(web\.app|firebaseapp\.com)$/.test(origin)) return origin;
  if (emulator && /^http:\/\/(127\.0\.0\.1|localhost):\d{2,5}$/.test(origin)) return origin;
  return null;
}

export function authUrl(clientId: string, redirectUri: string, state: string): string {
  const q = new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: SCOPES.join(' '),
    access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${q}`;
}

/** Calendars to read: the ones picked (or the primary one), never Hi's own. */
export function calendarsToRead(picked: unknown, hiCalendarId: string | null | undefined): string[] {
  const list = Array.isArray(picked) ? picked.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length < 300).slice(0, 10) : [];
  const ids = list.length ? list : ['primary'];
  return ids.filter((id) => id !== hiCalendarId);
}
