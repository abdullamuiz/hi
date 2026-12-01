import { describe, expect, it } from 'vitest';
import { authUrl, busyRanges, calendarsToRead, eventIdFor, fromGoogleEvent, mergeRanges, newPlanFromGoogle, okReturn, sameEvent, shownEvents, toGoogleEvent, wantsPlan, FOREVER, untilOf, type SyncPlan } from '../src/gcal';
import { fakeGoogle, realGoogle, secretReader, GoogleError } from '../src/gcalApi';
import { accessFor, busyFor, calendarsOf, connect, disconnect, eventsFor, planChangedFor, pushPlan, syncFromGoogle, type Prefs, type Store, type UserRec } from '../src/gcalSync';
import { fromWall } from '../src/recur';

const TZ = 'Asia/Kolkata'; // UTC+5:30, no DST
const at = (y: number, mo: number, d: number, h = 9, mi = 0) => fromWall({ y, mo, d, h, mi }, TZ);
const plan = (o: Partial<SyncPlan> = {}): SyncPlan => ({ id: 'p1', roomId: null, title: 'Dinner', emoji: '', kind: 'plan', startMs: at(2026, 12, 4, 19), endMs: null, allDay: false, tz: TZ, repeat: null, place: '', note: '', ...o });

describe('Hi plan → Google event', () => {
  it('timed plan: start/end with the plan’s time zone, one hour when there is no end', () => {
    const e = toGoogleEvent(plan({ place: 'Cafe', note: 'Bring cake' }), 'Sam');
    expect(e.summary).toBe('Dinner (with Sam)');
    expect(e.start).toEqual({ dateTime: '2026-12-04T13:30:00.000Z', timeZone: TZ });
    expect(e.end?.dateTime).toBe('2026-12-04T14:30:00.000Z');
    expect(e.location).toBe('Cafe');
    expect(e.description).toMatch(/^Bring cake\n\n— From Hi: https:\/\/hi-dropchat\.web\.app/);
    expect(e.recurrence).toEqual([]);
    expect(e.extendedProperties?.private).toMatchObject({ hiPlan: 'p1', hiRoom: '' });
  });
  it('all-day plans use dates in the plan’s zone (end is the day after)', () => {
    const e = toGoogleEvent(plan({ allDay: true, startMs: at(2026, 12, 4, 0) }));
    expect(e.start).toEqual({ date: '2026-12-04' });
    expect(e.end).toEqual({ date: '2026-12-05' });
    const multi = toGoogleEvent(plan({ allDay: true, startMs: at(2026, 12, 4, 0), endMs: at(2026, 12, 6, 0) }));
    expect(multi.end).toEqual({ date: '2026-12-07' });
  });
  it('repeats become an RRULE, emoji and movie get a prefix', () => {
    expect(toGoogleEvent(plan({ repeat: 'weekly' })).recurrence).toEqual(['RRULE:FREQ=WEEKLY']);
    expect(toGoogleEvent(plan({ kind: 'movie', title: 'Dune' })).summary).toBe('🎬 Dune');
    expect(toGoogleEvent(plan({ emoji: '🎂', title: 'Cake' })).summary).toBe('🎂 Cake');
  });
  it('voting plans and “can’t make it” stay out', () => {
    expect(wantsPlan(plan({ options: [1, 2] }), 'me')).toBe(false);
    expect(wantsPlan(plan({ roomId: 'r', rsvp: { me: 'out' } }), 'me')).toBe(false);
    expect(wantsPlan(plan({ roomId: 'r', rsvp: { me: 'maybe' } }), 'me')).toBe(true);
    expect(wantsPlan(null, 'me')).toBe(false);
  });
  it('event ids are stable, Google-safe and different per chat', () => {
    const a = eventIdFor(null, 'p1');
    expect(a).toBe(eventIdFor(null, 'p1'));
    expect(a).not.toBe(eventIdFor('room', 'p1'));
    expect(a).toMatch(/^[a-v0-9]{5,1024}$/);
  });
  it('only real changes count', () => {
    const p = plan();
    expect(planChangedFor(p, { ...p, rsvp: {} }, 'me')).toBe(false);
    expect(planChangedFor(p, { ...p, title: 'Lunch' }, 'me')).toBe(true);
    expect(planChangedFor(null, p, 'me')).toBe(true);
    expect(planChangedFor(p, null, 'me')).toBe(true);
    expect(planChangedFor(plan({ roomId: 'r' }), plan({ roomId: 'r', rsvp: { me: 'out' } }), 'me')).toBe(true);
  });
  it('untilOf: repeating plans never end', () => {
    expect(untilOf({ startMs: 5, endMs: null, repeat: 'daily' })).toBe(FOREVER);
    expect(untilOf({ startMs: 5, endMs: 9, repeat: null })).toBe(9);
  });
});

