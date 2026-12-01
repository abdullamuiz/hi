// Talking to Google: OAuth tokens and the Calendar REST API (plain fetch, no extra packages).
// `fakeGoogle` is an in-memory stand-in used by the tests and by the emulator when no client
// secret is set, so nothing here ever needs the real network in development.
import type { GEvent } from './gcal.js';

export interface Tokens { accessToken: string; refreshToken: string | null; expiresIn: number; scope: string }
export interface CalResult { status: number; data: any }
export interface Google {
  exchange(code: string, redirectUri: string): Promise<Tokens>;
  refresh(refreshToken: string): Promise<{ accessToken: string; expiresIn: number }>;
  revoke(token: string): Promise<void>;
  cal(accessToken: string, method: string, path: string, opts?: { query?: Record<string, string | undefined>; body?: unknown }): Promise<CalResult>;
}

export class GoogleError extends Error {
  constructor(public status: number, public reason: string) { super(`Google ${status}: ${reason}`); }
}

type Fetch = (url: string, init?: any) => Promise<{ status: number; ok: boolean; json(): Promise<any>; text(): Promise<string> }>;

const CAL = 'https://www.googleapis.com/calendar/v3';

export function realGoogle(clientId: string, secret: () => Promise<string>, http: Fetch = fetch as any): Google {
  const form = (o: Record<string, string>) => new URLSearchParams(o).toString();
  const tokenCall = async (body: Record<string, string>) => {
    const r = await http('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form(body),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new GoogleError(r.status, String(j.error || 'token_error'));
    return j;
  };
  return {
    async exchange(code, redirectUri) {
      const j = await tokenCall({ code, client_id: clientId, client_secret: await secret(), redirect_uri: redirectUri, grant_type: 'authorization_code' });
      return { accessToken: j.access_token, refreshToken: j.refresh_token || null, expiresIn: Number(j.expires_in) || 3600, scope: String(j.scope || '') };
    },
    async refresh(refreshToken) {
      const j = await tokenCall({ refresh_token: refreshToken, client_id: clientId, client_secret: await secret(), grant_type: 'refresh_token' });
      return { accessToken: j.access_token, expiresIn: Number(j.expires_in) || 3600 };
    },
    async revoke(token) {
      await http(`https://oauth2.googleapis.com/revoke?${form({ token })}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }).catch(() => {});
    },
    async cal(accessToken, method, path, opts = {}) {
      const q = Object.entries(opts.query || {}).filter(([, v]) => v != null) as [string, string][];
      const url = `${CAL}${path}${q.length ? `?${new URLSearchParams(q)}` : ''}`;
      const r = await http(url, {
        method, headers: { Authorization: `Bearer ${accessToken}`, ...(opts.body ? { 'Content-Type': 'application/json' } : {}) },
        body: opts.body ? JSON.stringify(opts.body) : undefined,
      });
      const text = await r.text();
      let data: any = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = text; }
      return { status: r.status, data };
    },
  };
}

/**
 * The OAuth client secret: from the environment (local runs), else from Secret Manager
 * (secret GOOGLE_OAUTH_CLIENT_SECRET), read with the function's own identity. Read only when
 * someone actually uses Google Calendar, so deploys never depend on it existing.
 */
export function secretReader(http: Fetch = fetch as any): () => Promise<string> {
  let cached: string | null = null;
  return async () => {
    if (cached) return cached;
    const env = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
    if (env) return (cached = env);
    const project = process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT || 'hi-dropchat';
    const tok = await http('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', { headers: { 'Metadata-Flavor': 'Google' } });
    if (!tok.ok) throw new GoogleError(tok.status, 'no_identity');
    const { access_token } = await tok.json();
    const r = await http(`https://secretmanager.googleapis.com/v1/projects/${project}/secrets/GOOGLE_OAUTH_CLIENT_SECRET/versions/latest:access`, {
      headers: { Authorization: `Bearer ${access_token}` },
    });
    if (!r.ok) throw new GoogleError(r.status, 'secret_missing');
    const j = await r.json();
    const v = Buffer.from(String(j.payload?.data || ''), 'base64').toString('utf8').trim();
    if (!v) throw new GoogleError(404, 'secret_missing');
    return (cached = v);
  };
}

// ------------------------------------------------------------------ in-memory Google (tests, emulator)

interface FakeCal { id: string; summary: string; primary?: boolean; color: string; events: Map<string, GEvent & { seq: number }> }

/** A small stand-in for Google Calendar. `seedNow` places a few sample events on the primary calendar. */
export function fakeGoogle(seedNow: number | null = Date.now()) {
  let seq = 0;
  let nextId = 1;
  const cals = new Map<string, FakeCal>();
  const mk = (id: string, summary: string, color: string, primary = false) => { const c: FakeCal = { id, summary, color, primary, events: new Map() }; cals.set(id, c); return c; };
  const primary = mk('primary', 'Calendar', '#4285F4', true);
  const work = mk('work@group.calendar.google.com', 'Work', '#0B8043');
  const put = (c: FakeCal, ev: GEvent) => { const e = { ...ev, updated: new Date().toISOString(), seq: ++seq, htmlLink: `https://calendar.google.com/calendar/event?eid=${ev.id}` }; c.events.set(ev.id!, e); return e; };
  if (seedNow != null) {
    const day = new Date(seedNow); day.setUTCHours(0, 0, 0, 0);
    const at = (d: number, h: number, m = 0) => new Date(day.getTime() + d * 86_400_000 + (h * 60 + m) * 60_000).toISOString();
    const dd = (d: number) => new Date(day.getTime() + d * 86_400_000).toISOString().slice(0, 10);
    put(work, { id: 'standup', summary: 'Team stand-up', start: { dateTime: at(0, 9, 30) }, end: { dateTime: at(0, 10) } });
    put(primary, { id: 'dentist', summary: 'Dentist', start: { dateTime: at(0, 14) }, end: { dateTime: at(0, 15) }, location: 'High St' });
    put(primary, { id: 'lunch', summary: 'Lunch with Priya', start: { dateTime: at(1, 12, 30) }, end: { dateTime: at(1, 13, 30) } });
    put(work, { id: 'offsite', summary: 'Team offsite', start: { date: dd(2) }, end: { date: dd(3) } });
  }
  // The emulator runs each function in its own process, each with its own pretend Google:
  // a Hi calendar made in another one is simply made here too.
  const calOf = (id: string) => cals.get(id) || (/^hi\d+@/.test(id) ? mk(id, 'Hi', '#7986CB') : undefined);
  const tokens = new Set<string>();
  const google: Google & { cals: Map<string, FakeCal>; revoked: string[]; calls: string[] } = {
    cals, revoked: [], calls: [],
    async exchange(code) {
      if (code === 'bad') throw new GoogleError(400, 'invalid_grant');
      tokens.add('fake-access');
      return { accessToken: 'fake-access', refreshToken: 'fake-refresh', expiresIn: 3600, scope: 'calendar' };
    },
    async refresh(rt) {
      if (google.revoked.includes(rt)) throw new GoogleError(400, 'invalid_grant');
      return { accessToken: 'fake-access', expiresIn: 3600 };
    },
    async revoke(t) { google.revoked.push(t); },
    async cal(_at, method, path, opts = {}) {
      google.calls.push(`${method} ${path}`);
      const q = opts.query || {};
      const body = (opts.body || {}) as any;
      let m: RegExpMatchArray | null;
      if (method === 'POST' && path === '/calendars') {
        const c = mk(`hi${nextId++}@group.calendar.google.com`, body.summary || 'Hi', '#7986CB');
        return { status: 200, data: { id: c.id, summary: c.summary } };
      }
      if ((m = path.match(/^\/calendars\/([^/]+)$/)) && method === 'DELETE') {
        return cals.delete(decodeURIComponent(m[1])) ? { status: 204, data: null } : { status: 404, data: null };
      }
      if (path === '/users/me/calendarList' && method === 'GET') {
        return { status: 200, data: { items: [...cals.values()].map((c) => ({ id: c.id, summary: c.summary, primary: c.primary || undefined, backgroundColor: c.color, accessRole: 'owner' })) } };
      }
      if (path === '/freeBusy' && method === 'POST') {
        const t0 = Date.parse(body.timeMin); const t1 = Date.parse(body.timeMax);
        const out: Record<string, { busy: { start: string; end: string }[] }> = {};
        for (const it of body.items || []) {
          const c = cals.get(it.id);
          out[it.id] = { busy: c ? [...c.events.values()].filter((e) => e.status !== 'cancelled' && e.start?.dateTime).map((e) => ({ start: e.start!.dateTime!, end: e.end!.dateTime! }))
            .filter((b) => Date.parse(b.end) > t0 && Date.parse(b.start) < t1) : [] };
        }
        return { status: 200, data: { calendars: out } };
      }
      if ((m = path.match(/^\/calendars\/([^/]+)\/events\/watch$/)) && method === 'POST') {
        return { status: 200, data: { id: body.id, resourceId: `res-${decodeURIComponent(m[1])}`, expiration: String(Date.now() + 7 * 86_400_000) } };
      }
      if (path === '/channels/stop' && method === 'POST') return { status: 204, data: null };
      if ((m = path.match(/^\/calendars\/([^/]+)\/events$/))) {
        const c = calOf(decodeURIComponent(m[1]));
        if (!c) return { status: 404, data: null };
        if (method === 'POST') {
          if (body.id && c.events.has(body.id)) return { status: 409, data: { error: { message: 'duplicate' } } };
          const e = put(c, { ...body, id: body.id || `ev${nextId++}`, status: 'confirmed' });
          return { status: 200, data: e };
        }
        if (method === 'GET') {
          let items = [...c.events.values()];
          if (q.syncToken) {
            const since = Number(q.syncToken);
            if (!Number.isFinite(since) || since < 0) return { status: 410, data: null };
            items = items.filter((e) => e.seq > since);
          } else if (q.showDeleted !== 'true') items = items.filter((e) => e.status !== 'cancelled');
          if (q.timeMin || q.timeMax) {
            const t0 = q.timeMin ? Date.parse(q.timeMin) : -Infinity; const t1 = q.timeMax ? Date.parse(q.timeMax) : Infinity;
            const ms = (d?: { date?: string; dateTime?: string }) => (d?.dateTime ? Date.parse(d.dateTime) : d?.date ? Date.parse(`${d.date}T00:00:00Z`) : 0);
            items = items.filter((e) => ms(e.end) > t0 && ms(e.start) < t1);
          }
          return { status: 200, data: { items: items.map(({ seq: _s, ...e }) => e), nextSyncToken: String(seq) } };
        }
      }
      if ((m = path.match(/^\/calendars\/([^/]+)\/events\/([^/]+)$/))) {
        const c = calOf(decodeURIComponent(m[1]));
        const id = decodeURIComponent(m[2]);
        const cur = c?.events.get(id);
        if (!c) return { status: 404, data: null };
        if (method === 'PUT') {
          if (!cur) return { status: 404, data: null };
          return { status: 200, data: put(c, { ...body, id, status: body.status || 'confirmed' }) };
        }
        if (method === 'PATCH') {
          if (!cur) return { status: 404, data: null };
          return { status: 200, data: put(c, { ...cur, ...body, id }) };
        }
        if (method === 'DELETE') {
          if (!cur || cur.status === 'cancelled') return { status: 410, data: null };
          put(c, { id, status: 'cancelled', extendedProperties: cur.extendedProperties });
          return { status: 204, data: null };
        }
        if (method === 'GET') return cur ? { status: 200, data: cur } : { status: 404, data: null };
      }
      return { status: 400, data: { error: `fake: ${method} ${path}` } };
    },
  };
  return google;
}
export type FakeGoogle = ReturnType<typeof fakeGoogle>;
