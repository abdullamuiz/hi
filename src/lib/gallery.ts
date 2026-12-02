// The 🖼 Media gallery: which messages count as media, and grouping them by month.
import type { Message } from '../types';
import { isExpired } from './disappear';

export type MediaFilter = 'all' | 'photos' | 'videos';

const atMs = (m: Pick<Message, 'createdAt'>) => (m.createdAt ? m.createdAt.toMillis() : Date.now());

/** Photos and videos I can open: not deleted, not hidden for me, not expired, not view-once. */
export function galleryItems(msgs: Message[], me: string, filter: MediaFilter = 'all', now = Date.now()): Message[] {
  return msgs
    .filter((m) => !m.deleted && !(m.hiddenFor || []).includes(me) && !isExpired(m, now))
    .filter((m) => (m.kind === 'photo' && !!m.photo?.path && !m.viewLimit) || (m.kind === 'video' && !!m.video?.path))
    .filter((m) => filter === 'all' || (filter === 'photos' ? m.kind === 'photo' : m.kind === 'video'))
    .sort((a, b) => atMs(b) - atMs(a));
}

/** Newest month first: "December 2026", or "This month". */
export function byMonth(items: Message[], now = Date.now()): { key: string; label: string; items: Message[] }[] {
  const out: { key: string; label: string; items: Message[] }[] = [];
  const nowD = new Date(now);
  for (const m of items) {
    const d = new Date(atMs(m));
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    let g = out[out.length - 1];
    if (!g || g.key !== key) {
      const same = d.getFullYear() === nowD.getFullYear() && d.getMonth() === nowD.getMonth();
      const label = same ? 'This month' : d.toLocaleDateString(undefined, { month: 'long', ...(d.getFullYear() === nowD.getFullYear() ? {} : { year: 'numeric' }) });
      g = { key, label, items: [] };
      out.push(g);
    }
    g.items.push(m);
  }
  return out;
}
