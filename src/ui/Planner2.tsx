// Planner, part two: lists, "Can't decide?" spin, the week review, plan details (map, photo,
// checklist, ⭐), "How was it?", repeating tasks, my birthday and the calendar link.
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { watchMedia } from '../data/media';
import { photoURL } from '../data/photos';
import { addPin } from '../data/pins';
import { sendPhoto } from '../data/messages';
import { patchPlan, ratePlan, snoozeTask, type PlannerData, type Scope } from '../data/planner';
import {
  addItem, attachPlanPhoto, clearDone, createList, deleteList, feedUrl, getFeedKey, getMyBirthday, LIST_IDEAS, removeItem,
  resetFeedKey, setMyBirthday, tickItem, turnOffFeed, webcalUrl, type ListItem, type MyBirthday, type PlanList,
} from '../data/lists';
import { planColour } from '../lib/gcal';
import { colourOf, whenLabel, timeOf, type Occ, type Plan, type Step, type Task } from '../lib/planner';
import {
  askHowItWas, liveStreak, mapLink, nextMonday, prefersAppleMaps, stars, taskRepeatLabel, validBirthday, weekReview,
  type TaskRepeat,
} from '../lib/planextra';
import { buzz, fxOn } from '../drops/fx';
import { Wheel } from '../drops/decision-wheel.drop';
import type { MediaItem } from '../types';

const scopeOf = (me: string, roomId: string | null): Scope => (roomId ? { uid: me, roomId } : { uid: me, roomId: null });

// =============================================================== lists

export function ListsView({ lists, nameOfRoom, onOpen, onNew }: {
  lists: PlanList[]; nameOfRoom(r: string | null): string; onOpen(l: PlanList): void; onNew(): void;
}) {
  return (
    <div class="pl-lists">
      {!lists.length && <div class="pl-empty">No lists yet. Groceries, packing, gift ideas, places to eat… make one just for you or share it in a chat.</div>}
      {lists.map((l) => {
        const open = l.items.filter((i) => !i.done).length;
        return (
          <button type="button" key={(l.roomId || '_') + l.id} class={`pl-list-card c-${colourOf(l.roomId)}`} onClick={() => onOpen(l)}>
            <span class="pl-list-emoji" aria-hidden="true">{l.emoji || '📝'}</span>
            <span class="pl-list-main">
              <b>{l.title}</b>
              <span>{l.roomId ? `with ${nameOfRoom(l.roomId)}` : 'Just you'} · {l.items.length ? `${open} to go of ${l.items.length}` : 'empty'}</span>
            </span>
            <span class="pl-list-go" aria-hidden="true">›</span>
          </button>
        );
      })}
      <button type="button" class="btn-ghost pl-list-new" onClick={onNew}>＋ New list</button>
      {lists.some((l) => l.roomId) && <div class="fine center">Shared lists tick off live for both of you.</div>}
    </div>
  );
}

