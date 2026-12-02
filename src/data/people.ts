// @usernames, "find me" and chat requests.
import {
  collection, deleteDoc, deleteField, doc, getDoc, getDocs, limit, onSnapshot, orderBy, query, runTransaction,
  serverTimestamp, setDoc, updateDoc, where, writeBatch,
} from 'firebase/firestore';
import type { User } from 'firebase/auth';
import { db } from '../firebase';
import { dayKey, normaliseUsername, REQUESTS_PER_DAY, requestId, searchPrefix, suggestUsername, usernameAlt, validUsername } from '../lib/notes';
import { createRoom, joinByCode, removeRoom } from './rooms';

const nameRef = (n: string) => doc(db, 'usernames', n);
const profileRef = (uid: string) => doc(db, 'profiles', uid);

/** Free, or already mine. */
export async function usernameFree(name: string, me: string): Promise<boolean> {
  if (!validUsername(name)) return false;
  const s = await getDoc(nameRef(name));
  return !s.exists() || s.data()?.uid === me;
}

/** Claim `name` (and release `old`), in one transaction with my profile. */
export async function claimUsername(user: User, name: string, old: string | null, profileName: string | null) {
  if (!validUsername(name)) throw new Error('Use 3–20 letters, numbers, dots or underscores.');
  await runTransaction(db, async (tx) => {
    const s = await tx.get(nameRef(name));
    if (s.exists() && s.data()?.uid !== user.uid) throw new Error(`@${name} is taken.`);
    const p = await tx.get(profileRef(user.uid));
    const base: Record<string, unknown> = { username: name, updatedAt: serverTimestamp() };
    if (!p.exists()) {
      const n = (profileName || user.displayName || 'Friend').trim().slice(0, 40) || 'Friend';
      Object.assign(base, { name: n, nameLower: n.toLowerCase(), findable: true });
    } else {
      if (p.data()?.findable === undefined) base.findable = true;
      // Older profiles: add the lowercase name so name search finds them too.
      const n = p.data()?.name;
      if (typeof n === 'string' && n && p.data()?.nameLower === undefined) base.nameLower = n.toLowerCase();
    }
    if (!s.exists()) tx.set(nameRef(name), { uid: user.uid });
    tx.set(profileRef(user.uid), base, { merge: true });
    if (old && old !== name) tx.delete(nameRef(old));
  });
}

/**
 * Everyone gets an @username, picked from their Google e-mail (before the @) the first time
 * the app opens after this update. Quietly tries name, name2 … name9, then a random number.
 */
export async function ensureUsername(user: User, current: string | null | undefined, profileName: string | null) {
  if (current) return current;
  const base = suggestUsername(user.email || user.displayName || 'hi');
  const tries = [base, ...[2, 3, 4, 5, 6, 7, 8, 9].map((n) => usernameAlt(base, n)), usernameAlt(base, 100 + Math.floor(Math.random() * 9000))];
  for (const t of tries) {
    try { await claimUsername(user, t, null, profileName); return t; } catch (e: any) { if (!/taken/.test(String(e?.message))) throw e; }
  }
  return null;
}

export const setFindable = (uid: string, on: boolean) => updateDoc(profileRef(uid), { findable: on, updatedAt: serverTimestamp() });

export interface Person { uid: string; name: string; photo: string | null; username: string; note: string }

function toPerson(id: string, d: any): Person {
  const n = d.note;
  return { uid: id, name: String(d.name || ''), photo: typeof d.photo === 'string' ? d.photo : null, username: String(d.username || ''), note: n ? [n.emoji, n.text].filter(Boolean).join(' ') : '' };
}

