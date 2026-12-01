// Google Calendar: the Cloud Functions (sign-in, sync triggers, webhook, planner callables).
// Nothing here runs unless someone connects Google Calendar; deploys don't need the client secret.
import { randomBytes } from 'node:crypto';
import { getFirestore } from 'firebase-admin/firestore';
import { onDocumentWritten } from 'firebase-functions/v2/firestore';
import { HttpsError, onCall, onRequest } from 'firebase-functions/v2/https';
import { logger } from 'firebase-functions';
import { APP_URL, HOOK_PATH, REDIRECT_PATH, authUrl, okReturn, type SyncPlan } from './gcal.js';
import { fakeGoogle, GoogleError, realGoogle, secretReader, type Google } from './gcalApi.js';
import { busyFor, calendarsOf, connect, disconnect, eventsFor, planChangedFor, pushPlan, syncFromGoogle, watch, type UserRec } from './gcalSync.js';
import { firestoreStore as store, toSyncPlan } from './gcalStore.js';

/** The OAuth web client Firebase Auth uses for Google sign-in (public; the secret is not). */
export const CLIENT_ID = process.env.GCAL_CLIENT_ID || '760909245589-57rgu02i6v0gkdrojvs5gf85ldvs4ge2.apps.googleusercontent.com';
const OPTS = { region: 'us-central1', maxInstances: 3, memory: '256MiB' as const };
const emulator = () => process.env.FUNCTIONS_EMULATOR === 'true';
/** In the emulator with no secret: a pretend Google, so the whole flow can be tried locally. */
const fake = () => emulator() && !process.env.GOOGLE_OAUTH_CLIENT_SECRET;

let fakeInstance: Google | null = null;
let realInstance: Google | null = null;
const readSecret = secretReader();
function google(): Google {
  if (fake()) return (fakeInstance ||= fakeGoogle());
  return (realInstance ||= realGoogle(CLIENT_ID, readSecret));
}
const project = () => process.env.GCLOUD_PROJECT || 'hi-dropchat';
const redirectUri = () => (fake() ? `http://127.0.0.1:5001/${project()}/us-central1/gcalCallback` : `${APP_URL}${REDIRECT_PATH}`);
const hookUrl = () => (fake() ? null : `${APP_URL}${HOOK_PATH}`);

function friendly(e: unknown): HttpsError {
  if (e instanceof HttpsError) return e;
  if (e instanceof GoogleError && e.reason === 'secret_missing') return new HttpsError('failed-precondition', 'Google Calendar isn’t set up on the server yet.');
  logger.warn('gcal error', { error: String(e) });
  return new HttpsError('unavailable', 'Google Calendar didn’t answer. Try again in a moment.');
}
const authed = (uid: string | undefined) => { if (!uid) throw new HttpsError('unauthenticated', 'Sign in first.'); return uid; };
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Step 1 of connecting: a Google sign-in link that comes back to /gcal/callback. */
export const gcalStart = onCall(OPTS, async (req) => {
  const uid = authed(req.auth?.uid);
  const origin = okReturn(req.data?.origin, emulator()) || APP_URL;
  const tz = typeof req.data?.tz === 'string' && req.data.tz.length < 64 ? req.data.tz : 'UTC';
  // Not set up on the server yet (no client secret): say so before sending anyone to Google.
  if (!fake()) {
    try { await readSecret(); } catch (e) { logger.warn('gcal secret not readable', { error: String(e) }); throw new HttpsError('failed-precondition', 'Google Calendar isn’t set up on the server yet.'); }
  }
  const nonce = randomBytes(18).toString('hex');
  await getFirestore().doc(`gcalStates/${nonce}`).set({ uid, origin, tz, atMs: Date.now() });
  if (fake()) return { url: `${redirectUri()}?code=fake&state=${nonce}` };
  return { url: authUrl(CLIENT_ID, redirectUri(), nonce) };
});

/** Step 2: Google sends the person back here with a one-time code. */
export const gcalCallback = onRequest({ ...OPTS, timeoutSeconds: 120 }, async (req, res) => {
  const state = typeof req.query.state === 'string' ? req.query.state : '';
  const code = typeof req.query.code === 'string' ? req.query.code : '';
  const db = getFirestore();
  const st = /^[a-f0-9]{36}$/.test(state) ? await db.doc(`gcalStates/${state}`).get() : null;
  const s = st?.data();
  if (st?.exists) await st.ref.delete();
  if (!s || Date.now() - s.atMs > 10 * 60_000) { res.status(400).send('This link has expired. Go back to Hi and try again.'); return; }
  const back = (result: string) => res.redirect(302, `${s.origin}/?planner=settings&gcal=${result}`);
  if (!code) { back(req.query.error === 'access_denied' ? 'cancelled' : 'error'); return; }
  try {
    const g = google();
    const tokens = await g.exchange(code, redirectUri());
    await connect(g, store, s.uid, tokens, s.tz, hookUrl());
    back('connected');
  } catch (e) {
    logger.warn('gcal connect failed', { error: String(e) });
    await store.setState(s.uid, { error: e instanceof GoogleError && e.reason === 'secret_missing' ? 'Google Calendar isn’t set up on the server yet.' : 'Connecting didn’t work. Try again.' }).catch(() => {});
    back('error');
  }
});

export const gcalDisconnect = onCall({ ...OPTS, timeoutSeconds: 60 }, async (req) => {
  const uid = authed(req.auth?.uid);
  try { await disconnect(google(), store, uid, req.data?.deleteCalendar === true); return { ok: true }; } catch (e) { throw friendly(e); }
});

