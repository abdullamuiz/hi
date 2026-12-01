// Quick add: "Dinner with Sam Friday 7pm", "Pay rent every 1st", "Gym tomorrow 6am",
// "call mum in 2 hours", "dentist 12/14 3:30pm". Pure, no dependencies; times are local.
import type { Repeat } from './recur';

export interface Quick {
  title: string;
  /** null when no date or time was found. */
  startMs: number | null;
  allDay: boolean;
  repeat: Repeat | null;
  /** A contact named after "with" (as written in `contacts`). */
  contactName: string | null;
  /** Words that were understood as the when (for the "Fri 7:00 PM" preview). */
  understood: boolean;
}

export interface QuickOpts {
  /** Names to recognise after "with" / "for" (my contacts). */
  contacts?: string[];
  /** 12/1 means 12 January (true) or December 1 (false). Unambiguous dates ignore it. */
  dayFirst?: boolean;
}

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const WD_RE = '(sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)(?:day|nesday|rsday|urday|sday)?';
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MON_RE = '(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)(?:uary|ruary|ch|il|e|y|ust|tember|ober|ember)?\\.?';
const wdIndex = (w: string) => WEEKDAYS.findIndex((d) => d.startsWith(w.slice(0, 3).toLowerCase()));
const monIndex = (m: string) => MONTHS.indexOf(m.slice(0, 3).toLowerCase());

const startOfDay = (ms: number) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
const addDays = (ms: number, n: number) => { const d = new Date(ms); d.setDate(d.getDate() + n); return d.getTime(); };
const ord = (n: string) => Number(n.replace(/(st|nd|rd|th)$/i, ''));

