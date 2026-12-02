// Pages of photos and videos across a chat's tabs, newest first (one-off reads, no listener).
import { collection, getDocs, limit, orderBy, query, startAfter, where, type QueryDocumentSnapshot } from 'firebase/firestore';
import { db } from '../firebase';
import type { Message } from '../types';

export interface GalleryCursor { [tabId: string]: QueryDocumentSnapshot | null | 'end' }

export async function loadMediaPage(roomId: string, tabIds: string[], cursor: GalleryCursor, per = 40): Promise<{ msgs: Message[]; cursor: GalleryCursor; more: boolean }> {
  const next: GalleryCursor = { ...cursor };
  const msgs: Message[] = [];
  await Promise.all(tabIds.map(async (tabId) => {
    const c = cursor[tabId];
    if (c === 'end') return;
    const base = query(collection(db, 'rooms', roomId, 'tabs', tabId, 'messages'),
      where('kind', 'in', ['photo', 'video']), orderBy('createdAt', 'desc'));
    const s = await getDocs(c ? query(base, startAfter(c), limit(per)) : query(base, limit(per)));
    s.docs.forEach((d) => msgs.push({ id: d.id, tabId, text: '', ...(d.data() as any) }));
    next[tabId] = s.docs.length < per ? 'end' : s.docs[s.docs.length - 1];
  }));
  return { msgs, cursor: next, more: tabIds.some((t) => next[t] !== 'end') };
}