export function NewListSheet({ me, contacts, roomId: lockRoom, onDone }: {
  me: string; contacts: { roomId: string; name: string }[]; roomId?: string | null; onDone(msg: string | null, id?: string, roomId?: string | null): void;
}) {
  const [title, setTitle] = useState('');
  const [emoji, setEmoji] = useState('📝');
  const [roomId, setRoomId] = useState<string | null>(lockRoom ?? null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const save = async () => {
    if (!title.trim()) { setErr('Give it a name.'); return; }
    setBusy(true);
    try {
      const id = await createList(scopeOf(me, roomId), title, emoji);
      onDone(roomId ? 'List shared' : 'List made', id, roomId);
    } catch (e: any) { setErr(e?.message || 'Could not make that list.'); setBusy(false); }
  };
  return (
    <div class="pl-new">
      <div class="sheet-title">New list</div>
      <div class="pl-pills" role="group" aria-label="Ideas">
        {LIST_IDEAS.map((i) => (
          <button type="button" key={i.title} class={`pl-pill${title === i.title ? ' on' : ''}`} onClick={() => { setTitle(i.title); setEmoji(i.emoji); }}>{i.emoji} {i.title}</button>
        ))}
      </div>
      <label class="sr" for="pl-list-title">List name</label>
      <input id="pl-list-title" class="field" value={title} maxLength={60} placeholder="List name" onInput={(e) => setTitle(e.currentTarget.value)} />
      {lockRoom === undefined && contacts.length > 0 && (
        <div class="pl-field">
          <span class="field-label">Who’s it for</span>
          <div class="pl-pills" role="group" aria-label="Who">
            <button type="button" class={`pl-pill${!roomId ? ' on' : ''}`} aria-pressed={!roomId} onClick={() => setRoomId(null)}>Just me</button>
            {contacts.map((c) => (
              <button type="button" key={c.roomId} class={`pl-pill${roomId === c.roomId ? ' on' : ''}`} aria-pressed={roomId === c.roomId}
                onClick={() => setRoomId(c.roomId)}><i class={`pl-dot c-${colourOf(c.roomId)}`} />{c.name}</button>
            ))}
          </div>
        </div>
      )}
      {err && <div class="err" role="alert">{err}</div>}
      <button type="button" class="btn-primary" disabled={busy} onClick={save}>Make the list</button>
    </div>
  );
}

/** One list: tick, add, remove. Live for both people. */
export function ListSheet({ me, list, them, onToast, onClose }: {
  me: string; list: PlanList; them: string; onToast(t: string): void; onClose(): void;
}) {
  const s = scopeOf(me, list.roomId);
  const [draft, setDraft] = useState('');
  const [confirm, setConfirm] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const open = list.items.filter((i) => !i.done);
  const done = list.items.filter((i) => i.done);
  const add = (e: Event) => {
    e.preventDefault();
    const t = draft.trim();
    if (!t) return;
    setDraft('');
    addItem(s, list, t).catch((er) => onToast(er.message));
    input.current?.focus();
  };
  const row = (i: ListItem) => (
    <div class={`pl-li${i.done ? ' done' : ''}`} key={i.id}>
      <button type="button" class={`pl-check${i.done ? ' on' : ''}`} aria-pressed={i.done} aria-label={i.done ? `Untick ${i.text}` : `Tick ${i.text}`}
        onClick={() => { if (!i.done) buzz(6); tickItem(s, list.id, i, !i.done).catch((er) => onToast(er.message)); }}>{i.done ? '✓' : ''}</button>
      <span class="pl-li-text">{i.text}{list.roomId && i.done && i.doneBy && i.doneBy !== me ? <span class="fine"> · {them} ✓</span> : null}</span>
      <button type="button" class="link-btn pl-li-x" aria-label={`Remove ${i.text}`} onClick={() => removeItem(s, list.id, i.id).catch((er) => onToast(er.message))}>✕</button>
    </div>
  );
  return (
    <div class="pl-new pl-list-sheet">
      <div class="sheet-title">{list.emoji} {list.title}</div>
      <div class="fine">{list.roomId ? `Shared with ${them} · ticks show up for both of you` : 'Just you'}</div>
      <form class="pl-step-add" onSubmit={add}>
        <label class="sr" for="pl-li-add">Add to the list</label>
        <input id="pl-li-add" ref={input} class="field" value={draft} maxLength={200} placeholder="Add something" autocomplete="off" onInput={(e) => setDraft(e.currentTarget.value)} />
        <button type="submit" class="chip-btn" disabled={!draft.trim()}>Add</button>
      </form>
      <div class="pl-li-list" aria-label={list.title}>
        {!list.items.length && <div class="fine center">Nothing on it yet.</div>}
        {open.map(row)}
        {done.length > 0 && <div class="pl-label">Done · {done.length}</div>}
        {done.map(row)}
      </div>
      <div class="pl-actions">
        {done.length > 0 && <button type="button" class="btn-ghost" onClick={() => clearDone(s, list).then(() => onToast('Cleared')).catch((e) => onToast(e.message))}>Clear ticked ({done.length})</button>}
        {!confirm
          ? <button type="button" class="btn-ghost danger-text" onClick={() => setConfirm(true)}>Delete list</button>
          : <button type="button" class="btn-primary danger-bg" onClick={() => deleteList(s, list.id).then(() => { onClose(); onToast('List deleted'); }).catch((e) => onToast(e.message))}>Delete it{list.roomId ? ' for both' : ''}</button>}
      </div>
    </div>
  );
}

// =============================================================== can't decide? spin

export interface SpinOpt { id: string; text: string; uid: string; mediaId?: string | null }

/** Spin the wheel over a list (on this phone). */
export function SpinWheel({ options, me, onResult }: { options: SpinOpt[]; me: string; onResult(o: SpinOpt): void }) {
  const [winner] = useState(() => Math.floor(Math.random() * Math.max(1, options.length)));
  const n = Math.max(1, options.length);
  const target = 5 * 360 - (winner + 0.5) * (360 / n);
  const animate = fxOn() && !(globalThis as any).__hiNoSpin;
  const [rot, setRot] = useState(animate ? 0 : target);
  const [landed, setLanded] = useState(!animate);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!animate) return;
    let raf = 0;
    const t0 = performance.now();
    let last = -1;
    const frame = (now: number) => {
      const t = Math.min(1, (now - t0) / 3200);
      const deg = target * (1 - (1 - t) ** 4);
      setRot(deg);
      const sl = Math.floor((((-deg % 360) + 360) % 360) / (360 / n));
      if (sl !== last) { last = sl; setTick((k) => k + 1); buzz(4); }
      if (t < 1) raf = requestAnimationFrame(frame); else { setLanded(true); buzz([10, 30, 20]); }
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, []);
  const won = options[winner];
  return (
    <div class="pl-spin">
      <Wheel options={options} rot={rot} tick={tick} landed={landed} winner={landed ? winner : -1} me={me} />
      <div role="status" class="media-pick-result">{landed && won ? <>The wheel says: <b>{won.text}</b></> : 'Spinning…'}</div>
      {landed && won && <button type="button" class="btn-primary" onClick={() => onResult(won)}>Make it a plan</button>}
    </div>
  );
}

