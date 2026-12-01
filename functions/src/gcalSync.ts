// Google Calendar sync engine. Storage goes through a small `Store` interface (Firestore in
// production, a Map in the tests) and Google through `Google` (real or fake), so the whole
// flow — connect, Hi → Google, Google → Hi, free/busy — is testable without a network.
import { randomBytes } from 'node:crypto';
import { busyRanges, calendarsToRead, eventIdFor, fromGoogleEvent, newPlanFromGoogle, sameEvent, shownEvents, toGoogleEvent, wantsPlan, type GEvent, type PlanPatch, type ShownEvent, type SyncPlan } from './gcal.js';
import { GoogleError, type Google, type Tokens } from './gcalApi.js';

/** gcalUsers/{uid}: server-only (tokens never reach a phone). */
export interface UserRec {
  refreshToken: string;
  accessToken?: string | null;
  accessExp?: number;
  hiCalendarId?: string | null;
  syncToken?: string | null;
  channelId?: string | null;
  channelToken?: string | null;
  resourceId?: string | null;
  watchExp?: number;
  lastSyncMs?: number;
  tz?: string;
}
/** users/{uid}/gcal/state: what the phone sees and the choices it can change. */
export interface Prefs { connected?: boolean; copy?: boolean; show?: string[]; shareBusy?: boolean }

export interface Store {
  getUser(uid: string): Promise<UserRec | null>;
  patchUser(uid: string, patch: Partial<UserRec>): Promise<void>;
  deleteUser(uid: string): Promise<void>;
  getPrefs(uid: string): Promise<Prefs | null>;
  setState(uid: string, patch: Record<string, unknown>): Promise<void>;
  getPlan(roomId: string | null, uid: string, planId: string): Promise<SyncPlan | null>;
  patchPlan(roomId: string | null, uid: string, planId: string, patch: PlanPatch): Promise<void>;
  rsvpOut(roomId: string, planId: string, uid: string): Promise<void>;
  deletePlan(uid: string, planId: string): Promise<void>;
  createPlan(uid: string, patch: PlanPatch, tz: string): Promise<string>;
  partnerName(uid: string, roomId: string): Promise<string | undefined>;
  upcomingPlans(uid: string, fromMs: number): Promise<SyncPlan[]>;
}

const enc = encodeURIComponent;

/** An access token, refreshed when it's about to run out. Null when Google access was removed. */
export async function accessFor(g: Google, store: Store, uid: string, now = Date.now()): Promise<{ at: string; rec: UserRec } | null> {
  const rec = await store.getUser(uid);
  if (!rec?.refreshToken) return null;
  if (rec.accessToken && (rec.accessExp || 0) > now + 60_000) return { at: rec.accessToken, rec };
  try {
    const t = await g.refresh(rec.refreshToken);
    const accessExp = now + t.expiresIn * 1000;
    await store.patchUser(uid, { accessToken: t.accessToken, accessExp });
    return { at: t.accessToken, rec: { ...rec, accessToken: t.accessToken, accessExp } };
  } catch (e) {
    if (e instanceof GoogleError && e.reason === 'invalid_grant') {
      // They removed Hi's access in their Google account.
      await store.setState(uid, { connected: false, error: 'Google Calendar access was removed. Connect again to keep syncing.' });
      await store.deleteUser(uid);
      return null;
    }
    throw e;
  }
}

async function ok(r: Promise<{ status: number; data: any }>, what: string, allow: number[] = []) {
  const res = await r;
  if (res.status >= 400 && !allow.includes(res.status)) throw new GoogleError(res.status, `${what}: ${JSON.stringify(res.data?.error?.message || res.data?.error || '')}`.slice(0, 200));
  return res;
}

/** Puts one event in the Hi calendar (insert with our id; if it's there already, replace it). */
export async function upsertEvent(g: Google, at: string, calId: string, id: string, ev: GEvent) {
  const ins = await g.cal(at, 'POST', `/calendars/${enc(calId)}/events`, { body: { ...ev, id } });
  if (ins.status < 300) return ins.data;
  if (ins.status !== 409) throw new GoogleError(ins.status, 'insert');
  const put = await ok(g.cal(at, 'PUT', `/calendars/${enc(calId)}/events/${enc(id)}`, { body: { ...ev, id, status: 'confirmed' } }), 'update');
  return put.data;
}

