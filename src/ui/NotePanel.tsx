// Notes in a chat: a row in the top bar while either of you has a note (teal + NEW until you
// open it), which pulls down into a panel with one tab per live note, reactions and replies.
// Plus the "Your note" card at the top of Notes to self.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  markSeen, postNote, reactToNote, removeNote, replyToNote, useNotes, watchReplies, watchThread,
  type NoteReply, type NoteThread,
} from '../data/notes';
import { agoLabel, leftLabel, noteTabs, type NoteTab, type PostedNote } from '../lib/notes';
import { NOTE_EMOJI, NOTE_MAX, noteLabel } from '../lib/profile';
import { closeOverlay, forgetOverlay, openOverlay } from '../lib/overlay';

export const NOTE_REACTIONS = ['🔥', '😂', '❤️', '👀', '🙌', '😮'];

const label = (n: PostedNote) => noteLabel({ text: n.text, emoji: n.emoji, atMs: n.atMs });

/** Threads (seen by, reactions) for each of these notes in this chat. */
function useThreads(roomId: string, ids: string[]): Record<string, NoteThread | null> {
  const [out, setOut] = useState<Record<string, NoteThread | null>>({});
  const key = ids.join(',');
  useEffect(() => {
    const offs = ids.map((id) => watchThread(roomId, id, (t) => setOut((cur) => ({ ...cur, [id]: t }))));
    return () => offs.forEach((o) => o());
  }, [roomId, key]);
  return out;
}

interface BarProps { roomId: string; me: string; partnerUid: string; partnerName: string; onToast(t: string): void }

/** The note row inside the chat's top bar, and its pull-down panel. Nothing when nobody has a note. */
export function NoteBar({ roomId, me, partnerUid, partnerName, onToast }: BarProps) {
  const mine = useNotes(me);
  const theirs = useNotes(partnerUid);
  const threads = useThreads(roomId, [...mine, ...theirs].map((n) => n.id));
  const tabs = noteTabs(mine, theirs, (id) => !!threads[id]?.seenBy.includes(me));
  const [open, setOpen] = useState(false);
  if (!tabs.length) return null;
  const top = tabs[0];
  const fresh = tabs.some((t) => t.unseen);
  const who = (t: NoteTab) => (t.mine ? 'You' : partnerName);
  return (
    <div class="hdr-note-wrap">
      <button type="button" class={`hdr-note${fresh ? ' new' : ''}${open ? ' open' : ''}`} onClick={() => setOpen(!open)}
        aria-expanded={open} aria-label={`${fresh ? 'New note' : 'Notes'}: ${who(top)}: ${label(top.note)}. ${open ? 'Close' : 'Open'}`}>
        <span class="hdr-note-who">{top.mine ? 'Your note' : 'Note'}</span>
        <span class="hdr-note-text">{label(top.note)}</span>
        {tabs.length > 1 && <span class="hdr-note-more">+{tabs.length - 1}</span>}
        {fresh ? <span class="hdr-note-new">NEW</span> : <span class="hdr-note-left">{leftLabel(top.note.expiresMs)} ›</span>}
      </button>
      {open && <NotePanel roomId={roomId} me={me} tabs={tabs} threads={threads} partnerName={partnerName} onClose={() => setOpen(false)} onToast={onToast} />}
    </div>
  );
}