/** Pick what to spin over (your Watch list or one of your lists), then spin. */
export function CantDecide({ me, roomId, lists, onChosen }: {
  me: string; roomId: string | null; lists: PlanList[]; onChosen(o: SpinOpt, from: 'watch' | 'list'): void;
}) {
  const [watch, setWatch] = useState<MediaItem[] | null>(roomId ? null : []);
  useEffect(() => {
    if (!roomId) return;
    return watchMedia(roomId, (items) => setWatch(items.filter((i) => i.kind === 'watch' && i.status !== 'watched')), () => setWatch([]));
  }, [roomId]);
  const [pool, setPool] = useState<{ opts: SpinOpt[]; from: 'watch' | 'list'; label: string } | null>(null);
  const usable = lists.filter((l) => (roomId ? l.roomId === roomId || !l.roomId : !l.roomId) && l.items.filter((i) => !i.done).length >= 2);
  if (pool) {
    return (
      <div class="pl-new">
        <div class="sheet-title">🎡 {pool.label}</div>
        <SpinWheel options={pool.opts.slice(0, 12)} me={me} onResult={(o) => onChosen(o, pool.from)} />
      </div>
    );
  }
  const watchOpts = (watch || []).map((w) => ({ id: w.id, text: w.title, uid: w.addedBy, mediaId: w.id }));
  return (
    <div class="pl-new">
      <div class="sheet-title">🎡 Can’t decide?</div>
      <div class="fine">Pick what to spin over.</div>
      <div class="pl-spin-src">
        {roomId && (
          <button type="button" class="pl-list-card c-teal" disabled={watchOpts.length < 2} onClick={() => setPool({ opts: watchOpts, from: 'watch', label: 'Your Watch list' })}>
            <span class="pl-list-emoji">🎬</span>
            <span class="pl-list-main"><b>Your Watch list</b><span>{watch == null ? 'Loading…' : watchOpts.length < 2 ? 'Add at least 2 things to watch' : `${watchOpts.length} to pick from`}</span></span>
          </button>
        )}
        {usable.map((l) => (
          <button type="button" key={l.id} class={`pl-list-card c-${colourOf(l.roomId)}`}
            onClick={() => setPool({ opts: l.items.filter((i) => !i.done).map((i) => ({ id: i.id, text: i.text, uid: i.by })), from: 'list', label: l.title })}>
            <span class="pl-list-emoji">{l.emoji || '📝'}</span>
            <span class="pl-list-main"><b>{l.title}</b><span>{l.items.filter((i) => !i.done).length} to pick from</span></span>
          </button>
        ))}
        {!roomId && !usable.length && <div class="fine">Make a list (like “Date ideas”) with a few things on it, then spin over it.</div>}
        {roomId && !usable.length && <div class="fine">Tip: a list like “Date ideas” or “Places to eat” works too.</div>}
      </div>
    </div>
  );
}

