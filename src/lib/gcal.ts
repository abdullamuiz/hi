// Google Calendar in the planner (pure): Google events → read-only planner items, and
// "using both calendars" for Find a time.
import { localTz } from './recur';
import type { Plan, PlanColour } from './planner';
import { colourOf } from './planner';

/** What the gcalEvents function returns for each event. */
export interface ShownEvent {
  id: string; calId: string; title: string; startMs: number; endMs: number; allDay: boolean;
  startDay: string | null; endDay: string | null; link: string | null; color: string | null;
}

/** Midnight of YYYY-MM-DD on this phone. */
export function localDay(s: string): number {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d).getTime();
}

/** Google events as read-only plans. All-day ones land on this phone's own days, one per day. */
export function googlePlans(events: ShownEvent[]): Plan[] {
  const out: Plan[] = [];
  for (const e of events) {
    if (e.allDay && e.startDay) {
      // Google's end date is the day after the last day.
      const first = localDay(e.startDay);
      const stop = e.endDay ? localDay(e.endDay) : first + 1;
      const d = new Date(first);
      for (let i = 0; d.getTime() < stop && i < 14; i++, d.setDate(d.getDate() + 1)) {
        out.push(one(e, i ? `-${i}` : '', d.getTime(), null, true));
      }
    } else out.push(one(e, '', e.startMs, e.endMs, false));
  }
  return out;
}

function one(e: ShownEvent, suffix: string, start: number, end: number | null, allDay: boolean): Plan {
  return {
    id: `g-${e.calId}-${e.id}${suffix}`, roomId: null, title: e.title, emoji: '', kind: 'plan', startMs: start, endMs: end, allDay,
    tz: localTz(), repeat: null, place: '', note: '', mediaItemId: null, rsvp: {}, remind: null, remindAtMs: null,
    untilMs: end ?? start, createdBy: '', src: null, options: null, votes: {}, big: false,
    photoPath: null, checklist: [], ratings: {}, virtual: true, google: { link: e.link, color: e.color },
  };
}

/** A plan's colour: Google events have their own. */
export const planColour = (p: Pick<Plan, 'roomId' | 'google'>): PlanColour | 'google' => (p.google ? 'google' : colourOf(p.roomId));

/** Find a time's note about whose calendars it used. */
export function busyLabel(mine: boolean, theirs: boolean, them: string): string {
  if (mine && theirs) return `Using both Google Calendars (yours and ${them}’s).`;
  if (mine) return `Using your Google Calendar. ${them} hasn’t connected theirs.`;
  if (theirs) return `Using ${them}’s Google Calendar (busy times only).`;
  return '';
}