function NotePanel({ roomId, me, tabs, threads, partnerName, onClose, onToast }: {
  roomId: string; me: string; tabs: NoteTab[]; threads: Record<string, NoteThread | null>; partnerName: string; onClose(): void; onToast(t: string): void;
}) {
  // Start on the first note I haven't seen, else the newest.
  const [sel, setSel] = useState(() => (tabs.find((t) => t.unseen) || tabs[0]).note.id);
  const tab = tabs.find((t) => t.note.id === sel) || tabs[0];
  const thread = threads[tab.note.id] ?? null;
  const [replies, setReplies] = useState<NoteReply[]>([]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useLayoutEffect(() => {
    const close = () => closeRef.current();
    openOverlay(close);
    return () => forgetOverlay(close);
  }, []);
  // Opening a tab counts as seeing that note (theirs: clears NEW; mine: nothing to clear).
  useEffect(() => {
    if (tab.mine || thread === undefined) return;
    if (!thread || !thread.seenBy.includes(me)) markSeen(roomId, tab.note, me, thread).catch(() => {});
  }, [tab.note.id, !!thread, thread?.seenBy.includes(me)]);
  useEffect(() => watchReplies(roomId, tab.note.id, setReplies), [roomId, tab.note.id]);
  // Swipe up on the panel closes it.
  const start = useRef<number | null>(null);

  const send = async (e: Event) => {
    e.preventDefault();
    const t = text.trim();
    if (!t || busy) return;
    setBusy(true);
    try { await replyToNote(roomId, tab.note, me, t, thread); setText(''); } catch (x: any) { onToast(x?.message || 'Could not send the reply.'); } finally { setBusy(false); }
  };
  const react = (emoji: string) => {
    const current = thread?.rx?.[me] || null;
    reactToNote(roomId, tab.note, me, current === emoji ? null : emoji, thread).catch((x) => onToast(x.message));
  };
  const rx = Object.entries(thread?.rx || {});
  const seenByThem = tab.mine && (thread?.seenBy || []).some((u) => u !== me);
  return (
    <>
      <div class="note-backdrop" onClick={() => closeOverlay()} aria-hidden="true" />
      <div class="note-panel" role="dialog" aria-label="Notes"
        onTouchStart={(e) => { start.current = e.touches[0].clientY; }}
        onTouchEnd={(e) => { if (start.current != null && start.current - e.changedTouches[0].clientY > 70) closeOverlay(); start.current = null; }}>
        <div class="note-tabs" role="tablist">
          {tabs.map((t) => (
            <button type="button" key={t.note.id} role="tab" aria-selected={t.note.id === tab.note.id}
              class={`note-tab${t.note.id === tab.note.id ? ' on' : ''}`} onClick={() => setSel(t.note.id)}>
              {t.note.emoji || '💭'} {t.mine ? 'You' : partnerName} · {agoLabel(t.note.atMs)}{t.unseen && <i class="note-tab-dot" aria-label="new" />}
            </button>
          ))}
        </div>
        <div class="note-big">{label(tab.note)}</div>
        <div class="note-meta">
          <span class="fine">{agoLabel(tab.note.atMs)} · {leftLabel(tab.note.expiresMs)}{tab.mine ? (seenByThem ? ` · seen by ${partnerName}` : ' · not seen yet') : ''}</span>
          {rx.length > 0 && <span class="note-rx-got" aria-label="Reactions">{rx.map(([u, e]) => <span key={u} title={u === me ? 'You' : partnerName}>{e}</span>)}</span>}
        </div>
        {!tab.mine && (
          <div class="note-rx" role="group" aria-label="React">
            {NOTE_REACTIONS.map((e) => (
              <button type="button" key={e} class={`note-rx-btn${thread?.rx?.[me] === e ? ' on' : ''}`} aria-pressed={thread?.rx?.[me] === e} aria-label={`React ${e}`} onClick={() => react(e)}>{e}</button>
            ))}
          </div>
        )}
        <div class="note-thread" aria-label="Replies">
          {replies.map((r) => (
            <div key={r.id} class={`note-reply${r.uid === me ? ' mine' : ''}`}><span class="fine">{r.uid === me ? 'You' : partnerName}</span>{r.text}</div>
          ))}
          {!replies.length && <div class="fine note-empty">{tab.mine ? `Replies from ${partnerName} show here.` : 'Reply here. It stays with the note and goes when the note does.'}</div>}
        </div>
        <form class="note-reply-form" onSubmit={send}>
          <label class="sr" for="note-reply-input">Reply to this note</label>
          <input id="note-reply-input" class="field" value={text} maxLength={500} autocomplete="off" placeholder="Reply to this note…"
            onInput={(e) => setText(e.currentTarget.value)} />
          <button class="btn-primary small" disabled={!text.trim() || busy}>Send</button>
        </form>
        <button type="button" class="note-grab" onClick={() => closeOverlay()} aria-label="Close notes"><span /></button>
      </div>
    </>
  );
}

/** Top of Notes to self: set, edit or clear my notes (each lasts 24 hours). */
export function YourNoteCard({ me, onToast }: { me: string; onToast(t: string): void }) {
  const notes = useNotes(me);
  const [editing, setEditing] = useState<PostedNote | 'new' | null>(null);
  const [text, setText] = useState('');
  const [emoji, setEmoji] = useState('');
  const [busy, setBusy] = useState(false);
  const begin = (n: PostedNote | 'new') => { setEditing(n); setText(n === 'new' ? '' : n.text); setEmoji(n === 'new' ? '' : n.emoji); };
  const save = async (e: Event) => {
    e.preventDefault();
    if ((!text.trim() && !emoji) || busy) return;
    setBusy(true);
    try {
      const old = editing && editing !== 'new' ? editing : null;
      await postNote(me, text, emoji);
      if (old) await removeNote(me, old.id, false);
      setEditing(null);
      onToast('Note shared for 24 hours');
    } catch (x: any) { onToast(x?.message || 'Could not share the note.'); } finally { setBusy(false); }
  };
  const newestId = useMemo(() => notes[0]?.id, [notes]);
  return (
    <div class="your-note-card">
      <div class="your-note-head"><b>Your note</b><span class="fine">Everyone you chat with sees it for 24 hours</span></div>
      {notes.map((n) => (
        <div class="your-note" key={n.id}>
          <div class="your-note-text">{label(n)}</div>
          <div class="your-note-row">
            <button type="button" class="btn-ghost small" onClick={() => begin(n)}>Edit</button>
            <button type="button" class="btn-ghost small" onClick={() => removeNote(me, n.id, n.id === newestId).then(() => onToast('Note cleared')).catch((x) => onToast(x.message))}>Clear</button>
            <span class="fine">{leftLabel(n.expiresMs)}</span>
          </div>
        </div>
      ))}
      {editing ? (
        <form class="stack your-note-form" onSubmit={save}>
          <div class="emoji-row" role="radiogroup" aria-label="Note emoji">
            {NOTE_EMOJI.map((e) => (
              <button type="button" key={e} role="radio" aria-checked={emoji === e} aria-label={e}
                class={`emoji-opt${emoji === e ? ' on' : ''}`} onClick={() => setEmoji(emoji === e ? '' : e)}>{e}</button>
            ))}
          </div>
          <label class="sr" for="your-note-text">Note</label>
          <input id="your-note-text" class="field" value={text} maxLength={NOTE_MAX} placeholder="What’s on your mind?" autocomplete="off"
            onInput={(e) => setText(e.currentTarget.value)} />
          <div class="btn-row">
            <button class="btn-primary small" disabled={(!text.trim() && !emoji) || busy}>Share note</button>
            <button type="button" class="btn-ghost small" onClick={() => setEditing(null)}>Cancel</button>
          </div>
        </form>
      ) : (
        <button type="button" class="btn-ghost small your-note-add" onClick={() => begin('new')}>＋ {notes.length ? 'Another note' : 'Set a note'}</button>
      )}
    </div>
  );
}