export async function removeEvent(g: Google, at: string, calId: string, id: string) {
  await ok(g.cal(at, 'DELETE', `/calendars/${enc(calId)}/events/${enc(id)}`), 'delete', [404, 410]);
}

/** Copies (or removes) one plan in one person's Hi calendar. */
export async function pushPlan(g: Google, store: Store, uid: string, ref: { roomId: string | null; id: string }, plan: SyncPlan | null): Promise<'put' | 'removed' | 'skip'> {
  const prefs = await store.getPrefs(uid);
  if (!prefs?.connected || prefs.copy === false) return 'skip';
  const a = await accessFor(g, store, uid);
  if (!a?.rec.hiCalendarId) return 'skip';
  const eid = eventIdFor(ref.roomId, ref.id);
  if (!plan || !wantsPlan(plan, uid)) {
    await removeEvent(g, a.at, a.rec.hiCalendarId, eid);
    return 'removed';
  }
  const name = plan.roomId ? await store.partnerName(uid, plan.roomId) : undefined;
  await upsertEvent(g, a.at, a.rec.hiCalendarId, eid, toGoogleEvent(plan, name));
  return 'put';
}

/** Did anything that reaches Google change between two versions of a plan (for this person)? */
export function planChangedFor(before: SyncPlan | null, after: SyncPlan | null, uid: string): boolean {
  const wb = wantsPlan(before, uid);
  const wa = wantsPlan(after, uid);
  if (wb !== wa) return true;
  if (!wa) return false;
  return !sameEvent(toGoogleEvent(before!), toGoogleEvent(after!));
}

/** Lists every change in a calendar since the last sync (or everything, the first time). */
export async function changesSince(g: Google, at: string, calId: string, syncToken: string | null | undefined): Promise<{ items: GEvent[]; next: string | null; full: boolean }> {
  const items: GEvent[] = [];
  let pageToken: string | undefined;
  let token = syncToken || undefined;
  let full = !token;
  for (let guard = 0; guard < 50; guard++) {
    const r = await g.cal(at, 'GET', `/calendars/${enc(calId)}/events`, { query: { syncToken: token, pageToken, showDeleted: token ? undefined : 'true', maxResults: '250' } });
    if (r.status === 410 && token) { token = undefined; full = true; items.length = 0; pageToken = undefined; continue; }
    if (r.status >= 400) throw new GoogleError(r.status, 'list');
    items.push(...(r.data?.items || []));
    if (r.data?.nextPageToken) { pageToken = r.data.nextPageToken; continue; }
    return { items, next: r.data?.nextSyncToken || null, full };
  }
  throw new GoogleError(500, 'too many pages');
}

/** Google → Hi: applies edits made in the person's Hi calendar. Returns how many plans changed. */
export async function syncFromGoogle(g: Google, store: Store, uid: string, now = Date.now()): Promise<number> {
  const a = await accessFor(g, store, uid, now);
  if (!a?.rec.hiCalendarId) return 0;
  const { items, next, full } = await changesSince(g, a.at, a.rec.hiCalendarId, a.rec.syncToken);
  let changed = 0;
  for (const ev of items) {
    if (ev.recurringEventId) continue; // one changed occurrence of a repeating plan: Hi keeps the series
    const priv = ev.extendedProperties?.private || {};
    if (!priv.hiPlan) {
      // Made in Google, in the Hi calendar: it becomes a personal plan (and gets linked).
      if (full || ev.status === 'cancelled' || !ev.id) continue;
      const patch = newPlanFromGoogle(ev, a.rec.tz || 'UTC');
      if (!patch) continue;
      const id = await store.createPlan(uid, patch, a.rec.tz || 'UTC');
      // Link it: Hi's own event replaces the one made in Google (same title, time and place).
      await removeEvent(g, a.at, a.rec.hiCalendarId, ev.id);
      const plan = await store.getPlan(null, uid, id);
      if (plan) await upsertEvent(g, a.at, a.rec.hiCalendarId, eventIdFor(null, id), toGoogleEvent(plan));
      changed++;
      continue;
    }
    const roomId = priv.hiRoom || null;
    const plan = await store.getPlan(roomId, uid, priv.hiPlan);
    if (!plan) continue;
    const name = roomId ? await store.partnerName(uid, roomId) : undefined;
    const res = fromGoogleEvent(ev, plan, name);
    if (res === 'same') continue;
    if (res === 'gone') {
      if (full) continue; // an old deletion seen on a fresh full list isn't news
      // Personal: deleting it in Google deletes it in Hi. Shared: it means "can't make it".
      if (roomId) await store.rsvpOut(roomId, plan.id, uid);
      else await store.deletePlan(uid, plan.id);
      changed++;
      continue;
    }
    await store.patchPlan(roomId, uid, plan.id, res);
    changed++;
  }
  await store.patchUser(uid, { syncToken: next, lastSyncMs: now });
  return changed;
}