export const gcalCalendars = onCall(OPTS, async (req) => {
  const uid = authed(req.auth?.uid);
  try { return { calendars: await calendarsOf(google(), store, uid) }; } catch (e) { throw friendly(e); }
});

/** My Google events for the planner (private: only ever my own). */
export const gcalEvents = onCall({ ...OPTS, timeoutSeconds: 30 }, async (req) => {
  const uid = authed(req.auth?.uid);
  const from = num(req.data?.from);
  const to = num(req.data?.to);
  if (from == null || to == null || to <= from || to - from > 130 * 86_400_000) throw new HttpsError('invalid-argument', 'Bad range.');
  try { return { events: await eventsFor(google(), store, uid, from, to) }; } catch (e) { throw friendly(e); }
});

/**
 * Find a time: busy ranges (start/end only) for me and the other person in a chat. Theirs only
 * if they're connected and allow it, and only for someone I share that chat with.
 */
export const gcalBusy = onCall({ ...OPTS, timeoutSeconds: 30 }, async (req) => {
  const uid = authed(req.auth?.uid);
  const roomId = typeof req.data?.roomId === 'string' ? req.data.roomId : '';
  const from = num(req.data?.from);
  const to = num(req.data?.to);
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(roomId) || from == null || to == null || to <= from || to - from > 15 * 86_400_000) throw new HttpsError('invalid-argument', 'Bad request.');
  const room = (await getFirestore().doc(`rooms/${roomId}`).get()).data();
  if (!room || !(room.members || []).includes(uid)) throw new HttpsError('permission-denied', 'Not your chat.');
  const partner: string | undefined = (room.members || []).find((m: string) => m !== uid);
  const g = google();
  try {
    const mine = (await store.getPrefs(uid))?.connected ? await busyFor(g, store, uid, from, to) : null;
    const pp = partner ? await store.getPrefs(partner) : null;
    const theirs = partner && pp?.connected && pp.shareBusy !== false ? await busyFor(g, store, partner, from, to).catch(() => null) : null;
    return { mine, theirs };
  } catch (e) { throw friendly(e); }
});

/** Google says the Hi calendar changed: pull the changes. */
export const gcalWebhook = onRequest({ ...OPTS, timeoutSeconds: 60 }, async (req, res) => {
  const token = String(req.get('X-Goog-Channel-Token') || '');
  const channel = String(req.get('X-Goog-Channel-ID') || '');
  const uid = token.split('.')[0];
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) { res.status(404).end(); return; }
  const rec = await store.getUser(uid);
  if (!rec || rec.channelToken !== token || rec.channelId !== channel) { res.status(404).end(); return; }
  if (req.get('X-Goog-Resource-State') !== 'sync') {
    try { await syncFromGoogle(google(), store, uid); } catch (e) { logger.warn('gcal webhook sync failed', { error: String(e) }); }
  }
  res.status(200).end();
});

/** Hi → Google: a personal plan changed. */
export const gcalPersonalPlan = onDocumentWritten({ ...OPTS, document: 'users/{uid}/plans/{planId}' }, async (event) => {
  const { uid, planId } = event.params;
  const before = event.data?.before?.exists ? toSyncPlan(planId, null, event.data.before.data()!) : null;
  const after = event.data?.after?.exists ? toSyncPlan(planId, null, event.data.after.data()!) : null;
  if (!planChangedFor(before, after, uid)) return;
  await pushPlan(google(), store, uid, { roomId: null, id: planId }, after).catch((e) => logger.warn('gcal push failed', { error: String(e) }));
});

/** Hi → Google: a shared plan changed (each connected person in the chat gets their copy). */
export const gcalSharedPlan = onDocumentWritten({ ...OPTS, document: 'rooms/{roomId}/plans/{planId}' }, async (event) => {
  const { roomId, planId } = event.params;
  const before = event.data?.before?.exists ? toSyncPlan(planId, roomId, event.data.before.data()!) : null;
  const after = event.data?.after?.exists ? toSyncPlan(planId, roomId, event.data.after.data()!) : null;
  const room = (await getFirestore().doc(`rooms/${roomId}`).get()).data();
  const members: string[] = room?.members || [];
  for (const uid of members) {
    if (!planChangedFor(before, after, uid)) continue;
    await pushPlan(google(), store, uid, { roomId, id: planId }, after).catch((e) => logger.warn('gcal push failed', { error: String(e) }));
  }
});

/**
 * Every 15 minutes (from plannerSummary): pull changes for anyone not synced lately (in case a
 * webhook was missed) and renew push channels before they run out.
 */
export async function gcalMaintenance(now = Date.now()) {
  const db = getFirestore();
  const stale = await db.collection('gcalUsers').where('lastSyncMs', '<', now - 14 * 60_000).limit(50).get();
  const g = google();
  for (const d of stale.docs) {
    try { await syncFromGoogle(g, store, d.id, now); } catch (e) { logger.warn('gcal poll failed', { error: String(e) }); }
  }
  const hook = hookUrl();
  if (!hook) return;
  const expiring = await db.collection('gcalUsers').where('watchExp', '<', now + 2 * 86_400_000).limit(50).get();
  for (const d of expiring.docs) {
    if (!(d.data() as UserRec).hiCalendarId) continue;
    await watch(g, store, d.id, hook, now).catch(async (e) => {
      logger.info('gcal watch not available; polling instead', { error: String(e) });
      await store.patchUser(d.id, { watchExp: now + 7 * 86_400_000 });
    });
  }
}

/** Account deletion: forget Google access too. */
export async function gcalForget(uid: string) {
  if (!(await store.getUser(uid))) return;
  await disconnect(google(), store, uid, false).catch(() => store.deleteUser(uid));
}

export type { SyncPlan };