// =============================================================== week review

export function WeekReviewSheet({ me, data, nameOfRoom, onToast, onPlan, onTask }: {
  me: string; data: PlannerData; nameOfRoom(r: string | null): string; onToast(t: string): void; onPlan(o: Occ): void; onTask(t: Task): void;
}) {
  const now = Date.now();
  const r = useMemo(() => weekReview(data.tasks, data.plans, now), [data.tasks, data.plans]);
  const missedMine = r.missed.filter((t) => t.roomId ? t.assignee === me || t.assignee === 'both' : true);
  const [busy, setBusy] = useState(false);
  const moveAll = async () => {
    setBusy(true);
    try {
      const to = nextMonday(now);
      await Promise.all(missedMine.map((t) => snoozeTask(scopeOf(me, t.roomId), t, to)));
      onToast(`Moved ${missedMine.length} to next week`);
    } catch (e: any) { onToast(e?.message || 'Could not move them.'); }
    setBusy(false);
  };
  return (
    <div class="pl-new pl-review">
      <div class="sheet-title">🗓 Your week</div>
      <div class="pl-review-stats">
        <div><b>{r.done.length}</b><span>done</span></div>
        <div><b>{r.missed.length}</b><span>missed</span></div>
        <div><b>{r.comingPlans.length + r.comingTasks.length}</b><span>coming up</span></div>
      </div>
      {r.done.length > 0 && <div class="pl-label">Done ✓</div>}
      {r.done.slice(0, 12).map((d) => (
        <div class="pl-review-line done" key={d.task.id + d.at}>✓ {d.task.title}<span class="fine"> · {new Date(d.at).toLocaleDateString(undefined, { weekday: 'short' })}{d.task.roomId ? ` · ${nameOfRoom(d.task.roomId)}` : ''}</span></div>
      ))}
      {r.missed.length > 0 && <div class="pl-label">Missed</div>}
      {r.missed.map((t) => (
        <button type="button" class="pl-review-line missed" key={t.id} onClick={() => onTask(t)}>
          {t.title}<span class="fine"> · was due {new Date(t.dueMs!).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric' })}</span>
        </button>
      ))}
      {missedMine.length > 0 && <button type="button" class="btn-primary" disabled={busy} onClick={moveAll}>Move {missedMine.length === 1 ? 'it' : `all ${missedMine.length}`} to next week</button>}
      <div class="pl-label">Next 7 days</div>
      {!r.comingPlans.length && !r.comingTasks.length && <div class="fine">Nothing yet. A good week to plan something?</div>}
      {r.comingPlans.slice(0, 12).map((o) => (
        <button type="button" class={`pl-review-line c-${planColour(o.plan)}`} key={o.plan.id + o.startMs} onClick={() => onPlan(o)}>
          {o.plan.emoji ? `${o.plan.emoji} ` : ''}{o.plan.title}<span class="fine"> · {whenLabel(o.startMs, o.plan.allDay)}</span>
        </button>
      ))}
      {r.comingTasks.slice(0, 12).map((t) => (
        <button type="button" class="pl-review-line c-plum" key={t.id} onClick={() => onTask(t)}>✅ {t.title}<span class="fine"> · {whenLabel(t.dueMs!, !t.dueTime)}</span></button>
      ))}
    </div>
  );
}

// =============================================================== plan details

function usePhoto(path: string | null) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    setUrl(null);
    if (!path) return;
    let live = true;
    photoURL(path).then((u) => { if (live) setUrl(u); }).catch(() => {});
    return () => { live = false; };
  }, [path]);
  return url;
}

