// Planner, part two: lists (groceries, packing, gift ideas…), my birthday, the calendar
// subscription link, plan photos and plan memories.
import {
  collection, deleteDoc, deleteField, doc, getDoc, onSnapshot, serverTimestamp, setDoc, updateDoc,
  type DocumentData,
} from 'firebase/firestore';
import { ref, uploadBytes } from 'firebase/storage';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { db, storage } from '../firebase';
import { compressImage } from '../lib/image';
import type { Birthday } from '../lib/planextra';
import { validBirthday } from '../lib/planextra';
import { patchPlan, type Scope } from './planner';

// ---------------------------------------------------------------- lists

export interface ListItem { id: string; text: string; done: boolean; by: string; doneBy: string | null; order: number }
export interface PlanList {
  id: string;
  /** null = my own list. */
  roomId: string | null;
  title: string;
  emoji: string;
  createdBy: string;
  items: ListItem[];
}

const listCol = (s: Scope) => (s.roomId ? collection(db, 'rooms', s.roomId, 'lists') : collection(db, 'users', s.uid, 'lists'));
export const LIST_MAX_ITEMS = 300;
export const LIST_IDEAS: { emoji: string; title: string }[] = [
  { emoji: '🛒', title: 'Groceries' }, { emoji: '🧳', title: 'Packing' }, { emoji: '🎁', title: 'Gift ideas' },
  { emoji: '🍜', title: 'Places to eat' }, { emoji: '💡', title: 'Date ideas' },
];

export function toList(id: string, roomId: string | null, d: DocumentData): PlanList {
  const items = d.items && typeof d.items === 'object' ? Object.entries(d.items as Record<string, any>) : [];
  return {
    id, roomId,
    title: typeof d.title === 'string' ? d.title : 'List', emoji: typeof d.emoji === 'string' ? d.emoji : '',
    createdBy: typeof d.createdBy === 'string' ? d.createdBy : '',
    items: items
      .filter(([, v]) => v && typeof v.text === 'string')
      .map(([k, v]) => ({ id: k, text: v.text, done: v.done === true, by: String(v.by || ''), doneBy: typeof v.doneBy === 'string' ? v.doneBy : null, order: typeof v.order === 'number' ? v.order : 0 }))
      .sort((a, b) => a.order - b.order),
  };
}

export function watchLists(s: Scope, cb: (l: PlanList[]) => void, onError?: (e: Error) => void) {
  return onSnapshot(listCol(s), (q) => cb(q.docs.map((d) => toList(d.id, s.roomId, d.data()))), onError);
}

/** Lists from my own planner and the given chats, live while `on`. */
export function useLists(uid: string, roomIds: string[], on: boolean, personal = true): { lists: PlanList[]; ready: boolean } {
  const [by, setBy] = useState<Record<string, PlanList[]>>({});
  const key = roomIds.join(',');
  useEffect(() => {
    if (!on) return;
    const scopes: Scope[] = [...(personal ? [{ uid, roomId: null } as Scope] : []), ...roomIds.map((r) => ({ uid, roomId: r }))];
    const offs = scopes.map((s) => {
      const k = s.roomId || '_me';
      return watchLists(s, (l) => setBy((cur) => ({ ...cur, [k]: l })), () => setBy((cur) => ({ ...cur, [k]: cur[k] || [] })));
    });
    return () => offs.forEach((o) => o());
  }, [uid, key, on, personal]);
  return useMemo(() => {
    const keys = [...(personal ? ['_me'] : []), ...roomIds];
    return { lists: keys.flatMap((k) => by[k] || []), ready: keys.every((k) => by[k]) };
  }, [by, key, personal]);
}

const itemId = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

export async function createList(s: Scope, title: string, emoji: string, firstItems: string[] = []): Promise<string> {
  const r = doc(listCol(s));
  const items: Record<string, unknown> = {};
  firstItems.slice(0, 50).forEach((t, i) => { items[itemId()] = { text: t.slice(0, 200), done: false, by: s.uid, doneBy: null, order: Date.now() + i }; });
  await setDoc(r, {
    title: title.trim().slice(0, 60) || 'List', emoji: emoji.slice(0, 16), createdBy: s.uid, createdAt: serverTimestamp(),
    items, updatedAt: serverTimestamp(), updatedBy: s.uid,
  });
  return r.id;
}

const touch = (s: Scope) => ({ updatedAt: serverTimestamp(), updatedBy: s.uid });

