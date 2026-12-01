// Notes: several 24-hour notes per person (profiles/{uid}/notes), and the talk about each one
// inside a chat (rooms/{roomId}/noteThreads/{noteId}: seen by, one reaction each, replies).
import {
  arrayUnion, collection, deleteDoc, deleteField, doc, limit, onSnapshot, orderBy, query, serverTimestamp,
  setDoc, Timestamp, where, writeBatch,
} from 'firebase/firestore';
import { useEffect, useState } from 'preact/hooks';
import { db } from '../firebase';
import { liveNotes, type PostedNote } from '../lib/notes';
import { NOTE_MS } from '../lib/profile';

const newId = () => doc(collection(db, 'profiles', 'x', 'notes')).id;

function toNote(uid: string, id: string, d: any): PostedNote {
  const at = d.at && typeof d.at.toMillis === 'function' ? d.at.toMillis() : null;
  const exp = d.expiresAt && typeof d.expiresAt.toMillis === 'function' ? d.expiresAt.toMillis() : Date.now() + NOTE_MS;
  // Live for 24 h from when it was posted (the server's time), whatever the phone's clock said.
  return { id, uid, text: String(d.text || ''), emoji: String(d.emoji || ''), atMs: at, expiresMs: at != null ? at + NOTE_MS : exp };
}

/** Post a note (24 hours). It's also kept as profiles/{uid}.note, the latest, for older app versions. */
export async function postNote(uid: string, text: string, emoji: string): Promise<string> {
  const id = newId();
  const t = text.trim().slice(0, 60);
  const b = writeBatch(db);
  b.set(doc(db, 'profiles', uid, 'notes', id), { text: t, emoji, at: serverTimestamp(), expiresAt: Timestamp.fromMillis(Date.now() + NOTE_MS) });
  b.update(doc(db, 'profiles', uid), { note: { text: t, emoji, at: serverTimestamp() }, updatedAt: serverTimestamp() });
  await b.commit();
  return id;
}

/** Take a note down now. When it was the newest, the profile's copy goes too. */
export async function removeNote(uid: string, noteId: string, wasNewest: boolean) {
  const b = writeBatch(db);
  b.delete(doc(db, 'profiles', uid, 'notes', noteId));
  if (wasNewest) b.update(doc(db, 'profiles', uid), { note: null, updatedAt: serverTimestamp() });
  await b.commit();
}

// One listener per person, shared by every screen that shows their notes.
type Entry = { value: PostedNote[] | undefined; subs: Set<(n: PostedNote[]) => void>; stop?: () => void };
const cache = new Map<string, Entry>();

export function watchNotes(uid: string, cb: (n: PostedNote[]) => void): () => void {
  let e = cache.get(uid);
  if (!e) {
    const entry: Entry = { value: undefined, subs: new Set() };
    e = entry;
    cache.set(uid, entry);
    const q = query(collection(db, 'profiles', uid, 'notes'), where('expiresAt', '>', Timestamp.fromMillis(Date.now() - NOTE_MS)), orderBy('expiresAt', 'desc'), limit(10));
    entry.stop = onSnapshot(q, (s) => {
      entry.value = s.docs.map((d) => toNote(uid, d.id, d.data({ serverTimestamps: 'estimate' })));
      entry.subs.forEach((f) => f(entry.value!));
    }, () => { entry.value = []; entry.subs.forEach((f) => f([])); });
  }
  e.subs.add(cb);
  if (e.value !== undefined) cb(e.value);
  const entry = e;
  return () => {
    entry.subs.delete(cb);
    if (!entry.subs.size) setTimeout(() => { if (!entry.subs.size && cache.get(uid) === entry) { entry.stop?.(); cache.delete(uid); } }, 30_000);
  };
}

/** Live notes of one person, newest first (re-checked every minute so expired ones drop off). */
export function useNotes(uid: string | null | undefined): PostedNote[] {
  const [all, setAll] = useState<PostedNote[]>([]);
  const [now, setNow] = useState(Date.now());
  useEffect(() => (uid ? watchNotes(uid, setAll) : (setAll([]), undefined)), [uid]);
  useEffect(() => { const iv = setInterval(() => setNow(Date.now()), 60_000); return () => clearInterval(iv); }, []);
  return liveNotes(all, now);
}

