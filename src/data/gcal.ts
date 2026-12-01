// Google Calendar (client): connection state, my choices, and the server calls. My Google
// tokens never come to the phone; the server does all the talking to Google.
import { doc, onSnapshot, updateDoc } from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';
import { useEffect, useState } from 'preact/hooks';
import { db, functions } from '../firebase';
import { localTz } from '../lib/recur';
import type { ShownEvent } from '../lib/gcal';

export interface GcalState {
  connected: boolean;
  /** Calendars whose events show in my planner ("primary" = my main one). */
  show: string[];
  /** Copy Hi plans into the "Hi" calendar in Google. */
  copy: boolean;
  /** Let Find a time in my chats see when I'm busy (times only). */
  shareBusy: boolean;
  error: string | null;
}

export function watchGcal(uid: string, cb: (s: GcalState) => void) {
  return onSnapshot(doc(db, 'users', uid, 'gcal', 'state'), (s) => {
    const d = s.data() || {};
    cb({
      connected: d.connected === true, show: Array.isArray(d.show) && d.show.length ? d.show : ['primary'],
      copy: d.copy !== false, shareBusy: d.shareBusy !== false, error: typeof d.error === 'string' ? d.error : null,
    });
  }, () => cb({ connected: false, show: ['primary'], copy: true, shareBusy: true, error: null }));
}

export function useGcal(uid: string, on = true): GcalState | null {
  const [s, setS] = useState<GcalState | null>(null);
  useEffect(() => (on ? watchGcal(uid, setS) : undefined), [uid, on]);
  return s;
}

export const setGcalPrefs = (uid: string, p: Partial<Pick<GcalState, 'show' | 'copy' | 'shareBusy'>>) =>
  updateDoc(doc(db, 'users', uid, 'gcal', 'state'), p);

/** Goes to Google's permission page; Google sends me back to the planner settings. */
export async function connectGoogle() {
  const res = await httpsCallable<{ origin: string; tz: string }, { url: string }>(functions, 'gcalStart')({ origin: location.origin, tz: localTz() });
  location.assign(res.data.url);
}

export async function disconnectGoogle(deleteCalendar: boolean) {
  await httpsCallable(functions, 'gcalDisconnect')({ deleteCalendar });
}

export interface GCalendar { id: string; name: string; color: string | null; primary: boolean }
export async function googleCalendars(): Promise<GCalendar[]> {
  return (await httpsCallable<unknown, { calendars: GCalendar[] }>(functions, 'gcalCalendars')()).data.calendars;
}

export async function googleBusy(roomId: string, from: number, to: number): Promise<{ mine: [number, number][] | null; theirs: [number, number][] | null }> {
  return (await httpsCallable<unknown, { mine: [number, number][] | null; theirs: [number, number][] | null }>(functions, 'gcalBusy')({ roomId, from, to })).data;
}

const cache = new Map<string, { at: number; events: ShownEvent[] }>();
/** My Google events between two times (cached for a few minutes; only while the planner is open). */
export function useGoogleEvents(on: boolean, from: number, to: number, variant = ''): ShownEvent[] {
  const key = `${from}-${to}-${variant}`;
  const [events, setEvents] = useState<ShownEvent[]>(() => cache.get(key)?.events || []);
  useEffect(() => {
    if (!on) { setEvents([]); return; }
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < 5 * 60_000) { setEvents(hit.events); return; }
    let live = true;
    httpsCallable<{ from: number; to: number }, { events: ShownEvent[] }>(functions, 'gcalEvents')({ from, to })
      .then((r) => { cache.set(key, { at: Date.now(), events: r.data.events }); if (live) setEvents(r.data.events); })
      .catch(() => { /* offline or not set up: the planner works without them */ });
    return () => { live = false; };
  }, [on, key]);
  return on ? events : [];
}
export const forgetGoogleEvents = () => cache.clear();

/** ?gcal=connected|cancelled|error from the way back from Google (read once). */
let gcalReturn: string | null = (() => { try { return new URLSearchParams(location.search).get('gcal'); } catch { return null; } })();
export const takeGcalReturn = () => { const r = gcalReturn; gcalReturn = null; return r; };