export const renameList = (s: Scope, id: string, title: string, emoji: string) =>
  updateDoc(doc(listCol(s), id), { title: title.trim().slice(0, 60) || 'List', emoji: emoji.slice(0, 16), ...touch(s) });

export const deleteList = (s: Scope, id: string) => deleteDoc(doc(listCol(s), id));

/** Each item is its own field, so two people ticking at once never overwrite each other. */
export function addItem(s: Scope, list: PlanList, text: string) {
  const t = text.trim().slice(0, 200);
  if (!t) return Promise.resolve();
  if (list.items.length >= LIST_MAX_ITEMS) return Promise.reject(new Error(`A list holds up to ${LIST_MAX_ITEMS} things.`));
  return updateDoc(doc(listCol(s), list.id), { [`items.${itemId()}`]: { text: t, done: false, by: s.uid, doneBy: null, order: Date.now() }, ...touch(s) });
}

export const tickItem = (s: Scope, listId: string, item: ListItem, done: boolean) =>
  updateDoc(doc(listCol(s), listId), { [`items.${item.id}.done`]: done, [`items.${item.id}.doneBy`]: done ? s.uid : null, ...touch(s) });

export const removeItem = (s: Scope, listId: string, id: string) =>
  updateDoc(doc(listCol(s), listId), { [`items.${id}`]: deleteField(), ...touch(s) });

export function clearDone(s: Scope, list: PlanList) {
  const done = list.items.filter((i) => i.done);
  if (!done.length) return Promise.resolve();
  const patch: Record<string, unknown> = { ...touch(s) };
  done.forEach((i) => { patch[`items.${i.id}`] = deleteField(); });
  return updateDoc(doc(listCol(s), list.id), patch);
}

// ---------------------------------------------------------------- my birthday

export interface MyBirthday extends Birthday { share: boolean }

/** Mine (private, with the year) from users/{me}; shared (day and month only) on my profile when I choose. */
export async function getMyBirthday(uid: string): Promise<MyBirthday | null> {
  const b = (await getDoc(doc(db, 'users', uid))).data()?.birthday;
  return validBirthday(b) ? { m: b.m, d: b.d, y: typeof b.y === 'number' ? b.y : null, share: (b as any).share === true } : null;
}

export async function setMyBirthday(uid: string, b: MyBirthday | null) {
  if (!b) {
    await setDoc(doc(db, 'users', uid), { birthday: deleteField() }, { merge: true });
    await updateDoc(doc(db, 'profiles', uid), { birthday: deleteField(), updatedAt: serverTimestamp() }).catch(() => {});
    return;
  }
  await setDoc(doc(db, 'users', uid), { birthday: { m: b.m, d: b.d, y: b.y ?? null, share: b.share } }, { merge: true });
  await updateDoc(doc(db, 'profiles', uid), { birthday: b.share ? { m: b.m, d: b.d } : deleteField(), updatedAt: serverTimestamp() })
    .catch(() => { if (b.share) throw new Error('Set up your profile first, then share your birthday.'); });
}

// ---------------------------------------------------------------- calendar subscription

const feedRef = (uid: string) => doc(db, 'users', uid, 'private', 'feed');

export async function getFeedKey(uid: string): Promise<string | null> {
  const k = (await getDoc(feedRef(uid))).data()?.key;
  return typeof k === 'string' ? k : null;
}

/** A new secret link (the old one stops working). */
export async function resetFeedKey(uid: string): Promise<string> {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const key = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  await setDoc(feedRef(uid), { key, createdAt: serverTimestamp() });
  return key;
}

export const turnOffFeed = (uid: string) => deleteDoc(feedRef(uid));

/** https://…/feed/{uid}/{key}.ics — the site serves it from the plannerFeed function. */
export const feedUrl = (origin: string, uid: string, key: string) => `${origin.replace(/\/$/, '')}/feed/${uid}/${key}.ics`;
export const webcalUrl = (https: string) => https.replace(/^https?:/, 'webcal:');

// ---------------------------------------------------------------- plan photos

/** A photo or ticket for a shared plan (stored with the chat's photos). */
export async function attachPlanPhoto(s: Scope & { roomId: string }, planId: string, file: File): Promise<string> {
  const { blob } = await compressImage(file, 1600);
  const path = `rooms/${s.roomId}/photos/${s.uid}/plan-${planId.slice(0, 40)}-${Date.now().toString(36)}.jpg`;
  await uploadBytes(ref(storage, path), blob, { contentType: 'image/jpeg', cacheControl: 'private, max-age=31536000' });
  await patchPlan(s, planId, { photoPath: path });
  return path;
}