describe('Google event → Hi plan', () => {
  it('our own event coming back is ignored', () => {
    const p = plan({ note: 'x' });
    expect(fromGoogleEvent(toGoogleEvent(p, 'Sam'), p, 'Sam')).toBe('same');
  });
  it('a moved event moves the plan; decoration is stripped from a renamed title', () => {
    const p = plan({ roomId: 'r', kind: 'movie', title: 'Dune' });
    const ev = { ...toGoogleEvent(p, 'Sam'), summary: '🎬 Dune 2 (with Sam)', start: { dateTime: '2026-12-05T14:30:00Z' }, end: { dateTime: '2026-12-05T17:00:00Z' }, updated: '2026-12-01T00:00:00Z' };
    const r = fromGoogleEvent(ev, p, 'Sam');
    expect(r).toMatchObject({ title: 'Dune 2', startMs: Date.parse('2026-12-05T14:30:00Z'), endMs: Date.parse('2026-12-05T17:00:00Z'), allDay: false });
  });
  it('one-hour events keep “no end”; notes lose the footer', () => {
    const p = plan();
    const g = toGoogleEvent(p);
    const ev = { ...g, description: `New note\n\n${g.description}`, updated: '2026-12-01T00:00:00Z' };
    const r = fromGoogleEvent(ev, p) as any;
    expect(r.note).toBe('New note');
    expect(r.endMs).toBeNull();
  });
  it('all-day dates come back as local midnights', () => {
    const p = plan();
    const r = fromGoogleEvent({ ...toGoogleEvent(p), start: { date: '2026-12-10' }, end: { date: '2026-12-12' }, updated: '2026-12-01T00:00:00Z' }, p) as any;
    expect(r.allDay).toBe(true);
    expect(r.startMs).toBe(at(2026, 12, 10, 0));
    expect(r.endMs).toBe(at(2026, 12, 11, 0));
  });
  it('repeat rules: simple ones map, complex ones keep Hi’s', () => {
    const p = plan({ repeat: 'weekly' });
    const g = toGoogleEvent(p);
    expect((fromGoogleEvent({ ...g, recurrence: ['RRULE:FREQ=MONTHLY'], updated: '2026-12-01T00:00:00Z' }, p) as any).repeat).toBe('monthly');
    expect((fromGoogleEvent({ ...g, recurrence: [], summary: 'x', updated: '2026-12-01T00:00:00Z' }, p) as any).repeat).toBeNull();
    expect((fromGoogleEvent({ ...g, recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO,WE'], summary: 'x', updated: '2026-12-01T00:00:00Z' }, p) as any).repeat).toBe('weekly');
  });
  it('last write wins: a newer Hi edit beats an older Google one', () => {
    const p = plan({ updatedAtMs: Date.parse('2026-12-02T00:00:00Z') });
    const ev = { ...toGoogleEvent(p), summary: 'Old', updated: '2026-12-01T00:00:00Z' };
    expect(fromGoogleEvent(ev, p)).toBe('same');
    expect(fromGoogleEvent({ ...ev, updated: '2026-12-03T00:00:00Z' }, p)).toMatchObject({ title: 'Old' });
  });
  it('cancelled → gone; events made in Google become plans', () => {
    expect(fromGoogleEvent({ status: 'cancelled' }, plan())).toBe('gone');
    expect(newPlanFromGoogle({ id: 'x', summary: 'Yoga', start: { dateTime: '2026-12-04T01:30:00Z' }, end: { dateTime: '2026-12-04T02:30:00Z' } }, TZ))
      .toMatchObject({ title: 'Yoga', allDay: false, endMs: null });
    expect(newPlanFromGoogle({ status: 'cancelled' }, TZ)).toBeNull();
  });
});

describe('showing Google events, free/busy, sign-in', () => {
  it('skips Hi’s own events and cancelled ones; keeps all-day dates', () => {
    const shown = shownEvents([
      { id: 'a', summary: 'Standup', start: { dateTime: '2026-12-04T04:00:00Z' }, end: { dateTime: '2026-12-04T04:30:00Z' } },
      { id: 'b', summary: 'Hi plan', start: { dateTime: '2026-12-04T04:00:00Z' }, extendedProperties: { private: { hiPlan: 'p' } } },
      { id: 'c', status: 'cancelled' },
      { id: 'd', start: { date: '2026-12-05' }, end: { date: '2026-12-06' } },
    ], 'primary', '#123');
    expect(shown.map((s) => s.id)).toEqual(['a', 'd']);
    expect(shown[1]).toMatchObject({ allDay: true, startDay: '2026-12-05', endDay: '2026-12-06', title: '(busy)' });
  });
  it('busy ranges are merged across calendars', () => {
    expect(busyRanges({ calendars: {
      a: { busy: [{ start: '2026-12-04T10:00:00Z', end: '2026-12-04T11:00:00Z' }] },
      b: { busy: [{ start: '2026-12-04T10:30:00Z', end: '2026-12-04T12:00:00Z' }, { start: '2026-12-04T13:00:00Z', end: '2026-12-04T14:00:00Z' }] },
    } })).toEqual([[Date.parse('2026-12-04T10:00:00Z'), Date.parse('2026-12-04T12:00:00Z')], [Date.parse('2026-12-04T13:00:00Z'), Date.parse('2026-12-04T14:00:00Z')]]);
    expect(mergeRanges([])).toEqual([]);
  });
  it('only returns to our own sites', () => {
    expect(okReturn('https://hi-dropchat.web.app', false)).toBe('https://hi-dropchat.web.app');
    expect(okReturn('https://evil.example', false)).toBeNull();
    expect(okReturn('http://127.0.0.1:5174', false)).toBeNull();
    expect(okReturn('http://127.0.0.1:5174', true)).toBe('http://127.0.0.1:5174');
  });
  it('asks for offline access with the narrow scopes', () => {
    const u = new URL(authUrl('cid', 'https://hi-dropchat.web.app/gcal/callback', 'st'));
    expect(u.searchParams.get('access_type')).toBe('offline');
    expect(u.searchParams.get('scope')).toMatch(/calendar\.app\.created/);
    expect(u.searchParams.get('scope')).not.toMatch(/auth\/calendar( |$)/);
    expect(u.searchParams.get('state')).toBe('st');
  });
  it('reads picked calendars (default primary), never the Hi one', () => {
    expect(calendarsToRead(undefined, 'hi')).toEqual(['primary']);
    expect(calendarsToRead(['primary', 'hi', 'work'], 'hi')).toEqual(['primary', 'work']);
  });
});

// ------------------------------------------------------------------ the sync engine, end to end

function memStore() {
  const users = new Map<string, UserRec>();
  const prefs = new Map<string, Prefs & Record<string, unknown>>();
  const plans = new Map<string, SyncPlan>(); // key: room|uid / id
  const k = (roomId: string | null, uid: string, id: string) => `${roomId || `u:${uid}`}/${id}`;
  let n = 0;
  const store: Store = {
    async getUser(uid) { return users.get(uid) || null; },
    async patchUser(uid, p) { users.set(uid, { ...(users.get(uid) || ({} as UserRec)), ...p }); },
    async deleteUser(uid) { users.delete(uid); },
    async getPrefs(uid) { return prefs.get(uid) || null; },
    async setState(uid, p) { prefs.set(uid, { ...(prefs.get(uid) || {}), ...p }); },
    async getPlan(roomId, uid, id) { return plans.get(k(roomId, uid, id)) || null; },
    async patchPlan(roomId, uid, id, p) { const cur = plans.get(k(roomId, uid, id))!; plans.set(k(roomId, uid, id), { ...cur, ...p, updatedAtMs: Date.now() }); },
    async rsvpOut(roomId, id, uid) { const cur = plans.get(k(roomId, uid, id))!; plans.set(k(roomId, uid, id), { ...cur, rsvp: { ...cur.rsvp, [uid]: 'out' } }); },
    async deletePlan(uid, id) { plans.delete(k(null, uid, id)); },
    async createPlan(uid, p, tz) { const id = `new${++n}`; plans.set(k(null, uid, id), { id, roomId: null, emoji: '', kind: 'plan', tz, ...p }); return id; },
    async partnerName() { return 'Sam'; },
    async upcomingPlans(uid) { return [...plans.entries()].filter(([key, p]) => key.startsWith(`u:${uid}/`) || p.roomId).map(([, p]) => p); },
  };
  return { store, users, prefs, plans, put: (p: SyncPlan, uid = 'me') => plans.set(k(p.roomId, uid, p.id), p) };
}

const TOKENS = { accessToken: 'fake-access', refreshToken: 'fake-refresh', expiresIn: 3600, scope: '' };

describe('sync engine (in-memory Google)', () => {
  it('connect makes a Hi calendar, copies upcoming plans and marks connected', async () => {
    const g = fakeGoogle(null);
    const m = memStore();
    m.put(plan({ id: 'a' }));
    m.put(plan({ id: 'v', roomId: 'r', options: [1, 2] }));
    await connect(g, m.store, 'me', TOKENS, TZ, 'https://x/hook');
    const rec = m.users.get('me')!;
    expect(rec.hiCalendarId).toMatch(/^hi\d+@/);
    expect(m.prefs.get('me')).toMatchObject({ connected: true, copy: true, shareBusy: true, show: ['primary'] });
    const cal = g.cals.get(rec.hiCalendarId!)!;
    expect([...cal.events.values()].map((e) => e.summary)).toEqual(['Dinner']);
    expect(rec.syncToken).toBeTruthy();
    expect(rec.channelId).toMatch(/^hi-/);
    expect(rec.channelToken!.startsWith('me.')).toBe(true);
  });

  it('Hi → Google: plan edits update the event; “can’t make it” removes it', async () => {
    const g = fakeGoogle(null);
    const m = memStore();
    await connect(g, m.store, 'me', TOKENS, TZ, null);
    const cal = g.cals.get(m.users.get('me')!.hiCalendarId!)!;
    const shared = plan({ id: 's', roomId: 'r', rsvp: { me: 'in' } });
    expect(await pushPlan(g, m.store, 'me', { roomId: 'r', id: 's' }, shared)).toBe('put');
    const id = eventIdFor('r', 's');
    expect(cal.events.get(id)?.summary).toBe('Dinner (with Sam)');
    await pushPlan(g, m.store, 'me', { roomId: 'r', id: 's' }, { ...shared, title: 'Brunch' });
    expect(cal.events.get(id)?.summary).toBe('Brunch (with Sam)');
    expect(await pushPlan(g, m.store, 'me', { roomId: 'r', id: 's' }, { ...shared, rsvp: { me: 'out' } })).toBe('removed');
    expect(cal.events.get(id)?.status).toBe('cancelled');
    // Coming back in: the cancelled event is restored.
    await pushPlan(g, m.store, 'me', { roomId: 'r', id: 's' }, shared);
    expect(cal.events.get(id)?.status).toBe('confirmed');
  });

  it('skips people who aren’t connected or turned copying off', async () => {
    const g = fakeGoogle(null);
    const m = memStore();
    expect(await pushPlan(g, m.store, 'me', { roomId: null, id: 'p1' }, plan())).toBe('skip');
    await connect(g, m.store, 'me', TOKENS, TZ, null);
    await m.store.setState('me', { copy: false });
    expect(await pushPlan(g, m.store, 'me', { roomId: null, id: 'p1' }, plan())).toBe('skip');
  });

  it('Google → Hi: edits, deletions and new events in the Hi calendar', async () => {
    const g = fakeGoogle(null);
    const m = memStore();
    m.put(plan({ id: 'a' }));
    m.put(plan({ id: 's', roomId: 'r', rsvp: { me: 'in' } }));
    await connect(g, m.store, 'me', TOKENS, TZ, null);
    const calId = m.users.get('me')!.hiCalendarId!;
    // Nothing changed yet: our own events don't bounce back.
    expect(await syncFromGoogle(g, m.store, 'me')).toBe(0);
    // Move the personal plan in Google.
    const ea = eventIdFor(null, 'a');
    await g.cal('t', 'PATCH', `/calendars/${encodeURIComponent(calId)}/events/${ea}`, { body: { summary: 'Dinner out', start: { dateTime: '2026-12-04T15:00:00Z' }, end: { dateTime: '2026-12-04T16:00:00Z' } } });
    // Delete the shared one in Google.
    await g.cal('t', 'DELETE', `/calendars/${encodeURIComponent(calId)}/events/${eventIdFor('r', 's')}`);
    // Add a new event in the Hi calendar.
    await g.cal('t', 'POST', `/calendars/${encodeURIComponent(calId)}/events`, { body: { summary: 'Yoga', start: { dateTime: '2026-12-06T02:00:00Z' }, end: { dateTime: '2026-12-06T03:00:00Z' } } });
    expect(await syncFromGoogle(g, m.store, 'me')).toBe(3);
    expect(m.plans.get('u:me/a')).toMatchObject({ title: 'Dinner out', startMs: Date.parse('2026-12-04T15:00:00Z'), endMs: null });
    expect(m.plans.get('r/s')?.rsvp).toEqual({ me: 'out' });
    const made = [...m.plans.values()].find((p) => p.title === 'Yoga');
    expect(made).toBeTruthy();
    // The event made in Google is replaced by a linked one.
    expect([...g.cals.get(calId)!.events.values()].filter((e) => e.status !== 'cancelled' && e.summary === 'Yoga')
      .every((e) => e.extendedProperties?.private?.hiPlan === made!.id)).toBe(true);
    // A second pass finds nothing new.
    expect(await syncFromGoogle(g, m.store, 'me')).toBe(0);
  });

  it('lost access (invalid grant) marks the person disconnected', async () => {
    const g = fakeGoogle(null);
    const m = memStore();
    await connect(g, m.store, 'me', TOKENS, TZ, null);
    m.users.set('me', { ...m.users.get('me')!, accessExp: 0 });
    g.revoked.push('fake-refresh');
    expect(await accessFor(g, m.store, 'me')).toBeNull();
    expect(m.prefs.get('me')).toMatchObject({ connected: false });
    expect(m.users.has('me')).toBe(false);
  });

  it('events, busy times and calendar list for the planner', async () => {
    const now = Date.parse('2026-12-04T00:00:00Z');
    const g = fakeGoogle(now);
    const m = memStore();
    await connect(g, m.store, 'me', TOKENS, TZ, null);
    const cals = await calendarsOf(g, m.store, 'me');
    expect(cals.map((c) => c.name)).toEqual(['Calendar', 'Work']);
    expect(cals[0].id).toBe('primary');
    const ev = await eventsFor(g, m.store, 'me', now, now + 7 * 86_400_000);
    expect(ev.map((e) => e.title)).toEqual(['Dentist', 'Lunch with Priya']); // Work isn't picked yet
    await m.store.setState('me', { show: ['primary', 'work@group.calendar.google.com'] });
    const both = await eventsFor(g, m.store, 'me', now, now + 7 * 86_400_000);
    expect(both.map((e) => e.title)).toEqual(['Team stand-up', 'Dentist', 'Lunch with Priya', 'Team offsite']);
    const busy = await busyFor(g, m.store, 'me', now, now + 2 * 86_400_000);
    expect(busy).toHaveLength(3);
    expect(await busyFor(g, m.store, 'nobody', now, now + 1)).toBeNull();
  });

  it('disconnect revokes access, can delete the Hi calendar, forgets tokens', async () => {
    const g = fakeGoogle(null);
    const m = memStore();
    await connect(g, m.store, 'me', TOKENS, TZ, 'https://x/hook');
    const calId = m.users.get('me')!.hiCalendarId!;
    await disconnect(g, m.store, 'me', true);
    expect(g.revoked).toContain('fake-refresh');
    expect(g.cals.has(calId)).toBe(false);
    expect(g.calls).toContain('POST /channels/stop');
    expect(m.users.has('me')).toBe(false);
    expect(m.prefs.get('me')).toMatchObject({ connected: false });
  });
});

describe('real Google client (fetch mocked, no network)', () => {
  it('exchanges the code with the secret and calls the Calendar API with the token', async () => {
    const calls: { url: string; init: any }[] = [];
    const http = async (url: string, init: any = {}) => {
      calls.push({ url, init });
      const body = url.includes('/token')
        ? { access_token: 'AT', refresh_token: 'RT', expires_in: 3599, scope: 'x' }
        : { items: [] };
      return { status: 200, ok: true, json: async () => body, text: async () => JSON.stringify(body) };
    };
    const g = realGoogle('cid', async () => 'shh', http);
    expect(await g.exchange('CODE', 'https://r')).toEqual({ accessToken: 'AT', refreshToken: 'RT', expiresIn: 3599, scope: 'x' });
    const form = new URLSearchParams(calls[0].init.body);
    expect(form.get('client_secret')).toBe('shh');
    expect(form.get('grant_type')).toBe('authorization_code');
    const r = await g.cal('AT', 'GET', '/calendars/a%40b/events', { query: { syncToken: undefined, maxResults: '5' } });
    expect(r.status).toBe(200);
    expect(calls[1].url).toBe('https://www.googleapis.com/calendar/v3/calendars/a%40b/events?maxResults=5');
    expect(calls[1].init.headers.Authorization).toBe('Bearer AT');
  });
  it('a refused refresh is reported as invalid_grant', async () => {
    const http = async () => ({ status: 400, ok: false, json: async () => ({ error: 'invalid_grant' }), text: async () => '' });
    const g = realGoogle('cid', async () => 's', http);
    await expect(g.refresh('RT')).rejects.toMatchObject({ reason: 'invalid_grant' });
  });
  it('the secret comes from the environment first, else Secret Manager', async () => {
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'from-env';
    expect(await secretReader(async () => { throw new Error('no network'); })()).toBe('from-env');
    delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
    const http = async (url: string) => (url.includes('metadata')
      ? { status: 200, ok: true, json: async () => ({ access_token: 'm' }), text: async () => '' }
      : { status: 200, ok: true, json: async () => ({ payload: { data: Buffer.from('sm-secret').toString('base64') } }), text: async () => '' });
    expect(await secretReader(http)()).toBe('sm-secret');
    const missing = async (url: string) => (url.includes('metadata')
      ? { status: 200, ok: true, json: async () => ({ access_token: 'm' }), text: async () => '' }
      : { status: 404, ok: false, json: async () => ({}), text: async () => '' });
    await expect(secretReader(missing)()).rejects.toBeInstanceOf(GoogleError);
  });
});

it('sameEvent ignores ids and metadata', () => {
  const e = toGoogleEvent(plan());
  expect(sameEvent(e, { ...e, id: 'x', updated: 'y' })).toBe(true);
});