/** First connect: make the Hi calendar, copy upcoming plans in, remember where Google's changes start. */
export async function connect(g: Google, store: Store, uid: string, tokens: Tokens, tz: string, hookUrl: string | null, now = Date.now()) {
  const old = await store.getUser(uid);
  const refreshToken = tokens.refreshToken || old?.refreshToken;
  if (!refreshToken) throw new GoogleError(400, 'no_refresh_token');
  await store.patchUser(uid, { refreshToken, accessToken: tokens.accessToken, accessExp: now + tokens.expiresIn * 1000, tz });
  let hiCalendarId = old?.hiCalendarId || null;
  if (hiCalendarId) {
    const r = await g.cal(tokens.accessToken, 'GET', '/users/me/calendarList', {});
    if (!(r.data?.items || []).some((c: any) => c.id === hiCalendarId)) hiCalendarId = null;
  }
  if (!hiCalendarId) {
    const r = await ok(g.cal(tokens.accessToken, 'POST', '/calendars', { body: { summary: 'Hi', description: 'Plans from Hi (hi-dropchat.web.app). Edits here go back to Hi.', timeZone: tz } }), 'calendar');
    hiCalendarId = r.data.id as string;
  }
  await store.patchUser(uid, { hiCalendarId, syncToken: null });
  const prefs = (await store.getPrefs(uid)) || {};
  await store.setState(uid, { connected: true, hiCalendarId, error: null, connectedAt: now, copy: prefs.copy ?? true, shareBusy: prefs.shareBusy ?? true, show: prefs.show ?? ['primary'] });
  // Copy upcoming plans.
  if (prefs.copy !== false) {
    for (const p of await store.upcomingPlans(uid, now - 86_400_000)) {
      if (!wantsPlan(p, uid)) continue;
      const name = p.roomId ? await store.partnerName(uid, p.roomId) : undefined;
      await upsertEvent(g, tokens.accessToken, hiCalendarId, eventIdFor(p.roomId, p.id), toGoogleEvent(p, name));
    }
  }
  // Start of Google's change list (everything so far is ours).
  const first = await changesSince(g, tokens.accessToken, hiCalendarId, null);
  await store.patchUser(uid, { syncToken: first.next, lastSyncMs: now });
  // If Google won't push to us, polling (every 15 minutes) still works; try the push again tomorrow.
  if (hookUrl) await watch(g, store, uid, hookUrl, now).catch(() => store.patchUser(uid, { watchExp: now + 86_400_000 }));
}

/** Push notifications for the Hi calendar (Google tells us when it changes). Polling covers gaps. */
export async function watch(g: Google, store: Store, uid: string, hookUrl: string, now = Date.now()) {
  const a = await accessFor(g, store, uid, now);
  if (!a?.rec.hiCalendarId) return;
  await stopWatch(g, a.at, a.rec);
  const channelId = `hi-${randomBytes(12).toString('hex')}`;
  const channelToken = `${uid}.${randomBytes(16).toString('hex')}`;
  const r = await ok(g.cal(a.at, 'POST', `/calendars/${enc(a.rec.hiCalendarId)}/events/watch`, {
    body: { id: channelId, type: 'web_hook', address: hookUrl, token: channelToken, params: { ttl: String(7 * 86_400) } },
  }), 'watch');
  await store.patchUser(uid, { channelId, channelToken, resourceId: r.data?.resourceId || null, watchExp: Number(r.data?.expiration) || now + 7 * 86_400_000 });
}