// ---------------------------------------------------------------- threads (inside a chat)

export interface NoteThread { owner: string; seenBy: string[]; rx: Record<string, string> }
export interface NoteReply { id: string; uid: string; text: string; atMs: number | null }

const threadRef = (roomId: string, noteId: string) => doc(db, 'rooms', roomId, 'noteThreads', noteId);

export function watchThread(roomId: string, noteId: string, cb: (t: NoteThread | null) => void) {
  return onSnapshot(threadRef(roomId, noteId), (s) => {
    const d = s.data();
    cb(d ? { owner: String(d.owner || ''), seenBy: Array.isArray(d.seenBy) ? d.seenBy : [], rx: d.rx && typeof d.rx === 'object' ? d.rx : {} } : null);
  }, () => cb(null));
}

export function useThread(roomId: string, noteId: string | null | undefined): NoteThread | null | undefined {
  const [t, setT] = useState<NoteThread | null | undefined>(undefined);
  useEffect(() => { setT(undefined); return noteId ? watchThread(roomId, noteId, setT) : undefined; }, [roomId, noteId]);
  return t;
}

/**
 * Every thread write is a merge: whichever of "seen", "react" or "reply" comes first creates the
 * thread (ending with the note), and the others just add to it, so two at once can't clash.
 */
async function threadBase(note: PostedNote, me: string) {
  return { owner: note.uid, expiresAt: await expiryOf(note), seenBy: arrayUnion(me) };
}

/** I opened this note (theirs or mine): "seen by" and the unseen dot. */
export async function markSeen(roomId: string, note: PostedNote, me: string, thread: NoteThread | null) {
  if (thread?.seenBy.includes(me)) return;
  await setDoc(threadRef(roomId, note.id), await threadBase(note, me), { merge: true });
}

/** One reaction each; null takes mine off. */
export async function reactToNote(roomId: string, note: PostedNote, me: string, emoji: string | null, _thread: NoteThread | null) {
  if (!emoji && !_thread) return;
  await setDoc(threadRef(roomId, note.id), { ...(await threadBase(note, me)), rx: { [me]: emoji ?? deleteField() } }, { merge: true });
}

export async function replyToNote(roomId: string, note: PostedNote, me: string, raw: string, _thread: NoteThread | null) {
  const text = raw.trim().slice(0, 500);
  if (!text) return;
  const base = await threadBase(note, me);
  const b = writeBatch(db);
  b.set(threadRef(roomId, note.id), base, { merge: true });
  b.set(doc(collection(db, 'rooms', roomId, 'noteThreads', note.id, 'noteReplies')), { uid: me, text, at: serverTimestamp(), expiresAt: base.expiresAt });
  await b.commit();
}

export function watchReplies(roomId: string, noteId: string, cb: (r: NoteReply[]) => void) {
  return onSnapshot(query(collection(db, 'rooms', roomId, 'noteThreads', noteId, 'noteReplies'), orderBy('at'), limit(200)), (s) => {
    cb(s.docs.map((d) => {
      const x = d.data({ serverTimestamps: 'estimate' });
      return { id: d.id, uid: String(x.uid || ''), text: String(x.text || ''), atMs: x.at && typeof x.at.toMillis === 'function' ? x.at.toMillis() : null };
    }));
  }, () => cb([]));
}

export const deleteReply = (roomId: string, noteId: string, replyId: string) =>
  deleteDoc(doc(db, 'rooms', roomId, 'noteThreads', noteId, 'noteReplies', replyId));

// The note's stored expiresAt (threads and replies must match it exactly), read once per note.
const stored = new Map<string, Timestamp>();
import { getDoc } from 'firebase/firestore';
async function expiryOf(note: PostedNote): Promise<Timestamp> {
  const hit = stored.get(note.id);
  if (hit) return hit;
  const s = await getDoc(doc(db, 'profiles', note.uid, 'notes', note.id));
  const t = s.data()?.expiresAt;
  if (!t) throw new Error('That note has ended.');
  stored.set(note.id, t);
  return t;
}
