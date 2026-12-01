// COPY of src/lib/recur.ts — keep the two in step (functions can't import from the app).
// Repeating plans, worked out on the wall clock of a time zone (so "every Sunday 5 PM"
// stays at 5 PM across daylight-saving changes). Pure; the same file is copied to
// functions/src/recur.ts for the reminder job — keep the two in step.

export type Repeat = 'daily' | 'weekly' | 'monthly' | 'yearly';
export const REPEATS: Repeat[] = ['daily', 'weekly', 'monthly', 'yearly'];

export interface Wall { y: number; mo: number; d: number; h: number; mi: number }

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string) {
  let f = fmtCache.get(tz);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
    } catch {
      f = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
    }
    fmtCache.set(tz, f);
  }
  return f;
}

/** Wall-clock parts of `ms` in `tz` (month 1–12). */
export function wallOf(ms: number, tz: string): Wall {
  const p: Record<string, number> = {};
  for (const x of fmt(tz).formatToParts(new Date(ms))) if (x.type !== 'literal') p[x.type] = Number(x.value);
  return { y: p.year, mo: p.month, d: p.day, h: p.hour === 24 ? 0 : p.hour, mi: p.minute };
}

/** The instant a wall-clock time in `tz` happens (the earlier one in a DST overlap). */
export function fromWall(w: Wall, tz: string): number {
  const guess = Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi);
  let ms = guess;
  for (let i = 0; i < 3; i++) {
    const seen = wallOf(ms, tz);
    const diff = guess - Date.UTC(seen.y, seen.mo - 1, seen.d, seen.h, seen.mi);
    if (!diff) break;
    ms += diff;
  }
  return ms;
}

const daysIn = (y: number, mo: number) => new Date(Date.UTC(y, mo, 0)).getUTCDate();

/** The n-th occurrence (n = 0 is the plan itself). Monthly on the 31st falls on the last day. */
export function nthOccurrence(startMs: number, repeat: Repeat, n: number, tz: string): number {
  if (n === 0) return startMs;
  const w = wallOf(startMs, tz);
  if (repeat === 'daily' || repeat === 'weekly') {
    const step = repeat === 'daily' ? n : n * 7;
    const day = new Date(Date.UTC(w.y, w.mo - 1, w.d + step));
    return fromWall({ ...w, y: day.getUTCFullYear(), mo: day.getUTCMonth() + 1, d: day.getUTCDate() }, tz);
  }
  const months = repeat === 'monthly' ? n : n * 12;
  const total = w.y * 12 + (w.mo - 1) + months;
  const y = Math.floor(total / 12);
  const mo = (total % 12) + 1;
  return fromWall({ ...w, y, mo, d: Math.min(w.d, daysIn(y, mo)) }, tz);
}

const APPROX: Record<Repeat, number> = { daily: 86_400_000, weekly: 7 * 86_400_000, monthly: 28 * 86_400_000, yearly: 365 * 86_400_000 };

/** First occurrence at or after `fromMs` (the plan itself if it's still ahead). */
export function nextOccurrence(startMs: number, repeat: Repeat | null | undefined, fromMs: number, tz: string): number | null {
  if (!repeat) return startMs >= fromMs ? startMs : null;
  if (startMs >= fromMs) return startMs;
  // Jump close, then step (a little before, in case of DST or short months).
  let n = Math.max(0, Math.floor((fromMs - startMs) / APPROX[repeat]) - 2);
  for (let i = 0; i < 60; i++, n++) {
    const t = nthOccurrence(startMs, repeat, n, tz);
    if (t >= fromMs) return t;
  }
  return null;
}

/** Every occurrence starting in [fromMs, toMs) — at most `cap`. */
export function occurrencesIn(startMs: number, repeat: Repeat | null | undefined, fromMs: number, toMs: number, tz: string, cap = 400): number[] {
  if (!repeat) return startMs >= fromMs && startMs < toMs ? [startMs] : [];
  const out: number[] = [];
  let k = Math.max(0, Math.floor((fromMs - startMs) / APPROX[repeat]) - 2);
  for (let guard = 0; guard < cap + 80 && out.length < cap; guard++, k++) {
    const t = nthOccurrence(startMs, repeat, k, tz);
    if (t >= toMs) break;
    if (t >= fromMs) out.push(t);
  }
  return out;
}

/** When to remind about the next occurrence still worth reminding about, or null. */
export function nextRemindAt(startMs: number, repeat: Repeat | null | undefined, remindMin: number | null | undefined, nowMs: number, tz: string): number | null {
  if (remindMin == null) return null;
  const lead = remindMin * 60_000;
  const next = nextOccurrence(startMs, repeat, nowMs + lead, tz);
  return next == null ? null : next - lead;
}

/** This device's time zone. */
export function localTz(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
}