async function stopWatch(g: Google, at: string, rec: UserRec) {
  if (!rec.channelId || !rec.resourceId) return;
  await g.cal(at, 'POST', '/channels/stop', { body: { id: rec.channelId, resourceId: rec.resourceId } }).catch(() => {});
}

/** Disconnect: stop watching, optionally delete the Hi calendar, revoke access, forget the tokens. */
export async function disconnect(g: Google, store: Store, uid: string, deleteCalendar: boolean) {
  const a = await accessFor(g, store, uid).catch(() => null);
  if (a) {
    await stopWatch(g, a.at, a.rec);
    if (deleteCalendar && a.rec.hiCalendarId) await g.cal(a.at, 'DELETE', `/calendars/${enc(a.rec.hiCalendarId)}`).catch(() => {});
    await g.revoke(a.rec.refreshToken);
  }
  await store.deleteUser(uid);
  await store.setState(uid, { connected: false, hiCalendarId: null, error: null });
}

/** My Google events (from the calendars I picked) for the planner. */
export async function eventsFor(g: Google, store: Store, uid: string, fromMs: number, toMs: number): Promise<ShownEvent[]> {
  const a = await accessFor(g, store, uid);
  if (!a) return [];
  const prefs = (await store.getPrefs(uid)) || {};
  const ids = calendarsToRead(prefs.show, a.rec.hiCalendarId);
  const list = await g.cal(a.at, 'GET', '/users/me/calendarList', {});
  const colours = new Map<string, string>((list.data?.items || []).map((c: any) => [c.primary ? 'primary' : c.id, c.backgroundColor]));
  const out: ShownEvent[] = [];
  for (const id of ids) {
    const r = await g.cal(a.at, 'GET', `/calendars/${enc(id)}/events`, {
      query: { timeMin: new Date(fromMs).toISOString(), timeMax: new Date(toMs).toISOString(), singleEvents: 'true', orderBy: 'startTime', maxResults: '250' },
    });
    if (r.status >= 400) continue; // a calendar they lost access to
    out.push(...shownEvents(r.data?.items || [], id, colours.get(id) || null));
  }
  return out.sort((x, y) => x.startMs - y.startMs).slice(0, 500);
}

/** Busy times (no details) from someone's picked calendars, or null if they're not connected. */
export async function busyFor(g: Google, store: Store, uid: string, fromMs: number, toMs: number): Promise<[number, number][] | null> {
  const a = await accessFor(g, store, uid);
  if (!a) return null;
  const prefs = (await store.getPrefs(uid)) || {};
  const ids = calendarsToRead(prefs.show, null);
  const r = await ok(g.cal(a.at, 'POST', '/freeBusy', { body: { timeMin: new Date(fromMs).toISOString(), timeMax: new Date(toMs).toISOString(), items: ids.map((id) => ({ id })) } }), 'freeBusy');
  return busyRanges(r.data);
}

/** The person's calendars, for "which calendars to show". */
export async function calendarsOf(g: Google, store: Store, uid: string): Promise<{ id: string; name: string; color: string | null; primary: boolean }[]> {
  const a = await accessFor(g, store, uid);
  if (!a) return [];
  const r = await ok(g.cal(a.at, 'GET', '/users/me/calendarList', {}), 'calendarList');
  return (r.data?.items || [])
    .filter((c: any) => c.id !== a.rec.hiCalendarId)
    .map((c: any) => ({ id: c.primary ? 'primary' : String(c.id), name: String(c.summaryOverride || c.summary || c.id).slice(0, 80), color: c.backgroundColor || null, primary: !!c.primary }));
}
