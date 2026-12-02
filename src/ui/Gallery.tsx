// 🖼 Media: every photo and video shared in this chat, newest first, grouped by month.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Message } from '../types';
import { closeOverlay, forgetOverlay, openOverlay } from '../lib/overlay';
import { byMonth, galleryItems, type MediaFilter } from '../lib/gallery';
import { loadMediaPage, type GalleryCursor } from '../data/gallery';
import { clock } from '../lib/video';
import { PhotoViewer, usePhoto } from './Bubbles';
import { BackIcon } from './icons';

interface Props {
  roomId: string;
  tabIds: string[];
  me: string;
  partnerName: string;
  self?: boolean;
  nameOf(uid: string): string;
  isPinned(id: string): boolean;
  onPin(m: Message): void;
  onJump(m: Message): void;
  onClose(): void;
}

export function MediaGallery({ roomId, tabIds, me, partnerName, self, nameOf, isPinned, onPin, onJump, onClose }: Props) {
  const [msgs, setMsgs] = useState<Message[]>([]);
  const [cursor, setCursor] = useState<GalleryCursor>({});
  const [more, setMore] = useState(true);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const [filter, setFilter] = useState<MediaFilter>('all');
  const [open, setOpen] = useState<string | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const end = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const close = () => closeRef.current();
    openOverlay(close);
    return () => forgetOverlay(close);
  }, []);
  const close = () => closeOverlay();

  const load = async () => {
    if (loading || !more) return;
    setLoading(true);
    try {
      const page = await loadMediaPage(roomId, tabIds, cursor);
      setMsgs((cur) => {
        const seen = new Set(cur.map((m) => `${m.tabId}/${m.id}`));
        return [...cur, ...page.msgs.filter((m) => !seen.has(`${m.tabId}/${m.id}`))];
      });
      setCursor(page.cursor);
      setMore(page.more);
    } catch (e: any) {
      setErr(e?.message || 'Couldn’t load photos and videos.');
      setMore(false);
    } finally { setLoading(false); }
  };
  useEffect(() => { void load(); }, []);
  // Load the next page when the end of the grid scrolls into view.
  useEffect(() => {
    const el = end.current;
    if (!el || !more) return;
    const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) void load(); }, { rootMargin: '400px' });
    io.observe(el);
    return () => io.disconnect();
  }, [more, loading, cursor]);

  const items = useMemo(() => galleryItems(msgs, me, filter), [msgs, me, filter]);
  const groups = useMemo(() => byMonth(items), [items]);
  const counts = useMemo(() => {
    const all = galleryItems(msgs, me);
    return { all: all.length, photos: all.filter((m) => m.kind === 'photo').length, videos: all.filter((m) => m.kind === 'video').length };
  }, [msgs, me]);

  return (
    <section class="media-panel gallery" aria-label="Photos and videos">
      <div class="media-top">
        <button type="button" class="back-btn" onClick={close} aria-label="Close"><BackIcon /></button>
        <div class="scrap-heading">
          <div class="scrap-h1">Media</div>
          <div class="scrap-h2">{self ? 'Photos and videos you saved' : `Photos and videos with ${partnerName}`}</div>
        </div>
      </div>
      <div class="media-body">
        <div class="segmented media-seg" role="tablist" aria-label="Show">
          {([['all', 'All'], ['photos', 'Photos'], ['videos', 'Videos']] as [MediaFilter, string][]).map(([k, label]) => (
            <button type="button" key={k} role="tab" aria-selected={filter === k} class={filter === k ? 'on' : ''} onClick={() => setFilter(k)}>
              {label}{counts[k] ? ` · ${counts[k]}${more ? '+' : ''}` : ''}
            </button>
          ))}
        </div>
        {err && <div class="err" role="alert">{err}</div>}
        {!loading && !more && !items.length && !err && (
          <div class="media-empty">{filter === 'videos' ? 'No videos yet.' : filter === 'photos' ? 'No photos yet.' : 'Photos and videos you share here will show up in one place.'}</div>
        )}
        {groups.map((g) => (
          <div class="gal-group" key={g.key}>
            <div class="gal-month">{g.label}</div>
            <div class="gal-grid">
              {g.items.map((m) => <Tile key={`${m.tabId}/${m.id}`} m={m} onOpen={() => setOpen(m.id)} />)}
            </div>
          </div>
        ))}
        <div ref={end} class="gal-end">{loading ? 'Loading…' : ''}</div>
      </div>
      {open && (
        <PhotoViewer
          photos={[...items].reverse()}
          startId={open}
          nameOf={nameOf}
          isPinned={isPinned}
          onPin={onPin}
          onJump={(m) => { setOpen(null); onJump(m); }}
          onClose={() => setOpen(null)}
        />
      )}
    </section>
  );
}

function Tile({ m, onOpen }: { m: Message; onOpen(): void }) {
  const video = m.kind === 'video';
  const path = video ? m.video?.posterPath : (m.photo?.thumbPath || m.photo?.path);
  const { url, broken } = usePhoto(path, video ? undefined : m.photo?.path);
  return (
    <button type="button" class={`gal-tile${video ? ' video' : ''}`} onClick={onOpen} aria-label={video ? `Video, ${clock(m.video!.durationMs)}` : (m.text ? `Photo: ${m.text}` : 'Photo')}>
      {url ? <img src={url} alt="" loading="lazy" decoding="async" onError={broken} /> : <span class="gal-blank" aria-hidden="true" />}
      {video && <span class="gal-len" aria-hidden="true">▶ {clock(m.video!.durationMs)}</span>}
    </button>
  );
}