/** Place (with a map link), photo or ticket, a checklist and ⭐. */
export function PlanExtras({ plan, me, onToast }: { plan: Plan; me: string; onToast(t: string): void }) {
  const s = scopeOf(me, plan.roomId);
  const map = mapLink(plan.place, prefersAppleMaps());
  const url = usePhoto(plan.photoPath);
  const file = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState('');
  const setChecklist = (c: Step[]) => patchPlan(s, plan.id, { checklist: c }).catch((e) => onToast(e.message));
  const upload = async (f: File | undefined) => {
    if (!f || !plan.roomId) return;
    setBusy(true);
    try { await attachPlanPhoto({ uid: me, roomId: plan.roomId }, plan.id, f); onToast('Photo added'); } catch (e: any) { onToast(e?.message || 'Could not add that photo.'); }
    setBusy(false);
  };
  if (plan.virtual) return null;
  return (
    <div class="pl-extras">
      {map && <a class="pl-map" href={map} target="_blank" rel="noopener">📍 {/^https?:/.test(plan.place) ? 'Open link' : `${plan.place} · Open in Maps`}</a>}
      {url && <img class="pl-photo" src={url} alt={`Photo for ${plan.title}`} />}
      {plan.roomId && (
        <>
          <input ref={file} type="file" accept="image/*" hidden aria-label="Choose a photo" onChange={(e) => upload(e.currentTarget.files?.[0])} />
          <button type="button" class="chip-btn" disabled={busy} onClick={() => file.current?.click()}>{busy ? 'Adding…' : plan.photoPath ? '📷 Change photo' : '📷 Add a photo or ticket'}</button>
        </>
      )}
      <div class="pl-label">Checklist</div>
      {plan.checklist.map((c, i) => (
        <div class="pl-li" key={i}>
          <button type="button" class={`pl-check sm${c.done ? ' on' : ''}`} aria-pressed={c.done} aria-label={c.done ? `Untick ${c.text}` : `Tick ${c.text}`}
            onClick={() => setChecklist(plan.checklist.map((x, j) => (j === i ? { ...x, done: !x.done } : x)))}>{c.done ? '✓' : ''}</button>
          <span class={`pl-li-text${c.done ? ' struck' : ''}`}>{c.text}</span>
          <button type="button" class="link-btn pl-li-x" aria-label={`Remove ${c.text}`} onClick={() => setChecklist(plan.checklist.filter((_, j) => j !== i))}>✕</button>
        </div>
      ))}
      {plan.checklist.length < 20 && (
        <form class="pl-step-add" onSubmit={(e) => { e.preventDefault(); if (draft.trim()) { setChecklist([...plan.checklist, { text: draft.trim().slice(0, 120), done: false }]); setDraft(''); } }}>
          <label class="sr" for={`pl-cl-${plan.id}`}>Add to the checklist</label>
          <input id={`pl-cl-${plan.id}`} class="field" value={draft} maxLength={120} placeholder="e.g. Bring charger" onInput={(e) => setDraft(e.currentTarget.value)} />
          <button type="submit" class="chip-btn" disabled={!draft.trim()}>Add</button>
        </form>
      )}
      <label class="pl-toggle"><input type="checkbox" checked={plan.big} onChange={(e) => patchPlan(s, plan.id, { big: e.currentTarget.checked }).catch((er) => onToast(er.message))} />
        ⭐ Big plan{plan.roomId ? ': count down at the top of the chat' : ''}</label>
    </div>
  );
}

