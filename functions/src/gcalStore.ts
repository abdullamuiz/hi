// The Firestore side of Google Calendar sync.
//   gcalUsers/{uid}        server only: tokens, the Hi calendar id, sync and watch state
//   gcalStates/{nonce}     server only: a sign-in in progress (10 minutes)
//   users/{uid}/gcal/state the person's view: connected?, which calendars, copy, share busy
import { FieldValue, getFirestore, Timestamp } from 'firebase-admin/firestore';
import { FOREVER, untilOf, type PlanPatch, type SyncPlan } from './gcal.js';
import type { Prefs, Store, UserRec } from './gcalSync.js';
import { nextRemindAt } from './recur.js';

const db = () => getFirestore();
const planRef = (roomId: string | null, uid: string, id: string) => db().doc(roomId ? `rooms/${roomId}/plans/${id}` : `users/${uid}/plans/${id}`);

export function toSyncPlan(id: string, roomId: string | null, d: Record<string, any>): SyncPlan {
  const ts = d.updatedAt;
  return {
    id, roomId, title: d.title, emoji: d.emoji, kind: d.kind, startMs: d.startMs, endMs: d.endMs ?? null, allDay: d.allDay === true,
    tz: d.tz, repeat: d.repeat ?? null, place: d.place, note: d.note, options: d.options, rsvp: d.rsvp, remind: d.remind ?? null,
    updatedAtMs: ts instanceof Timestamp ? ts.toMillis() : typeof ts?.toMillis === 'function' ? ts.toMillis() : undefined,
  };
}

async function firstName(uid: string, partner: string): Promise<string> {
  const nick = (await db().doc(`users/${uid}/contacts/${partner}`).get()).data()?.nickname;
  const prof = nick ? null : (await db().doc(`profiles/${partner}`).get()).data();
  return String(nick || prof?.name || '').split(/\s+/)[0];
}

export const firestoreStore: Store = {
  async getUser(uid) { return ((await db().doc(`gcalUsers/${uid}`).get()).data() as UserRec) || null; },
  async patchUser(uid, patch) { await db().doc(`gcalUsers/${uid}`).set(patch, { merge: true }); },
  async deleteUser(uid) { await db().doc(`gcalUsers/${uid}`).delete(); },
  async getPrefs(uid) { return ((await db().doc(`users/${uid}/gcal/state`).get()).data() as Prefs) || null; },
  async setState(uid, patch) { await db().doc(`users/${uid}/gcal/state`).set({ ...patch, updatedAt: FieldValue.serverTimestamp() }, { merge: true }); },
  async getPlan(roomId, uid, id) {
    if (roomId) {
      const room = (await db().doc(`rooms/${roomId}`).get()).data();
      if (!room || !(room.members || []).includes(uid)) return null;
    }
    const s = await planRef(roomId, uid, id).get();
    return s.exists ? toSyncPlan(s.id, roomId, s.data()!) : null;
  },
  async patchPlan(roomId, uid, id, p) {
    const ref = planRef(roomId, uid, id);
    const cur = (await ref.get()).data();
    if (!cur) return;
    const tz = typeof cur.tz === 'string' ? cur.tz : 'UTC';
    await ref.update({
      title: p.title || cur.title, startMs: Math.round(p.startMs), endMs: p.endMs == null ? null : Math.round(p.endMs), allDay: p.allDay,
      place: p.place, note: p.note, repeat: p.repeat,
      untilMs: untilOf(p), remindAtMs: nextRemindAt(p.startMs, p.repeat, cur.remind ?? null, Date.now(), tz),
      updatedAt: FieldValue.serverTimestamp(), updatedBy: uid,
    });
  },
  async rsvpOut(roomId, id, uid) {
    await planRef(roomId, uid, id).update({ [`rsvp.${uid}`]: 'out', updatedAt: FieldValue.serverTimestamp(), updatedBy: uid });
  },
  async deletePlan(uid, id) { await planRef(null, uid, id).delete(); },
  async createPlan(uid, p: PlanPatch, tz) {
    const ref = db().collection(`users/${uid}/plans`).doc();
    await ref.set({
      title: p.title, emoji: '', kind: 'plan', startMs: Math.round(p.startMs), endMs: p.endMs == null ? null : Math.round(p.endMs), allDay: p.allDay,
      tz, repeat: p.repeat, place: p.place, note: p.note, mediaItemId: null, rsvp: {}, remind: null, remindAtMs: null,
      untilMs: p.repeat ? FOREVER : untilOf(p), createdBy: uid, createdAt: FieldValue.serverTimestamp(), src: null, options: null, votes: {},
      updatedAt: FieldValue.serverTimestamp(), updatedBy: uid, big: false, photoPath: null, checklist: [], ratings: {},
    });
    return ref.id;
  },
  async partnerName(uid, roomId) {
    const room = (await db().doc(`rooms/${roomId}`).get()).data();
    const partner = (room?.members || []).find((m: string) => m !== uid);
    return partner ? (await firstName(uid, partner)) || undefined : undefined;
  },
  async upcomingPlans(uid, fromMs) {
    const out: SyncPlan[] = [];
    (await db().collection(`users/${uid}/plans`).where('untilMs', '>=', fromMs).get()).docs.forEach((d) => out.push(toSyncPlan(d.id, null, d.data())));
    const rooms = await db().collection('rooms').where('members', 'array-contains', uid).get();
    for (const r of rooms.docs) {
      if (r.data().left != null) continue;
      (await r.ref.collection('plans').where('untilMs', '>=', fromMs).get()).docs.forEach((d) => out.push(toSyncPlan(d.id, r.id, d.data())));
    }
    return out.slice(0, 400);
  },
};