/** People who let others find them, by @username prefix and by name prefix. */
export async function searchPeople(raw: string, me: string): Promise<Person[]> {
  const q = raw.trim();
  if (q.replace(/^@/, '').length < 2) return [];
  const out = new Map<string, Person>();
  const u = searchPrefix(q);
  const profiles = collection(db, 'profiles');
  const jobs = [];
  if (u.length >= 2) jobs.push(getDocs(query(profiles, where('findable', '==', true), where('username', '>=', u), where('username', '<', u + ''), orderBy('username'), limit(10))));
  if (!q.startsWith('@')) {
    const n = q.toLowerCase();
    jobs.push(getDocs(query(profiles, where('findable', '==', true), where('nameLower', '>=', n), where('nameLower', '<', n + ''), orderBy('nameLower'), limit(10))));
  }
  for (const s of await Promise.all(jobs)) s.docs.forEach((d) => { if (d.id !== me && d.data().username) out.set(d.id, toPerson(d.id, d.data())); });
  return [...out.values()].slice(0, 15);
}

// ---------------------------------------------------------------- chat requests

export interface ChatRequest { id: string; from: string; to: string; fromName: string; roomId: string; code: string; atMs: number | null }

function toRequest(id: string, d: any): ChatRequest {
  return { id, from: d.from, to: d.to, fromName: String(d.fromName || ''), roomId: String(d.roomId || ''), code: String(d.code || ''), atMs: d.at?.toMillis?.() ?? null };
}

export function watchRequests(me: string, side: 'to' | 'from', cb: (r: ChatRequest[]) => void) {
  return onSnapshot(query(collection(db, 'chatRequests'), where(side, '==', me)), (s) => cb(s.docs.map((d) => toRequest(d.id, d.data()))), () => cb([]));
}

/** Ask to chat: a new room (link-code invite) plus the request, counted against today's limit. */
export async function sendChatRequest(user: User, to: string, myName: string) {
  const limRef = doc(db, 'requestLimits', user.uid);
  const lim = (await getDoc(limRef)).data();
  const today = dayKey(Date.now());
  const n = lim && lim.day === today ? lim.n + 1 : 1;
  if (n > REQUESTS_PER_DAY) throw new Error('That’s enough requests for today. Try again tomorrow.');
  const room = await createRoom(user);
  try {
    const b = writeBatch(db);
    b.set(limRef, { day: today, n });
    b.set(doc(db, 'chatRequests', requestId(user.uid, to)), {
      from: user.uid, to, fromName: (myName || 'Friend').slice(0, 40), roomId: room.id, code: room.code, at: serverTimestamp(),
    });
    b.set(doc(db, 'users', user.uid), { requestRooms: { [room.id]: to } }, { merge: true });
    await b.commit();
  } catch (e: any) {
    await removeRoom(room.id).catch(() => {});
    if (/permission/i.test(String(e?.code || e?.message))) throw new Error('You’ve already asked, or they can’t be asked right now.');
    throw e;
  }
}

export async function acceptRequest(r: ChatRequest, user: User) {
  await joinByCode(r.roomId, r.code, user);
  await deleteDoc(doc(db, 'chatRequests', r.id)).catch(() => {});
}

export const declineRequest = (r: ChatRequest) => deleteDoc(doc(db, 'chatRequests', r.id));

/** My request was answered: forget the room marker; if nobody joined (declined), remove the empty room. */
export async function settleRequestRoom(me: string, roomId: string, joined: boolean) {
  await setDoc(doc(db, 'users', me), { requestRooms: { [roomId]: deleteField() } }, { merge: true }).catch(() => {});
  if (!joined) await removeRoom(roomId).catch(() => {});
}

export const cancelRequest = async (me: string, r: ChatRequest) => {
  await deleteDoc(doc(db, 'chatRequests', r.id));
  await settleRequestRoom(me, r.roomId, false);
};

export { normaliseUsername };

/** users/{me}.requestRooms: rooms I made for chat requests. */
export function watchRequestRooms(me: string, cb: (ids: Set<string>) => void) {
  return onSnapshot(doc(db, 'users', me), (s) => cb(new Set(Object.keys(s.data()?.requestRooms || {}))), () => cb(new Set()));
}