/**
 * After a shared plan: how was it? Stars (mine), and a photo. Rating it the first time puts it
 * in the chat's Scrapbook; a photo is sent to the chat and pinned there too.
 */
export function HowWasIt({ plan, me, them, msg, onToast }: {
  plan: Plan; me: string; them: string; msg: { tabId: string; msgId: string } | null; onToast(t: string): void;
}) {
  const mine = plan.ratings[me] || 0;
  const theirs = Object.entries(plan.ratings).find(([u]) => u !== me)?.[1] || 0;
  const file = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  if (!plan.roomId || !askHowItWas(plan, Date.now()) && !mine) return null;
  const roomId = plan.roomId;
  const rate = async (n: number) => {
    try {
      await ratePlan(roomId, plan.id, me, n);
      if (!mine) {
        await addPin(roomId, me, {
          title: `${plan.emoji || (plan.kind === 'movie' ? '🎬' : '📅')} ${plan.title}`.slice(0, 120),
          detail: `${new Date(plan.startMs).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })} · You: ${stars(n)}`,
          ...(msg ? { messageId: msg.msgId, tabId: msg.tabId, kind: 'message' as const } : { kind: 'note' as const }),
          senderId: me,
        });
        onToast('Saved to your Scrapbook');
      } else onToast('Thanks!');
    } catch (e: any) { onToast(e?.message || 'Could not save that.'); }
  };
  const photo = async (f: File | undefined) => {
    if (!f) return;
    setBusy(true);
    try {
      const tab = msg?.tabId || 'general';
      const sent = await sendPhoto(roomId, tab, me, f, `📸 ${plan.title}`);
      await addPin(roomId, me, { title: `📸 ${plan.title}`.slice(0, 120), detail: 'From the day', messageId: sent.id, tabId: tab, kind: 'photo', photoPath: sent.path, senderId: me });
      if (!plan.photoPath) await patchPlan({ uid: me, roomId }, plan.id, { photoPath: sent.path }).catch(() => {});
      onToast('Photo sent and pinned');
    } catch (e: any) { onToast(e?.message || 'Could not send that photo.'); }
    setBusy(false);
  };
  return (
    <div class="pl-memory">
      <div class="pl-cm-kind">✨ How was it?</div>
      <div class="pl-stars" role="group" aria-label="Your rating">
        {[1, 2, 3, 4, 5].map((n) => (
          <button type="button" key={n} class={n <= mine ? 'on' : ''} aria-label={`${n} star${n > 1 ? 's' : ''}`} aria-pressed={n <= mine} onClick={() => rate(n)}>{n <= mine ? '★' : '☆'}</button>
        ))}
      </div>
      {theirs > 0 && <div class="pl-cm-sub">{them}: {stars(theirs)}</div>}
      <input ref={file} type="file" accept="image/*" hidden aria-label="Choose a photo from the day" onChange={(e) => photo(e.currentTarget.files?.[0])} />
      <button type="button" class="pl-pill" disabled={busy} onClick={() => file.current?.click()}>{busy ? 'Sending…' : '📸 Add a photo'}</button>
    </div>
  );
}

// =============================================================== repeating tasks

