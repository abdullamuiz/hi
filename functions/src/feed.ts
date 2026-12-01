// The calendar subscription feed (webcal): a person's plans as one iCalendar file. Pure.
import { wallOf } from './recur.js';

export interface FeedPlan {
  id: string;
  /** Where it lives: a chat id, or null for a personal plan. */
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
}

const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
const utc = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
const pad = (n: number) => String(n).padStart(2, '0');
/** A calendar date (all-day events) as the plan's own time zone sees it. */
const dateIn = (ms: number, tz: string) => { const w = wallOf(ms, tz); return `${w.y}${pad(w.mo)}${pad(w.d)}`; };
const nextDate = (ms: number, tz: string) => { const w = wallOf(ms, tz); const d = new Date(Date.UTC(w.y, w.mo - 1, w.d + 1)); return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`; };

/** Folds long lines (RFC 5545 asks for 75 octets; 60 characters keeps emoji safe). */
function fold(line: string): string {
  const cps = Array.from(line);
  if (cps.length <= 60) return line;
  const out: string[] = [];
  for (let i = 0; i < cps.length; i += 60) out.push(cps.slice(i, i + 60).join(''));
  return out.join('\r\n ');
}

/** Which plans go in the feed: agreed (not still being voted on), and not ones I said I can't make. */
export function feedPlans(plans: FeedPlan[], uid: string): FeedPlan[] {
  return plans.filter((p) => typeof p.startMs === 'number' && !p.options && (!p.roomId || p.rsvp?.[uid] !== 'out'));
}

export function feedIcs(plans: FeedPlan[], nowMs: number, names: Record<string, string> = {}): string {
  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Hi//Planner feed//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'X-WR-CALNAME:Hi planner', 'X-PUBLISHED-TTL:PT1H', 'REFRESH-INTERVAL;VALUE=DURATION:PT1H',
  ];
  for (const p of plans) {
    const start = p.startMs!;
    const tz = p.tz || 'UTC';
    const with_ = p.roomId && names[p.roomId] ? ` (with ${names[p.roomId]})` : '';
    const emoji = p.emoji || (p.kind === 'movie' ? '🎬' : p.kind === 'anniversary' ? '💞' : '');
    lines.push('BEGIN:VEVENT', `UID:${p.roomId ? `${p.roomId}-` : ''}${p.id}@hi-dropchat`, `DTSTAMP:${utc(nowMs)}`);
    if (p.allDay) lines.push(`DTSTART;VALUE=DATE:${dateIn(start, tz)}`, `DTEND;VALUE=DATE:${nextDate(start, tz)}`);
    else {
      const end = p.endMs && p.endMs > start ? p.endMs : start + 3_600_000;
      lines.push(`DTSTART:${utc(start)}`, `DTEND:${utc(end)}`);
    }
    lines.push(`SUMMARY:${esc(`${emoji ? `${emoji} ` : ''}${p.title || 'Plan'}${with_}`)}`);
    if (p.place) lines.push(`LOCATION:${esc(p.place)}`);
    if (p.note) lines.push(`DESCRIPTION:${esc(p.note)}`);
    if (p.repeat && ['daily', 'weekly', 'monthly', 'yearly'].includes(p.repeat)) lines.push(`RRULE:FREQ=${p.repeat.toUpperCase()}`);
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.map(fold).join('\r\n') + '\r\n';
}

/** /feed/{uid}/{key}.ics (or ?u=&k=) → the uid and key, or null. */
export function parseFeedPath(path: string, query: Record<string, unknown> = {}): { uid: string; key: string } | null {
  const m = path.match(/(?:^|\/)feed\/([A-Za-z0-9_-]{1,128})\/([a-f0-9]{32})(?:\.ics)?\/?$/);
  if (m) return { uid: m[1], key: m[2] };
  const u = typeof query.u === 'string' ? query.u : '';
  const k = typeof query.k === 'string' ? query.k : '';
  return /^[A-Za-z0-9_-]{1,128}$/.test(u) && /^[a-f0-9]{32}$/.test(k) ? { uid: u, key: k } : null;
}

/** Compares secrets without leaking how much matched through timing. */
export function sameKey(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