export function parseQuick(input: string, now = Date.now(), opts: QuickOpts = {}): Quick {
  let s = ` ${input.replace(/\s+/g, ' ').trim()} `;
  let day: number | null = null;     // start of a local day
  let hm: [number, number] | null = null;
  let repeat: Repeat | null = null;
  let relMs: number | null = null;
  let monthDay: number | null = null; // "every 1st"
  let understood = false;
  let todayWeekday = false;
  let bareHour: number | null = null;
  const take = (re: RegExp, fn: (m: RegExpMatchArray) => boolean | void) => {
    const m = s.match(re);
    if (!m) return false;
    if (fn(m) === false) return false;
    s = s.slice(0, m.index!) + ' ' + s.slice(m.index! + m[0].length);
    understood = true;
    return true;
  };

  // ---- repeats
  take(/\s(?:every ?day|daily)\s/i, () => { repeat = 'daily'; });
  take(new RegExp(`\\s(?:every|each) ${WD_RE}\\s`, 'i'), (m) => {
    repeat = 'weekly';
    const want = wdIndex(m[1]);
    const t0 = startOfDay(now);
    day = addDays(t0, (want - new Date(t0).getDay() + 7) % 7);
  });
  take(/\s(?:every week|weekly)\s/i, () => { repeat = 'weekly'; });
  take(/\s(?:every|each|on the) (\d{1,2})(?:st|nd|rd|th)(?: of (?:the|every) month)?\s/i, (m) => {
    const n = Number(m[1]);
    if (n < 1 || n > 31) return false;
    repeat = 'monthly';
    monthDay = n;
  });
  take(/\s(?:every month|monthly)\s/i, () => { repeat = 'monthly'; });
  take(/\s(?:every year|yearly|annually)\s/i, () => { repeat = 'yearly'; });

  // ---- relative ("in 2 hours")
  take(/\sin (\d+|an?|half an) ?(min|mins|minutes?|h|hrs?|hours?|days?|weeks?)\s/i, (m) => {
    const n = /^an?$/i.test(m[1]) ? 1 : /half/i.test(m[1]) ? 0.5 : Number(m[1]);
    const u = m[2].toLowerCase();
    if (u.startsWith('m')) relMs = n * 60_000;
    else if (u.startsWith('h')) relMs = n * 3_600_000;
    else if (u.startsWith('d')) day = addDays(startOfDay(now), n);
    else day = addDays(startOfDay(now), 7 * n);
  });

  // ---- times
  take(/\s(?:at )?(noon|midday)\s/i, () => { hm = [12, 0]; });
  take(/\s(?:at )?midnight\s/i, () => { hm = [0, 0]; });
  take(/\s(?:at |@ ?)?(\d{1,2})(?:[:.](\d{2}))? ?(am|pm|a\.m\.|p\.m\.)\s/i, (m) => {
    let h = Number(m[1]);
    const mi = Number(m[2] || 0);
    if (h < 1 || h > 12 || mi > 59) return false;
    const pm = m[3].toLowerCase().startsWith('p');
    if (h === 12) h = pm ? 12 : 0; else if (pm) h += 12;
    hm = [h, mi];
  });
  if (!hm) take(/\s(?:at |@ ?)?([01]?\d|2[0-3])[:.](\d{2})\s/, (m) => {
    hm = [Number(m[1]), Number(m[2])];
  });
  if (!hm) take(/\s(?:at|@) ?(\d{1,2})\s/i, (m) => {
    const h = Number(m[1]);
    if (h > 23) return false;
    // "at 8" (no am/pm) is worked out below: the next 8 o'clock, or 1–8 PM on a given day.
    if (h >= 1 && h <= 11) bareHour = h;
    hm = [h, 0];
  });
  let tonight = false;
  take(/\s(tonight|this evening)\s/i, () => { day = startOfDay(now); tonight = true; });
  take(/\s(this morning)\s/i, () => { day = startOfDay(now); if (!hm) hm = [9, 0]; });

  // ---- dates
  if (day == null) {
    take(/\s(today)\s/i, () => { day = startOfDay(now); });
    take(/\s(tomorrow|tmrw|tmr)\s/i, () => { day = addDays(startOfDay(now), 1); });
    take(/\s(?:day after tomorrow)\s/i, () => { day = addDays(startOfDay(now), 2); });
    take(/\s(this weekend|weekend)\s/i, () => {
      const t0 = startOfDay(now);
      const wd = new Date(t0).getDay();
      day = wd === 6 || wd === 0 ? t0 : addDays(t0, 6 - wd);
    });
    take(/\s(next week)\s/i, () => {
      const t0 = startOfDay(now);
      day = addDays(t0, 7 - ((new Date(t0).getDay() + 6) % 7));
    });
    take(new RegExp(`\\s(?:(next|this|on) )?${WD_RE}\\s`, 'i'), (m) => {
      const want = wdIndex(m[2]);
      if (want < 0) return false;
      const t0 = startOfDay(now);
      let diff = (want - new Date(t0).getDay() + 7) % 7;
      // "next friday" is the coming Friday (a week on if today is Friday).
      if (m[1]?.toLowerCase() === 'next' && diff === 0) diff = 7;
      day = addDays(t0, diff);
      // Today, but the time has passed → next week (decided below once the time is known).
      if (diff === 0) todayWeekday = true;
    });
    // 14 Dec / Dec 14 / 14th December (optional year)
    take(new RegExp(`\\s(?:on )?(\\d{1,2})(?:st|nd|rd|th)? (?:of )?${MON_RE}(?:,? (\\d{4}))?\\s`, 'i'), (m) => {
      day = dateOf(Number(m[1]), monIndex(m[2]), m[3] ? Number(m[3]) : null, now);
      return day != null;
    });
    take(new RegExp(`\\s(?:on )?${MON_RE} (\\d{1,2})(?:st|nd|rd|th)?(?:,? (\\d{4}))?\\s`, 'i'), (m) => {
      day = dateOf(Number(m[2]), monIndex(m[1]), m[3] ? Number(m[3]) : null, now);
      return day != null;
    });
    // 12/14, 14/12, 14/12/2026, 2026-12-14
    take(/\s(\d{4})-(\d{1,2})-(\d{1,2})\s/, (m) => {
      day = dateOf(Number(m[3]), Number(m[2]) - 1, Number(m[1]), now);
      return day != null;
    });
    take(/\s(?:on )?(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\s/, (m) => {
      const a = Number(m[1]);
      const b = Number(m[2]);
      let d: number, mo: number;
      if (a > 12) { d = a; mo = b; } else if (b > 12) { d = b; mo = a; } else if (opts.dayFirst ?? true) { d = a; mo = b; } else { d = b; mo = a; }
      const y = m[3] ? (m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3])) : null;
      day = dateOf(d, mo - 1, y, now);
      return day != null;
    });
    // "on the 14th"
    if (day == null && !monthDay) take(/\s(?:on )?the (\d{1,2}(?:st|nd|rd|th))\s/i, (m) => {
      const n = ord(m[1]);
      const t = new Date(startOfDay(now));
      let c = new Date(t.getFullYear(), t.getMonth(), n).getTime();
      if (new Date(c).getDate() !== n) return false;
      if (c < startOfDay(now)) c = new Date(t.getFullYear(), t.getMonth() + 1, n).getTime();
      day = c;
    });
  }

  // ---- contact ("with Sam", "for Maya")
  let contactName: string | null = null;
  for (const name of [...(opts.contacts || [])].filter(Boolean).sort((a, b) => b.length - a.length)) {
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = s.match(new RegExp(`\\s(?:with|w/|and|for|to) ${esc}(?=[\\s,.!?])`, 'i'));
    if (m) { contactName = name; break; }
  }

  // ---- put it together
  let startMs: number | null = null;
  let allDay = false;
  let H = hm as [number, number] | null;
  const bh = bareHour as number | null;
  if (bh != null) {
    if (day == null) {
      const am = at(startOfDay(now), [bh, 0]);
      const pm = at(startOfDay(now), [bh + 12, 0]);
      H = [am > now ? bh : pm > now ? bh + 12 : bh, 0];
    } else H = [bh <= 8 ? bh + 12 : bh, 0];
  }
  if (relMs != null) {
    startMs = Math.round((now + relMs) / 60_000) * 60_000;
  } else if (monthDay != null) {
    const t = new Date(startOfDay(now));
    let c = new Date(t.getFullYear(), t.getMonth(), Math.min(monthDay, daysIn(t.getFullYear(), t.getMonth()))).getTime();
    if (H) c = at(c, H);
    if (c < (H ? now : startOfDay(now))) {
      c = new Date(t.getFullYear(), t.getMonth() + 1, Math.min(monthDay, daysIn(t.getFullYear(), t.getMonth() + 1))).getTime();
      if (H) c = at(c, H);
    }
    startMs = c;
    allDay = !H;
  } else if (day != null || H) {
    if (day == null) {
      // A time alone: today if it's still ahead, else tomorrow.
      const today = at(startOfDay(now), H!);
      startMs = today > now ? today : at(addDays(startOfDay(now), 1), H!);
    } else {
      const time: [number, number] | null = H || (tonight ? [20, 0] : null);
      startMs = time ? at(day, time) : day;
      allDay = !time;
      if (todayWeekday && time && startMs <= now) startMs = at(addDays(day, 7), time);
    }
  } else if (repeat) {
    startMs = startOfDay(now);
    allDay = true;
  }

  const title = cleanTitle(s);
  return { title, startMs, allDay, repeat, contactName, understood: understood && startMs != null };
}

function daysIn(y: number, m: number) { return new Date(y, m + 1, 0).getDate(); }
function at(day: number, [h, mi]: [number, number]) { const d = new Date(day); d.setHours(h, mi, 0, 0); return d.getTime(); }

/** A day this year (or next, if it has passed), or the given year. null if it doesn't exist. */
function dateOf(d: number, mo: number, y: number | null, now: number): number | null {
  if (mo < 0 || mo > 11 || d < 1 || d > 31) return null;
  const year = y ?? new Date(now).getFullYear();
  let t = new Date(year, mo, d).getTime();
  if (new Date(t).getDate() !== d) return null;
  if (y == null && t < startOfDay(now)) t = new Date(year + 1, mo, d).getTime();
  return t;
}

function cleanTitle(s: string): string {
  const t = s
    .replace(/\s(on|at|by|from|in|the)(?=\s*$)/gi, ' ')
    .replace(/\s(on|at|by)\s(?=\s)/gi, ' ')
    .replace(/[,;]+\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\s(on|at|by)$/i, '')
    .trim();
  return t ? t[0].toUpperCase() + t.slice(1) : '';
}