const REPEAT_CHOICES: { key: string; label: string; r: TaskRepeat }[] = [
  { key: 'none', label: 'Doesn’t repeat', r: { everyDays: null, weekdays: null } },
  { key: 'd1', label: 'Every day', r: { everyDays: 1, weekdays: null } },
  { key: 'd2', label: 'Every 2 days', r: { everyDays: 2, weekdays: null } },
  { key: 'd3', label: 'Every 3 days', r: { everyDays: 3, weekdays: null } },
  { key: 'd7', label: 'Every week', r: { everyDays: 7, weekdays: null } },
  { key: 'd14', label: 'Every 2 weeks', r: { everyDays: 14, weekdays: null } },
  { key: 'wd', label: 'On weekdays', r: { everyDays: null, weekdays: [1, 2, 3, 4, 5] } },
  { key: 'pick', label: 'On certain days…', r: { everyDays: null, weekdays: [] } },
];

export function TaskRepeatPicker({ value, onChange }: { value: TaskRepeat; onChange(r: TaskRepeat): void }) {
  const key = value.weekdays ? (value.weekdays.join() === '1,2,3,4,5' ? 'wd' : 'pick')
    : value.everyDays ? (REPEAT_CHOICES.find((c) => c.r.everyDays === value.everyDays)?.key || 'd1') : 'none';
  return (
    <div class="pl-field">
      <label class="pl-select"><span class="field-label">Repeat</span>
        <select value={key} onChange={(e) => onChange(REPEAT_CHOICES.find((c) => c.key === e.currentTarget.value)!.r)}>
          {REPEAT_CHOICES.map((c) => <option key={c.key} value={c.key}>🔁 {c.label}</option>)}
        </select></label>
      {key === 'pick' && (
        <div class="pl-pills" role="group" aria-label="Days">
          {[1, 2, 3, 4, 5, 6, 0].map((d) => {
            const on = !!value.weekdays?.includes(d);
            return (
              <button type="button" key={d} class={`pl-pill${on ? ' on' : ''}`} aria-pressed={on}
                onClick={() => onChange({ everyDays: null, weekdays: on ? value.weekdays!.filter((x) => x !== d) : [...(value.weekdays || []), d] })}>
                {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d]}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** "🔁 Every 3 days · 🔥 4" */
export function repeatBadge(t: Task, now: number): string {
  const label = taskRepeatLabel(t);
  if (!label) return '';
  const st = liveStreak(t, now);
  return `🔁 ${label}${st >= 2 ? ` · 🔥 ${st}` : ''}`;
}

// =============================================================== settings: birthday + calendar link

export function BirthdaySettings({ me, onToast }: { me: string; onToast(t: string): void }) {
  const [b, setB] = useState<MyBirthday | null | undefined>(undefined);
  const [date, setDate] = useState('');
  const [share, setShare] = useState(false);
  useEffect(() => {
    getMyBirthday(me).then((x) => {
      setB(x);
      if (x) { setDate(`${x.y || 2000}-${String(x.m).padStart(2, '0')}-${String(x.d).padStart(2, '0')}`); setShare(x.share); }
    }).catch(() => setB(null));
  }, [me]);
  const save = () => {
    const m = date.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    const next = m ? { m: Number(m[2]), d: Number(m[3]), y: Number(m[1]) === 2000 && !b?.y ? null : Number(m[1]), share } : null;
    if (next && !validBirthday(next)) { onToast('That date doesn’t look right.'); return; }
    setMyBirthday(me, next).then(() => { setB(next); onToast(next ? 'Birthday saved' : 'Birthday removed'); }).catch((e) => onToast(e.message));
  };
  if (b === undefined) return <div class="fine">Loading…</div>;
  return (
    <div class="pl-field">
      <span class="field-label">🎂 Your birthday</span>
      <input type="date" class="field" value={date} aria-label="Your birthday" onInput={(e) => setDate(e.currentTarget.value)} />
      <label class="pl-toggle"><input type="checkbox" checked={share} onChange={(e) => setShare(e.currentTarget.checked)} /> Show the day (not the year) to people I chat with</label>
      <div class="fine">They’ll see it in their planner and get a heads-up a week before.</div>
      <div class="pl-pills">
        <button type="button" class="chip-btn" onClick={save} disabled={!date && !b}>Save birthday</button>
        {b && <button type="button" class="chip-btn" onClick={() => { setDate(''); setShare(false); setMyBirthday(me, null).then(() => { setB(null); onToast('Birthday removed'); }).catch((e) => onToast(e.message)); }}>Remove</button>}
      </div>
    </div>
  );
}

export function FeedSettings({ me, onToast }: { me: string; onToast(t: string): void }) {
  const [key, setKey] = useState<string | null | undefined>(undefined);
  const [confirm, setConfirm] = useState(false);
  useEffect(() => { getFeedKey(me).then(setKey).catch(() => setKey(null)); }, [me]);
  const url = key ? feedUrl(location.origin, me, key) : '';
  const copy = () => navigator.clipboard?.writeText(url).then(() => onToast('Link copied')).catch(() => onToast('Could not copy. Press and hold the link to copy it.'));
  return (
    <div class="pl-field pl-feed">
      <span class="field-label">📆 See your plans in your phone’s calendar</span>
      {key === undefined && <div class="fine">Loading…</div>}
      {key === null && (<>
        <div class="fine">A private link your Apple or Google calendar can subscribe to. It shows your plans (yours and the ones you share), and updates by itself.</div>
        <button type="button" class="chip-btn" onClick={() => resetFeedKey(me).then(setKey).catch((e) => onToast(e.message))}>Make my calendar link</button>
      </>)}
      {key && (<>
        <input class="field pl-feed-url" readOnly value={url} aria-label="Your calendar link" onFocus={(e) => e.currentTarget.select()} />
        <div class="pl-pills">
          <button type="button" class="chip-btn" onClick={copy}>Copy link</button>
          <a class="chip-btn" href={webcalUrl(url)}>Add to Apple Calendar</a>
        </div>
        <div class="fine">Google Calendar: on a computer, open calendar.google.com → Other calendars ＋ → From URL, and paste the link. Calendars refresh every few hours.</div>
        <div class="fine">Keep the link private: anyone with it can see your plans.</div>
        <div class="pl-pills">
          {!confirm
            ? <button type="button" class="chip-btn" onClick={() => setConfirm(true)}>Reset link</button>
            : <button type="button" class="chip-btn danger-text" onClick={() => { setConfirm(false); resetFeedKey(me).then((k) => { setKey(k); onToast('New link made. The old one stopped working.'); }).catch((e) => onToast(e.message)); }}>Reset: the old link stops working</button>}
          <button type="button" class="chip-btn" onClick={() => turnOffFeed(me).then(() => { setKey(null); onToast('Calendar link turned off'); }).catch((e) => onToast(e.message))}>Turn off</button>
        </div>
      </>)}
    </div>
  );
}

/** Small "Free this evening" prompt on today's Day view. */
export function FreeEvening({ onSpin }: { onSpin(): void }) {
  return (
    <button type="button" class="pl-free" onClick={onSpin}>
      <span>🌙 Free this evening</span><b>🎡 Can’t decide?</b>
    </button>
  );
}

/** Is today's evening (6–11 PM) free, and is there still time to use it? */
export function eveningFree(occ: Occ[], now: number, day: number): boolean {
  const d = new Date(now);
  if (d.getHours() >= 21) return false;
  const six = new Date(day); six.setHours(18, 0, 0, 0);
  const eleven = new Date(day); eleven.setHours(23, 0, 0, 0);
  return !occ.some((o) => !o.plan.allDay && o.startMs < eleven.getTime() && o.endMs > six.getTime());
}

export const timeShort = timeOf;
