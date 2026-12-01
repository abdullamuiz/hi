import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import { collection, getDocs } from 'firebase/firestore';
import { db } from '../firebase';
import {
  canNudge, cardText, createPlan, createTask, deletePlan, deleteTask, nudge, setDone, setPlannerSettings, setRsvp, setSteps,
  snoozeTask, updatePlan, updateTask, vote, watchOne, type PlanDraft, type PlannerData, type PlannerSettings, type Scope, type TaskDraft,
} from '../data/planner';
import { watchMedia } from '../data/media';
import {
  addDays, addMonths, agreedOption, carriedLabel, colourOf, columns, DAY, dayKey, expand, filterTasks, freeSlots, GROUP_LABEL,
  groupTasks, isForMe, REMIND_LABEL, REPEAT_LABEL, sameDay, snoozeTo, SNOOZE_LABEL, startOfDay, startOfMonth, startOfWeek,
  stepsLabel, timeOf, toIcs, tzPair, whenLabel, type MsgLink, type Occ, type Plan, type Repeat, type Rsvp, type Snooze, type Step,
  type Task, type TaskFilter,
} from '../lib/planner';
import { localTz } from '../lib/recur';
import { parseQuick } from '../lib/quickadd';
import { closeOverlay, forgetOverlay, openOverlay } from '../lib/overlay';
import type { MediaItem } from '../types';
import { BackIcon } from './icons';
import { SheetFrame } from './SheetFrame';
import { useLists, type PlanList } from '../data/lists';
import { askHowItWas, isRepeating, liveStreak, taskRepeatLabel, type TaskRepeat } from '../lib/planextra';
import {
  BirthdaySettings, CantDecide, eveningFree, FeedSettings, FreeEvening, HowWasIt, ListSheet, ListsView, NewListSheet, PlanExtras,
  repeatBadge, TaskRepeatPicker, WeekReviewSheet, type SpinOpt,
} from './Planner2';
import { busyLabel, planColour } from '../lib/gcal';
import { googleBusy } from '../data/gcal';
import { GcalPrompt, GcalSettings } from './GoogleCal';

/** Someone I share a chat with (a planner "calendar"). */
export interface PlanContact { roomId: string; uid: string; name: string }

export type PlannerView = 'day' | 'week' | 'month' | 'tasks';
export type PlannerStart = PlannerView | 'review' | 'settings';

const RSVP_LABEL: Record<Rsvp, string> = { in: "I'm in", maybe: 'Maybe', out: "Can't" };
const RSVP_MARK: Record<Rsvp, string> = { in: '✓ in', maybe: '? maybe', out: '✕ can’t' };
const pad = (n: number) => String(n).padStart(2, '0');
const dateInput = (ms: number) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const timeInput = (ms: number) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
function fromInputs(date: string, time: string | null): number | null {
  const m = date.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const [h, mi] = time && /^\d{2}:\d{2}$/.test(time) ? time.split(':').map(Number) : [0, 0];
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), h, mi).getTime();
}
const weekday = (ms: number, style: 'short' | 'narrow' = 'short') => new Date(ms).toLocaleDateString(undefined, { weekday: style });

/** Downloads (or opens, on iPhone) an .ics file for the phone's own calendar. */
export function addToCalendar(p: Plan) {
  const blob = new Blob([toIcs(p)], { type: 'text/calendar;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${p.title.replace(/[^\w\s-]/g, '').trim().slice(0, 40) || 'plan'}.ics`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Time zones of the people in a chat (read once, when needed). */
export function useMemberTz(roomIds: string[]): Record<string, string> {
  const [tz, setTz] = useState<Record<string, string>>({});
  const key = roomIds.join(',');
  useEffect(() => {
    let live = true;
    roomIds.forEach((r) => getDocs(collection(db, 'rooms', r, 'members')).then((s) => {
      if (!live) return;
      const out: Record<string, string> = {};
      s.docs.forEach((d) => { const t = d.data().tz; if (typeof t === 'string') out[d.id] = t; });
      setTz((cur) => ({ ...cur, ...out }));
    }).catch(() => {}));
    return () => { live = false; };
  }, [key]);
  return tz;
}

// =============================================================== the planner screen

interface ScreenProps {
  me: string;
  contacts: PlanContact[];
  data: PlannerData;
  settings: PlannerSettings | null;
  /** The earliest day on screen (so the data covers it). */
  onRange(fromMs: number): void;
  onClose(): void;
  /** Open a chat (at a message, when given). */
  onOpenChat(roomId: string, src: MsgLink | null): void;
  onToast(t: string): void;
  initialView?: PlannerStart;
}

type PSheet =
  | null
  | { kind: 'new'; init?: NewInit }
  | { kind: 'plan'; occ: Occ }
  | { kind: 'task'; id: string }
  | { kind: 'settings' }
  | { kind: 'review' }
  | { kind: 'list'; id: string; roomId: string | null }
  | { kind: 'newlist'; roomId?: string | null }
  | { kind: 'spin'; roomId: string | null; startMs?: number };

/** My planner: my own plans and tasks plus everything shared in my chats. */
export function PlannerScreen({ me, contacts, data, settings, onRange, onClose, onOpenChat, onToast, initialView = 'day' }: ScreenProps) {
  const [view, setView] = useState<PlannerView>(initialView === 'review' ? 'tasks' : initialView === 'settings' ? 'day' : initialView);
  const [day, setDay] = useState(() => startOfDay(Date.now()));
  const [month, setMonth] = useState(() => startOfMonth(Date.now()));
  const [sheet, setSheet] = useState<PSheet>(null);
  // Opened on the week review or settings (from a notification, or back from Google): open that
  // sheet after the planner's own back-history entry, so "back" closes the sheet first.
  useEffect(() => {
    if (initialView === 'review') setSheet({ kind: 'review' });
    else if (initialView === 'settings') setSheet({ kind: 'settings' });
  }, []);
  const [taskSub, setTaskSub] = useState<'tasks' | 'lists'>('tasks');
  // Lists only listen while they're on screen (or something needs them).
  const listsOn = (view === 'tasks' && taskSub === 'lists') || sheet?.kind === 'list' || sheet?.kind === 'spin' || sheet?.kind === 'new';
  const { lists } = useLists(me, contacts.map((c) => c.roomId), listsOn);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useLayoutEffect(() => {
    const close = () => closeRef.current();
    openOverlay(close);
    return () => forgetOverlay(close);
  }, []);
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape' && !sheet) closeOverlay(); };
    addEventListener('keydown', k);
    return () => removeEventListener('keydown', k);
  }, [sheet]);

  const now = useNow();
  const tzs = useMemberTz(contacts.map((c) => c.roomId));
  const byRoom = useMemo(() => new Map(contacts.map((c) => [c.roomId, c])), [contacts]);
  const nameOfRoom = (r: string | null) => (r ? byRoom.get(r)?.name || 'Chat' : 'Personal');

  // Range on screen → data window.
  const rangeFrom = view === 'month' ? addDays(startOfWeek(month), 0) : view === 'week' ? startOfWeek(day) : view === 'day' ? day : startOfDay(now);
  useEffect(() => { onRange(Math.min(rangeFrom, startOfDay(Date.now()))); }, [rangeFrom]);

  const task = sheet?.kind === 'task' ? data.tasks.find((t) => t.id === sheet.id) || null : null;
  const list = sheet?.kind === 'list' ? lists.find((l) => l.id === sheet.id && l.roomId === sheet.roomId) || null : null;
  const heading = view === 'tasks' ? (taskSub === 'lists' ? 'Lists' : 'Tasks')
    : view === 'month' ? monthHeading(month, now)
      : view === 'week' ? weekHeading(startOfWeek(day))
        : new Date(day).toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(new Date(day).getFullYear() !== new Date(now).getFullYear() ? { year: 'numeric' } : {}) });
  const step = (n: number) => {
    if (view === 'month') setMonth(addMonths(month, n));
    else setDay(addDays(day, view === 'week' ? 7 * n : n));
  };
  const today = () => { setDay(startOfDay(Date.now())); setMonth(startOfMonth(Date.now())); };

  return (
    <section class="planner" aria-label="Planner">
      <div class="planner-top">
        <div class="planner-row">
          <button type="button" class="back-btn" onClick={() => closeOverlay()} aria-label="Close planner"><BackIcon /></button>
          <h1 class="planner-h1">{heading}</h1>
          {view === 'tasks' && <button type="button" class="chip-btn pl-today" onClick={() => setSheet({ kind: 'review' })}>🗓 Week</button>}
          {view !== 'tasks' && (<>
            <button type="button" class="icon-btn pl-nav" onClick={() => step(-1)} aria-label="Earlier">‹</button>
            <button type="button" class="chip-btn pl-today" onClick={today}>Today</button>
            <button type="button" class="icon-btn pl-nav" onClick={() => step(1)} aria-label="Later">›</button>
          </>)}
          <button type="button" class="icon-btn" onClick={() => setSheet({ kind: 'settings' })} aria-label="Planner settings">⚙︎</button>
        </div>
        <div class="segmented pl-seg" role="tablist" aria-label="View">
          {(['day', 'week', 'month', 'tasks'] as PlannerView[]).map((v) => (
            <button type="button" role="tab" key={v} aria-selected={view === v} class={view === v ? 'on' : ''} onClick={() => { if (v === 'month') setMonth(startOfMonth(day)); setView(v); }}>
              {v[0].toUpperCase() + v.slice(1)}
            </button>
          ))}
        </div>
        {view === 'day' && <WeekStrip day={day} now={now} plans={data.plans} onPick={setDay} />}
        {view === 'tasks' && (
          <div class="pl-sub" role="tablist" aria-label="Tasks or lists">
            {(['tasks', 'lists'] as const).map((k) => (
              <button type="button" role="tab" key={k} aria-selected={taskSub === k} class={taskSub === k ? 'on' : ''} onClick={() => setTaskSub(k)}>{k === 'tasks' ? '✅ Tasks' : '📝 Lists'}</button>
            ))}
          </div>
        )}
      </div>

      <div class="planner-body">
        {view !== 'tasks' && <GcalPrompt me={me} onToast={onToast} />}
        {!data.ready && <div class="fine center">Loading…</div>}
        {view === 'day' && <DayView day={day} now={now} me={me} data={data} nameOfRoom={nameOfRoom}
          onPlan={(occ) => setSheet({ kind: 'plan', occ })} onTask={(t) => setSheet({ kind: 'task', id: t.id })}
          onToggle={(t) => toggleTask(me, t, onToast)}
          onSpin={() => setSheet({ kind: 'spin', roomId: contacts.length === 1 ? contacts[0].roomId : null, startMs: tonight(day) })} />}
        {view === 'week' && <WeekView start={startOfWeek(day)} now={now} data={data} nameOfRoom={nameOfRoom} me={me}
          onPlan={(occ) => setSheet({ kind: 'plan', occ })} onTask={(t) => setSheet({ kind: 'task', id: t.id })}
          onDay={(d) => { setDay(d); setView('day'); }} />}
        {view === 'month' && <MonthView month={month} now={now} selected={day} data={data} nameOfRoom={nameOfRoom} me={me}
          contacts={contacts} onSelect={setDay} onPlan={(occ) => setSheet({ kind: 'plan', occ })} onTask={(t) => setSheet({ kind: 'task', id: t.id })} />}
        {view === 'tasks' && taskSub === 'lists' && <ListsView lists={lists} nameOfRoom={nameOfRoom}
          onOpen={(l) => setSheet({ kind: 'list', id: l.id, roomId: l.roomId })} onNew={() => setSheet({ kind: 'newlist' })} />}
        {view === 'tasks' && taskSub === 'tasks' && <TasksView me={me} now={now} tasks={data.tasks} nameOfRoom={nameOfRoom}
          onOpen={(t) => setSheet({ kind: 'task', id: t.id })} onToggle={(t) => toggleTask(me, t, onToast)}
          onSnooze={(t, s) => snoozeTask(scopeOf(me, t), t, snoozeTo(s, t, Date.now())).then(() => onToast(`Moved to ${SNOOZE_LABEL[s].toLowerCase()}`)).catch((e) => onToast(e.message))} />}
      </div>

      <button type="button" class="pl-fab" onClick={() => setSheet(view === 'tasks' && taskSub === 'lists' ? { kind: 'newlist' } : { kind: 'new', init: { mode: view === 'tasks' ? 'task' : 'plan', startMs: view === 'day' && !sameDay(day, now) ? day : undefined } })} aria-label={view === 'tasks' && taskSub === 'lists' ? 'New list' : 'New plan or task'}>＋</button>

      {sheet?.kind === 'new' && (
        <SheetFrame onClose={() => setSheet(null)} label="New">
          <NewSheet me={me} contacts={contacts} plans={data.plans} init={sheet.init} lists={lists}
            onDone={(msg) => { setSheet(null); if (msg) onToast(msg); }} />
        </SheetFrame>
      )}
      {sheet?.kind === 'review' && (
        <SheetFrame onClose={() => setSheet(null)} label="Your week">
          <WeekReviewSheet me={me} data={data} nameOfRoom={nameOfRoom} onToast={onToast}
            onPlan={(occ) => setSheet({ kind: 'plan', occ })} onTask={(t) => setSheet({ kind: 'task', id: t.id })} />
        </SheetFrame>
      )}
      {sheet?.kind === 'newlist' && (
        <SheetFrame onClose={() => setSheet(null)} label="New list">
          <NewListSheet me={me} contacts={contacts}
            onDone={(msg, id, roomId) => { setSheet(id ? { kind: 'list', id, roomId: roomId ?? null } : null); if (msg) onToast(msg); setTaskSub('lists'); setView('tasks'); }} />
        </SheetFrame>
      )}
      {sheet?.kind === 'list' && list && (
        <SheetFrame onClose={() => setSheet(null)} label={list.title}>
          <ListSheet me={me} list={list} them={nameOfRoom(list.roomId)} onToast={onToast} onClose={() => setSheet(null)} />
        </SheetFrame>
      )}
      {sheet?.kind === 'spin' && (
        <SheetFrame onClose={() => setSheet(null)} label="Can’t decide?">
          {!sheet.roomId && contacts.length > 1 && (
            <div class="pl-pills pl-spin-who" role="group" aria-label="With">
              <button type="button" class="pl-pill on">Just me</button>
              {contacts.map((c) => <button type="button" key={c.roomId} class="pl-pill" onClick={() => setSheet({ ...sheet, roomId: c.roomId })}>{c.name}</button>)}
            </div>
          )}
          <CantDecide key={sheet.roomId || '_'} me={me} roomId={sheet.roomId} lists={lists}
            onChosen={(o, from) => setSheet({ kind: 'new', init: spinInit(o, from, sheet.roomId, sheet.startMs) })} />
        </SheetFrame>
      )}
      {sheet?.kind === 'plan' && (
        <SheetFrame onClose={() => setSheet(null)} label={sheet.occ.plan.title}>
          <PlanDetail occ={liveOcc(sheet.occ, data.plans)} me={me} contact={sheet.occ.plan.roomId ? byRoom.get(sheet.occ.plan.roomId) || null : null}
            theirTz={sheet.occ.plan.roomId ? tzs[byRoom.get(sheet.occ.plan.roomId)?.uid || ''] : null} onToast={onToast}
            onEdit={() => setSheet({ kind: 'new', init: sheet.occ.plan.virtual
              ? { mode: 'plan', roomId: sheet.occ.plan.roomId, startMs: sheet.occ.startMs, text: `Celebrate ${sheet.occ.plan.title}` }
              : { edit: sheet.occ.plan } })}
            onOpenChat={sheet.occ.plan.roomId ? () => onOpenChat(sheet.occ.plan.roomId!, sheet.occ.plan.src) : undefined}
            onClose={() => setSheet(null)} />
        </SheetFrame>
      )}
      {sheet?.kind === 'task' && task && (
        <SheetFrame onClose={() => setSheet(null)} label={task.title}>
          <TaskDetail task={task} me={me} contact={task.roomId ? byRoom.get(task.roomId) || null : null} onToast={onToast}
            onOpenChat={task.roomId ? () => onOpenChat(task.roomId!, task.src) : undefined}
            onClose={() => setSheet(null)} />
        </SheetFrame>
      )}
      {sheet?.kind === 'settings' && (
        <SheetFrame onClose={() => setSheet(null)} label="Planner settings">
          <SettingsSheet me={me} settings={settings} onToast={onToast} onDone={(m) => { setSheet(null); if (m) onToast(m); }} />
        </SheetFrame>
      )}
    </section>
  );
}

/** "Nov 30–Dec 6" (short, so it fits next to the arrows on a phone). */
export function weekHeading(start: number) {
  const end = addDays(start, 6);
  const a = new Date(start);
  const b = new Date(end);
  const sameMonth = a.getMonth() === b.getMonth();
  return `${a.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}–${b.toLocaleDateString(undefined, sameMonth ? { day: 'numeric' } : { month: 'short', day: 'numeric' })}`;
}

/** "December" this year, "Dec 2027" otherwise. */
export function monthHeading(month: number, now: number) {
  const sameYear = new Date(month).getFullYear() === new Date(now).getFullYear();
  return new Date(month).toLocaleDateString(undefined, sameYear ? { month: 'long' } : { month: 'short', year: 'numeric' });
}

/** The open plan as it is now (its details change while the sheet is open). */
const liveOcc = (o: Occ, plans: Plan[]): Occ => {
  const p = plans.find((x) => x.id === o.plan.id && x.roomId === o.plan.roomId);
  return p && p !== o.plan ? { ...o, plan: p } : o;
};

/** 7 PM on that day. */
const tonight = (day: number) => { const d = new Date(day); d.setHours(19, 0, 0, 0); return d.getTime(); };

/** What the wheel picked → a new plan (or movie time) with it filled in. */
export function spinInit(o: SpinOpt, from: 'watch' | 'list', roomId: string | null, startMs?: number): NewInit {
  return { mode: from === 'watch' ? 'movie' : 'plan', roomId, text: o.text, startMs, mediaId: o.mediaId || null, titleOnly: true };
}

export const scopeOf = (me: string, x: { roomId: string | null }): Scope => (x.roomId ? { uid: me, roomId: x.roomId } : { uid: me, roomId: null });

export function toggleTask(me: string, t: Task, onToast: (s: string) => void) {
  setDone(scopeOf(me, t), t, !t.done).then(() => { if (!t.done) onToast('Done ✓'); }).catch((e) => onToast(e.message));
}

export function useNow(every = 60_000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), every); return () => clearInterval(t); }, [every]);
  return now;
}

// --------------------------------------------------------------- week strip

function WeekStrip({ day, now, plans, onPick }: { day: number; now: number; plans: Plan[]; onPick(d: number): void }) {
  const start = startOfWeek(day);
  const occ = useMemo(() => expand(plans, start, addDays(start, 7)), [plans, start]);
  return (
    <div class="pl-strip" role="group" aria-label="Days this week">
      {Array.from({ length: 7 }, (_, i) => {
        const d = addDays(start, i);
        const has = occ.some((o) => sameDay(o.startMs, d));
        return (
          <button type="button" key={d} class={`pl-strip-day${sameDay(d, day) ? ' on' : ''}${sameDay(d, now) ? ' today' : ''}`} onClick={() => onPick(d)}
            aria-label={new Date(d).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })} aria-pressed={sameDay(d, day)}>
            <span class="pl-strip-wd">{weekday(d, 'narrow')}</span>
            <b>{new Date(d).getDate()}</b>
            <i class={has ? 'dot' : ''} aria-hidden="true" />
          </button>
        );
      })}
    </div>
  );
}

// --------------------------------------------------------------- event chip

function EventChip({ occ, nameOfRoom, me, compact, onOpen, style }: {
  occ: Occ; nameOfRoom(r: string | null): string; me: string; compact?: boolean; onOpen(): void; style?: Record<string, string>;
}) {
  const p = occ.plan;
  const who = p.google ? 'Google Calendar' : p.roomId ? `with ${nameOfRoom(p.roomId)}` : 'Personal';
  const going = p.roomId ? Object.entries(p.rsvp) : [];
  const allIn = going.length >= 2 && going.every(([, r]) => r === 'in');
  const mine = p.rsvp[me];
  const sub = [
    p.allDay ? 'all day' : `${timeOf(occ.startMs)}${occ.endMs - occ.startMs !== 3_600_000 ? `–${timeOf(occ.endMs)}` : ''}`,
    who, p.repeat ? '🔁' : '', allIn ? 'both in ✓' : mine === 'maybe' ? 'maybe' : mine === 'out' ? 'can’t' : '',
  ].filter(Boolean).join(' · ');
  return (
    <button type="button" class={`pl-ev c-${planColour(p)}${compact ? ' compact' : ''}${mine === 'out' ? ' out' : ''}`} style={style} onClick={onOpen}
      aria-label={`${p.title}, ${whenLabel(occ.startMs, p.allDay)}, ${who}`}>
      <b>{p.emoji ? `${p.emoji} ` : p.kind === 'movie' ? '🎬 ' : ''}{p.title}</b>
      {!compact && <span>{sub}</span>}
    </button>
  );
}

function TaskLine({ t, me, nameOfRoom, onOpen, onToggle, now }: { t: Task; me: string; nameOfRoom(r: string | null): string; onOpen(): void; onToggle(): void; now: number }) {
  return (
    <div class={`pl-task${t.done ? ' done' : ''}`}>
      <button type="button" class={`pl-check${t.done ? ' on' : ''}`} onClick={onToggle} aria-pressed={t.done} aria-label={t.done ? `Mark ${t.title} not done` : `Mark ${t.title} done`}>
        {t.done ? '✓' : ''}
      </button>
      <button type="button" class="pl-task-main" onClick={onOpen}>
        <span class="pl-task-title">{t.title}</span>
        <span class="pl-task-meta">
          {t.roomId && <span class={`pl-chip c-${colourOf(t.roomId)}`}>💬 {nameOfRoom(t.roomId)}</span>}
          {t.roomId && <span>{assignLine(t, me, nameOfRoom(t.roomId))}</span>}
          {t.dueMs != null && !t.done && <span>{carriedLabel(t, now) || (t.dueTime ? whenLabel(t.dueMs, false, now) : whenLabel(t.dueMs, true, now))}</span>}
          {t.steps.length > 0 && <span>☰ {stepsLabel(t.steps)}</span>}
          {isRepeating(t) && <span class="pl-repeat">{repeatBadge(t, now)}</span>}
        </span>
      </button>
    </div>
  );
}

export function assignLine(t: Pick<Task, 'createdBy' | 'assignee' | 'done'>, me: string, them: string): string {
  const who = (u: string) => (u === me ? 'you' : u === 'both' ? 'both of you' : them);
  const from = t.createdBy === me ? 'You' : them;
  return `${from} → ${who(t.assignee)}`;
}

// --------------------------------------------------------------- day

const HOUR = 52;

function DayView({ day, now, me, data, nameOfRoom, onPlan, onTask, onToggle, onSpin }: {
  day: number; now: number; me: string; data: PlannerData; nameOfRoom(r: string | null): string;
  onPlan(o: Occ): void; onTask(t: Task): void; onToggle(t: Task): void; onSpin(): void;
}) {
  const occ = useMemo(() => expand(data.plans, day, addDays(day, 1)), [data.plans, day]);
  const allDay = occ.filter((o) => o.plan.allDay);
  const timed = occ.filter((o) => !o.plan.allDay);
  const cols = useMemo(() => columns(timed), [timed]);
  const due = data.tasks.filter((t) => !t.done && isForMe(t, me) && t.dueMs != null && (sameDay(t.dueMs, day) || (sameDay(day, now) && t.dueMs < day)));
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const first = timed[0] ? new Date(timed[0].startMs).getHours() : sameDay(day, now) ? new Date(now).getHours() - 1 : 8;
    scroller.current?.scrollTo({ top: Math.max(0, Math.min(first, 20) * HOUR - 8) });
  }, [day]);
  const nowTop = sameDay(day, now) ? ((now - day) / 3_600_000) * HOUR : null;
  return (
    <div class="pl-day">
      {allDay.length > 0 && (
        <div class="pl-allday">{allDay.map((o) => <EventChip key={o.plan.id + o.startMs} occ={o} me={me} nameOfRoom={nameOfRoom} onOpen={() => onPlan(o)} />)}</div>
      )}
      <div class="pl-timeline" ref={scroller}>
        <div class="pl-hours" style={{ height: `${24 * HOUR}px` }}>
          {Array.from({ length: 24 }, (_, h) => (
            <div key={h} class="pl-hour" style={{ top: `${h * HOUR}px` }}>
              <span>{h === 0 ? '' : new Date(2000, 0, 1, h).toLocaleTimeString(undefined, { hour: 'numeric' })}</span>
            </div>
          ))}
          {timed.map((o) => {
            const c = cols.get(o) || { col: 0, cols: 1 };
            const top = ((o.startMs - day) / 3_600_000) * HOUR;
            const h = Math.max(26, ((Math.min(o.endMs, addDays(day, 1)) - o.startMs) / 3_600_000) * HOUR - 3);
            return (
              <EventChip key={o.plan.id + o.startMs} occ={o} me={me} nameOfRoom={nameOfRoom} compact={h < 44} onOpen={() => onPlan(o)}
                style={{ position: 'absolute', top: `${top + 1}px`, height: `${h}px`, left: `calc(52px + (100% - 56px) * ${c.col / c.cols})`, width: `calc((100% - 56px) / ${c.cols} - 3px)` }} />
            );
          })}
          {nowTop != null && <div class="pl-now" style={{ top: `${nowTop}px` }} aria-hidden="true" />}
        </div>
      </div>
      {!occ.length && <div class="pl-empty">Nothing planned{sameDay(day, now) ? ' today' : ''}. Tap ＋ to add something.</div>}
      {sameDay(day, now) && data.ready && eveningFree(occ, now, day) && <FreeEvening onSpin={onSpin} />}
      {due.length > 0 && (
        <div class="pl-card">
          <div class="pl-label">Due {sameDay(day, now) ? 'today' : whenLabel(day, true, now).toLowerCase()}</div>
          {due.map((t) => <TaskLine key={t.id} t={t} me={me} now={now} nameOfRoom={nameOfRoom} onOpen={() => onTask(t)} onToggle={() => onToggle(t)} />)}
        </div>
      )}
    </div>
  );
}

// --------------------------------------------------------------- week

function WeekView({ start, now, me, data, nameOfRoom, onPlan, onTask, onDay }: {
  start: number; now: number; me: string; data: PlannerData; nameOfRoom(r: string | null): string;
  onPlan(o: Occ): void; onTask(t: Task): void; onDay(d: number): void;
}) {
  const occ = useMemo(() => expand(data.plans, start, addDays(start, 7)), [data.plans, start]);
  const tasks = data.tasks.filter((t) => !t.done && t.dueMs != null && t.dueMs >= start && t.dueMs < addDays(start, 7));
  return (
    <div class="pl-week">
      {Array.from({ length: 7 }, (_, i) => {
        const d = addDays(start, i);
        const evs = occ.filter((o) => sameDay(o.startMs, d));
        const ts = tasks.filter((t) => sameDay(t.dueMs!, d));
        return (
          <div class="pl-week-row" key={d}>
            <button type="button" class={`pl-week-day${sameDay(d, now) ? ' today' : ''}`} onClick={() => onDay(d)} aria-label={`Open ${new Date(d).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric' })}`}>
              <span>{weekday(d).toUpperCase()}</span><b>{new Date(d).getDate()}</b>
            </button>
            <div class="pl-week-items">
              {!evs.length && !ts.length && <div class="fine pl-nothing">Nothing planned</div>}
              {evs.map((o) => <EventChip key={o.plan.id + o.startMs} occ={o} me={me} nameOfRoom={nameOfRoom} onOpen={() => onPlan(o)} />)}
              {ts.map((t) => (
                <button type="button" key={t.id} class="pl-ev c-plum" onClick={() => onTask(t)}>
                  <b>✅ {t.title}</b><span>Task{t.roomId ? ` · ${assignLine(t, me, nameOfRoom(t.roomId))}` : ''}</span>
                </button>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}

// --------------------------------------------------------------- month

function MonthView({ month, now, selected, me, data, nameOfRoom, contacts, onSelect, onPlan, onTask }: {
  month: number; now: number; selected: number; me: string; data: PlannerData; nameOfRoom(r: string | null): string; contacts: PlanContact[];
  onSelect(d: number): void; onPlan(o: Occ): void; onTask(t: Task): void;
}) {
  const gridStart = startOfWeek(month);
  const weeks = Math.ceil((addDays(addMonths(month, 1), -1) - gridStart) / DAY / 7 + 0.01);
  const end = addDays(gridStart, weeks * 7);
  const occ = useMemo(() => expand(data.plans, gridStart, end), [data.plans, gridStart, end]);
  const byDay = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const o of occ) { const k = dayKey(o.startMs); m.set(k, [...(m.get(k) || []), planColour(o.plan)]); }
    for (const t of data.tasks) if (!t.done && t.dueMs != null) { const k = dayKey(t.dueMs); m.set(k, [...(m.get(k) || []), 'plum']); }
    return m;
  }, [occ, data.tasks]);
  const sel = occ.filter((o) => sameDay(o.startMs, selected));
  const selTasks = data.tasks.filter((t) => !t.done && t.dueMs != null && sameDay(t.dueMs, selected));
  const inMonth = (d: number) => new Date(d).getMonth() === new Date(month).getMonth();
  return (
    <div class="pl-month">
      <div class="pl-card pl-grid" role="grid" aria-label="Month">
        {Array.from({ length: 7 }, (_, i) => <div key={`h${i}`} class="pl-grid-h" role="columnheader">{weekday(addDays(gridStart, i), 'narrow')}</div>)}
        {Array.from({ length: weeks * 7 }, (_, i) => {
          const d = addDays(gridStart, i);
          const dots = [...new Set(byDay.get(dayKey(d)) || [])].slice(0, 3);
          return (
            <button type="button" role="gridcell" key={d} onClick={() => onSelect(d)} aria-selected={sameDay(d, selected)}
              class={`pl-cell${inMonth(d) ? '' : ' other'}${sameDay(d, selected) ? ' on' : ''}${sameDay(d, now) ? ' today' : ''}`}
              aria-label={`${new Date(d).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })}${dots.length ? ', has plans' : ''}`}>
              <b>{new Date(d).getDate()}</b>
              <span class="pl-dots" aria-hidden="true">{dots.map((c) => <i key={c} class={`c-${c}`} />)}</span>
            </button>
          );
        })}
      </div>
      <div class="pl-label">{new Date(selected).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })}</div>
      {!sel.length && !selTasks.length && <div class="fine pl-nothing">Nothing planned</div>}
      {sel.map((o) => <EventChip key={o.plan.id + o.startMs} occ={o} me={me} nameOfRoom={nameOfRoom} onOpen={() => onPlan(o)} />)}
      {selTasks.map((t) => (
        <button type="button" key={t.id} class="pl-ev c-plum" onClick={() => onTask(t)}>
          <b>✅ {t.title}</b><span>Task{t.roomId ? ` · ${assignLine(t, me, nameOfRoom(t.roomId))}` : ''}</span>
        </button>
      ))}
      <div class="pl-legend" aria-label="Colours">
        {contacts.map((c) => <span key={c.roomId}><i class={`c-${colourOf(c.roomId)}`} />{c.name}</span>)}
        <span><i class="c-sage" />Personal</span><span><i class="c-plum" />Tasks</span>
      </div>
    </div>
  );
}

// --------------------------------------------------------------- tasks

function TasksView({ me, now, tasks, nameOfRoom, onOpen, onToggle, onSnooze }: {
  me: string; now: number; tasks: Task[]; nameOfRoom(r: string | null): string;
  onOpen(t: Task): void; onToggle(t: Task): void; onSnooze(t: Task, s: Snooze): void;
}) {
  const [filter, setFilter] = useState<TaskFilter>('all');
  const [menu, setMenu] = useState<Task | null>(null);
  const counts: Record<TaskFilter, number> = {
    all: filterTasks(tasks, 'all', me).length, mine: filterTasks(tasks, 'mine', me).length,
    assigned: filterTasks(tasks, 'assigned', me).length, done: filterTasks(tasks, 'done', me).length,
  };
  const groups = groupTasks(filterTasks(tasks, filter, me), now);
  const LABEL: Record<TaskFilter, string> = { all: 'All', mine: 'For me', assigned: 'I assigned', done: 'Done' };
  return (
    <div class="pl-tasks">
      <div class="pl-filters" role="group" aria-label="Show">
        {(['all', 'mine', 'assigned', 'done'] as TaskFilter[]).map((f) => (
          <button type="button" key={f} class={`pl-filter${filter === f ? ' on' : ''}`} aria-pressed={filter === f} onClick={() => setFilter(f)}>
            {LABEL[f]}{f !== 'done' ? ` ${counts[f]}` : ''}
          </button>
        ))}
      </div>
      {!groups.length && <div class="pl-empty">{filter === 'done' ? 'Nothing finished in the last two weeks.' : 'No tasks. Tap ＋ to add one.'}</div>}
      {groups.map((g) => (
        <div key={g.group} class="pl-group">
          <div class="pl-label">{GROUP_LABEL[g.group]}</div>
          {g.tasks.map((t) => (
            <div class="pl-task-row" key={t.id}
              onContextMenu={(e) => { e.preventDefault(); if (!t.done) setMenu(t); }}>
              <TaskLine t={t} me={me} now={now} nameOfRoom={nameOfRoom} onOpen={() => onOpen(t)} onToggle={() => onToggle(t)} />
              {!t.done && <button type="button" class="pl-more" onClick={() => setMenu(t)} aria-label={`Move ${t.title}`}>⋯</button>}
            </div>
          ))}
        </div>
      ))}
      {menu && (
        <SheetFrame onClose={() => setMenu(null)} label="Move task">
          <div class="sheet-title">Move “{menu.title}”</div>
          <div class="pl-snooze">
            {(['tomorrow', 'weekend', 'nextweek', 'someday'] as Snooze[]).map((s) => (
              <button type="button" key={s} class="btn-ghost" onClick={() => { const t = menu; setMenu(null); onSnooze(t, s); }}>{SNOOZE_LABEL[s]}</button>
            ))}
          </div>
        </SheetFrame>
      )}
    </div>
  );
}

// =============================================================== new / edit

export interface NewInit {
  mode?: 'plan' | 'movie' | 'task';
  roomId?: string | null;
  text?: string;
  src?: MsgLink | null;
  startMs?: number;
  edit?: Plan;
  editTask?: Task;
  /** Locked to this chat (from inside a chat). */
  lockRoom?: boolean;
  tabId?: string;
  /** From the wheel: a Watch list title. */
  mediaId?: string | null;
  /** The text is a title, not words to read a date from. */
  titleOnly?: boolean;
}

/** New plan, movie time or task — with quick add ("Dinner with Sam Friday 7pm"). */
export function NewSheet({ me, contacts, plans, init = {}, lists = [], onDone }: {
  me: string; contacts: PlanContact[]; plans: Plan[]; init?: NewInit; lists?: PlanList[]; onDone(msg: string | null): void;
}) {
  const edit = init.edit || null;
  const editTask = init.editTask || null;
  const [mode, setMode] = useState<'plan' | 'movie' | 'task'>(editTask ? 'task' : edit ? (edit.kind === 'movie' ? 'movie' : 'plan') : init.mode || 'plan');
  const [anniversary, setAnniversary] = useState(edit?.kind === 'anniversary');
  const [big, setBig] = useState(edit?.big ?? false);
  const [taskRep, setTaskRep] = useState<TaskRepeat>({ everyDays: editTask?.everyDays ?? null, weekdays: editTask?.weekdays ?? null });
  const [spin, setSpin] = useState(false);
  const [text, setText] = useState(edit?.title || editTask?.title || init.text || '');
  const [roomId, setRoomId] = useState<string | null>(edit ? edit.roomId : editTask ? editTask.roomId : init.roomId ?? null);
  const start0 = edit?.startMs ?? editTask?.dueMs ?? init.startMs ?? null;
  const [date, setDate] = useState(start0 != null ? dateInput(start0) : '');
  const [time, setTime] = useState(start0 != null && !(edit?.allDay) && (editTask ? editTask.dueTime : true) && (edit || editTask || init.startMs == null) ? timeInput(start0) : '');
  const [allDay, setAllDay] = useState(edit?.allDay ?? false);
  const [repeat, setRepeat] = useState<Repeat | null>(edit?.repeat ?? null);
  const [remind, setRemind] = useState<number | null>(edit ? edit.remind : 60);
  const [place, setPlace] = useState(edit?.place || '');
  const [mediaId, setMediaId] = useState<string | null>(edit?.mediaItemId || init.mediaId || null);
  const [assignee, setAssignee] = useState<string>(editTask?.assignee || (init.roomId ? 'them' : me));
  const [steps, setStepsState] = useState<Step[]>(editTask?.steps || []);
  const [stepDraft, setStepDraft] = useState('');
  const [withTask, setWithTask] = useState('');
  const [withTaskTo, setWithTaskTo] = useState<'me' | 'them' | 'both'>('them');
  const [slots, setSlots] = useState<number[] | null>(null);
  const [voteOn, setVoteOn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [watch, setWatch] = useState<MediaItem[] | null>(null);
  const titleOnly = useRef(!!(edit || editTask || init.titleOnly));

  const contact = roomId ? contacts.find((c) => c.roomId === roomId) || null : null;
  const them = contact?.name || 'them';

  // Quick add: fill the fields from the words, as they're typed.
  const parsed = useMemo(() => parseQuick(text, Date.now(), { contacts: contacts.map((c) => c.name), dayFirst: dayFirst() }), [text, contacts]);
  useEffect(() => {
    if (titleOnly.current) return;
    if (parsed.startMs != null) {
      setDate(dateInput(parsed.startMs));
      setTime(parsed.allDay ? '' : timeInput(parsed.startMs));
      setAllDay(mode !== 'task' && parsed.allDay);
    }
    if (parsed.repeat) setRepeat(parsed.repeat);
    if (parsed.contactName && !init.lockRoom) {
      const c = contacts.find((x) => x.name === parsed.contactName);
      if (c) setRoomId(c.roomId);
    }
  }, [parsed.startMs, parsed.allDay, parsed.repeat, parsed.contactName]);

  // Movie time: pick from the chat's Watch list (only while this sheet is open).
  useEffect(() => {
    if (mode !== 'movie' || !roomId) { setWatch(null); return; }
    return watchMedia(roomId, (items) => setWatch(items.filter((i) => i.kind === 'watch' && i.status !== 'watched')), () => setWatch([]));
  }, [mode, roomId]);

  const title = (titleOnly.current ? text.trim() : parsed.title) || (mode === 'movie' ? 'Movie night' : '');
  const startMs = date ? fromInputs(date, allDay || !time ? null : time) : null;

  const [slotNote, setSlotNote] = useState('');
  const suggest = async () => {
    const from = Date.now();
    const to = addDays(startOfDay(from), 9);
    const busyRanges: [number, number][] = expand(plans, startOfDay(from), to).map((o) => [o.startMs, o.endMs]);
    // Google Calendar busy times: mine, and theirs if they connected and allow it (times only).
    let note = '';
    if (roomId) {
      try {
        const g = await googleBusy(roomId, from, to);
        busyRanges.push(...(g.mine || []), ...(g.theirs || []));
        note = busyLabel(!!g.mine, !!g.theirs, them);
      } catch { /* not set up or offline: Hi's own plans still count */ }
    }
    const s = freeSlots(busyRanges, from, 3);
    setSlots(s);
    setSlotNote(note);
    if (!s.length) setErr('No free evenings in the next week.');
  };

  const save = async () => {
    setErr('');
    if (!title) { setErr(mode === 'task' ? 'What needs doing?' : 'Give it a name.'); return; }
    const scope: Scope = roomId ? { uid: me, roomId } : { uid: me, roomId: null };
    setBusy(true);
    try {
      if (mode === 'task') {
        const who = !roomId ? me : assignee === 'them' ? contact!.uid : assignee === 'both' ? 'both' : assignee === me || assignee === 'me' ? me : assignee;
        if (taskRep.weekdays && !taskRep.weekdays.length) { setErr('Pick the days it repeats on.'); setBusy(false); return; }
        const repeating = !!(taskRep.everyDays || taskRep.weekdays?.length);
        const draft: TaskDraft = {
          title, dueMs: date ? fromInputs(date, time || null) : repeating ? startOfDay(Date.now()) : null, dueTime: !!(date && time), assignee: who,
          everyDays: taskRep.everyDays, weekdays: taskRep.weekdays,
          steps: stepDraft.trim() ? [...steps, { text: stepDraft.trim(), done: false }] : steps,
          planId: editTask?.planId || null, src: editTask?.src || init.src || null,
        };
        if (editTask) { await updateTask(scope, editTask, draft); onDone('Task saved'); }
        else { await createTask(scope, draft, init.tabId); onDone(roomId && who !== me ? `Sent to ${them}` : 'Task added'); }
        return;
      }
      const options = !edit && roomId && voteOn && slots?.length ? slots : null;
      const s0 = options ? options[0] : startMs;
      if (s0 == null) { setErr('Pick a day (or type one, like “Friday 7pm”).'); setBusy(false); return; }
      const item = watch?.find((w) => w.id === mediaId);
      const ann = mode === 'plan' && anniversary;
      const draft: PlanDraft = {
        title: item && mode === 'movie' && !text.trim() ? item.title : title, emoji: mode === 'movie' ? '🎬' : ann ? '💞' : (edit?.emoji === '💞' ? '' : edit?.emoji || ''),
        kind: mode === 'movie' ? 'movie' : ann ? 'anniversary' : 'plan',
        startMs: s0, endMs: edit?.endMs != null && !options ? s0 + (edit.endMs - edit.startMs) : null, allDay: ann || (options ? false : allDay || !time),
        repeat: ann ? 'yearly' : options ? null : repeat, big: ann || big, place: place.trim(), note: edit?.note || '', mediaItemId: mode === 'movie' ? mediaId : null,
        remind, src: edit?.src || init.src || null, options,
      };
      if (edit) { await updatePlan(scope, edit, draft); onDone('Plan saved'); return; }
      const planId = await createPlan(scope, draft, init.tabId);
      if (roomId && withTask.trim()) {
        const who = withTaskTo === 'me' ? me : withTaskTo === 'both' ? 'both' : contact!.uid;
        await createTask(scope, { title: withTask.trim(), dueMs: startOfDay(s0), dueTime: false, assignee: who, steps: [], planId, src: null }, init.tabId);
      }
      onDone(roomId ? (options ? `Sent ${them} ${options.length} times to vote on` : `Sent to ${them}`) : 'Added to your planner');
    } catch (e: any) {
      setErr(e?.message || 'Could not save that.');
      setBusy(false);
    }
  };

  const preview = parsed.understood && !titleOnly.current
    ? `${parsed.startMs != null ? whenLabel(parsed.startMs, parsed.allDay) : ''}${parsed.repeat ? ` · ${REPEAT_LABEL[parsed.repeat].toLowerCase()}` : ''}${parsed.contactName ? ` · with ${parsed.contactName}` : ''}`
    : '';

  if (spin) {
    return (
      <CantDecide me={me} roomId={roomId} lists={lists} onChosen={(o: SpinOpt, from) => {
        titleOnly.current = true;
        setText(o.text);
        if (from === 'watch') { setMode('movie'); setMediaId(o.mediaId || null); }
        setSpin(false);
      }} />
    );
  }

  return (
    <div class="pl-new">
      <div class="sheet-title">{edit ? 'Edit plan' : editTask ? 'Edit task' : 'New'}</div>
      {!edit && !editTask && (
        <div class="segmented" role="tablist" aria-label="What">
          {([['plan', '📅 Plan'], ['movie', '🎬 Movie time'], ['task', '✅ Task']] as const).map(([m, l]) => (
            <button type="button" role="tab" key={m} aria-selected={mode === m} class={mode === m ? 'on' : ''} onClick={() => setMode(m)}>{l}</button>
          ))}
        </div>
      )}
      <label class="sr" for="pl-what">What</label>
      <input id="pl-what" class="field" value={text} autoFocus={!edit && !editTask} autocomplete="off" maxLength={200}
        placeholder={mode === 'task' ? 'Try: Book tickets Thursday' : mode === 'movie' ? 'Movie night Friday 8pm' : 'Try: Dinner with Sam Friday 7pm'}
        onInput={(e) => setText(e.currentTarget.value)} />
      {preview && <div class="pl-parsed" aria-live="polite">✨ {preview}</div>}
      {!edit && !editTask && mode !== 'task' && <button type="button" class="chip-btn pl-spin-btn" onClick={() => setSpin(true)}>🎡 Can’t decide? Spin for it</button>}

      {!init.lockRoom && contacts.length > 0 && (
        <div class="pl-field">
          <span class="field-label">{mode === 'task' ? 'Where' : 'Who’s it with'}</span>
          <div class="pl-pills" role="group" aria-label="Who">
            <button type="button" class={`pl-pill${!roomId ? ' on' : ''}`} aria-pressed={!roomId} onClick={() => setRoomId(null)}>Just me</button>
            {contacts.map((c) => (
              <button type="button" key={c.roomId} class={`pl-pill${roomId === c.roomId ? ' on' : ''}`} aria-pressed={roomId === c.roomId}
                onClick={() => setRoomId(c.roomId)}><i class={`pl-dot c-${colourOf(c.roomId)}`} />{c.name}</button>
            ))}
          </div>
        </div>
      )}

      {mode === 'movie' && (
        <div class="pl-field">
          <span class="field-label">From your Watch list</span>
          {!roomId && <div class="fine">Pick who it’s with to choose from your shared Watch list.</div>}
          {roomId && watch && !watch.length && <div class="fine">Nothing on your Watch list with {them} yet. Type a title above.</div>}
          {watch && watch.length > 0 && (
            <div class="pl-movies" role="group" aria-label="Watch list">
              {watch.slice(0, 12).map((w) => (
                <button type="button" key={w.id} class={`pl-movie${mediaId === w.id ? ' on' : ''}`} aria-pressed={mediaId === w.id}
                  onClick={() => { setMediaId(mediaId === w.id ? null : w.id); if (mediaId !== w.id && !text.trim()) { titleOnly.current = true; setText(w.title); } }}>
                  <span class="pl-poster" style={w.image ? { backgroundImage: `url("${w.image}")` } : undefined}>{w.image ? '' : '▶'}</span>
                  <span>{w.title}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {!(mode !== 'task' && voteOn && slots?.length) && (
        <div class="pl-when">
          <label class="pl-field"><span class="field-label">{mode === 'task' ? 'Due' : 'Day'}</span>
            <input type="date" class="field" value={date} onInput={(e) => { titleOnly.current = true; setDate(e.currentTarget.value); }} /></label>
          {!(mode !== 'task' && allDay) && (
            <label class="pl-field"><span class="field-label">Time{mode === 'task' ? ' (optional)' : ''}</span>
              <input type="time" class="field" value={time} onInput={(e) => { titleOnly.current = true; setTime(e.currentTarget.value); }} /></label>
          )}
        </div>
      )}
      {mode !== 'task' && (
        <div class="pl-opts">
          <label class="pl-toggle"><input type="checkbox" checked={allDay} onChange={(e) => setAllDay(e.currentTarget.checked)} /> All day</label>
          <label class="pl-select"><span class="sr">Repeat</span>
            <select value={repeat || ''} onChange={(e) => setRepeat((e.currentTarget.value || null) as Repeat | null)}>
              <option value="">Doesn’t repeat</option>
              {(['daily', 'weekly', 'monthly', 'yearly'] as Repeat[]).map((r) => <option key={r} value={r}>{REPEAT_LABEL[r]}</option>)}
            </select></label>
          <label class="pl-select"><span class="sr">Reminder</span>
            <select value={remind == null ? '' : String(remind)} onChange={(e) => setRemind(e.currentTarget.value ? Number(e.currentTarget.value) : null)}>
              {[null, 10, 60, 1440].map((m) => <option key={String(m)} value={m == null ? '' : String(m)}>🔔 {REMIND_LABEL(m)}</option>)}
            </select></label>
        </div>
      )}
      {mode !== 'task' && (
        <div class="pl-opts">
          {mode === 'plan' && <label class="pl-toggle"><input type="checkbox" checked={anniversary} onChange={(e) => { setAnniversary(e.currentTarget.checked); if (e.currentTarget.checked) setAllDay(true); }} /> 💞 Anniversary (every year)</label>}
          {!(mode === 'plan' && anniversary) && <label class="pl-toggle"><input type="checkbox" checked={big} onChange={(e) => setBig(e.currentTarget.checked)} /> ⭐ Big plan{roomId ? ' (countdown in the chat)' : ''}</label>}
        </div>
      )}
      {mode === 'plan' && (
        <label class="pl-field"><span class="field-label">Where (optional)</span>
          <input class="field" value={place} maxLength={200} placeholder="Place or link" onInput={(e) => setPlace(e.currentTarget.value)} /></label>
      )}

      {mode !== 'task' && roomId && !edit && (
        <div class="pl-field">
          <button type="button" class="chip-btn pl-suggest" onClick={suggest}>🕐 Suggest times</button>
          {slots && slots.length > 0 && (<>
            <div class="pl-pills" role="group" aria-label="Free times">
              {slots.map((s) => (
                <button type="button" key={s} class={`pl-pill${!voteOn && startMs === s ? ' on' : ''}`}
                  onClick={() => { titleOnly.current = true; setVoteOn(false); setDate(dateInput(s)); setTime(timeInput(s)); setAllDay(false); }}>
                  {whenLabel(s, false)}
                </button>
              ))}
            </div>
            <label class="pl-toggle"><input type="checkbox" checked={voteOn} onChange={(e) => setVoteOn(e.currentTarget.checked)} /> Let {them} vote on these</label>
            <div class="fine">{slotNote || `Free in your planner. ${them}’s own plans stay private, so they pick what works for them.`}</div>
          </>)}
        </div>
      )}

      {mode === 'task' && roomId && (
        <div class="pl-field">
          <span class="field-label">Assign to</span>
          <div class="pl-pills" role="group" aria-label="Assign to">
            {([['me', 'Me'], ['them', them], ['both', 'Both']] as const).map(([k, l]) => {
              const on = k === 'me' ? assignee === me || assignee === 'me' : k === 'them' ? assignee === 'them' || assignee === contact?.uid : assignee === 'both';
              return <button type="button" key={k} class={`pl-pill${on ? ' on' : ''}`} aria-pressed={on} onClick={() => setAssignee(k === 'me' ? me : k)}>{l}</button>;
            })}
          </div>
        </div>
      )}
      {mode === 'task' && <TaskRepeatPicker value={taskRep} onChange={setTaskRep} />}
      {mode === 'task' && (
        <div class="pl-field">
          <span class="field-label">Steps (optional)</span>
          {steps.map((s, i) => (
            <div class="pl-step" key={i}><span>{s.text}</span>
              <button type="button" class="link-btn" onClick={() => setStepsState(steps.filter((_, j) => j !== i))} aria-label={`Remove step ${s.text}`}>✕</button></div>
          ))}
          <form class="pl-step-add" onSubmit={(e) => { e.preventDefault(); if (stepDraft.trim()) { setStepsState([...steps, { text: stepDraft.trim(), done: false }]); setStepDraft(''); } }}>
            <input class="field" value={stepDraft} maxLength={120} placeholder="Add a step" onInput={(e) => setStepDraft(e.currentTarget.value)} />
            <button type="submit" class="chip-btn" disabled={!stepDraft.trim()}>Add</button>
          </form>
        </div>
      )}
      {mode !== 'task' && roomId && !edit && (
        <div class="pl-field">
          <span class="field-label">Task to go with it (optional)</span>
          <input class="field" value={withTask} maxLength={200} placeholder={mode === 'movie' ? 'e.g. Book cinema tickets' : 'e.g. Book a table'} onInput={(e) => setWithTask(e.currentTarget.value)} />
          {withTask.trim() && (
            <div class="pl-pills" role="group" aria-label="Task for">
              {([['me', 'Me'], ['them', them], ['both', 'Both']] as const).map(([k, l]) => (
                <button type="button" key={k} class={`pl-pill${withTaskTo === k ? ' on' : ''}`} aria-pressed={withTaskTo === k} onClick={() => setWithTaskTo(k)}>{l}</button>
              ))}
            </div>
          )}
        </div>
      )}

      {err && <div class="err" role="alert">{err}</div>}
      <button type="button" class="btn-primary" disabled={busy} onClick={save}>
        {edit || editTask ? 'Save' : roomId ? (voteOn && slots?.length && mode !== 'task' ? `Ask ${them} to vote` : `Send to ${them}`) : mode === 'task' ? 'Add task' : 'Add to my planner'}
      </button>
    </div>
  );
}

function dayFirst(): boolean {
  try {
    const parts = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'numeric' }).formatToParts(new Date(2026, 11, 14));
    return parts.findIndex((p) => p.type === 'day') < parts.findIndex((p) => p.type === 'month');
  } catch { return true; }
}

// =============================================================== details

export function PlanDetail({ occ, me, contact, theirTz, onEdit, onOpenChat, onToast, onClose }: {
  occ: Occ; me: string; contact: PlanContact | null; theirTz?: string | null; onEdit(): void; onOpenChat?: () => void; onToast(t: string): void; onClose(): void;
}) {
  const p = occ.plan;
  const scope = scopeOf(me, p);
  const tzLine = contact ? tzPair(occ.startMs, localTz(), theirTz, contact.name) : '';
  const [confirm, setConfirm] = useState(false);
  return (
    <div class="pl-detail">
      <div class={`pl-detail-head c-${planColour(p)}`}>
        <div class="pl-detail-kind">{p.google ? '📆 Google Calendar' : p.kind === 'movie' ? '🎬 Movie time' : p.roomId ? `📅 with ${contact?.name || 'chat'}` : '📅 Personal'}</div>
        <div class="sheet-title">{p.emoji && p.kind !== 'movie' ? `${p.emoji} ` : ''}{p.title}</div>
        <div class="pl-detail-when">{whenLabel(occ.startMs, p.allDay)}{!p.allDay && occ.endMs - occ.startMs !== 3_600_000 ? ` – ${timeOf(occ.endMs)}` : ''}</div>
        {tzLine && <div class="fine">🌍 {tzLine}</div>}
        {p.repeat && <div class="fine">🔁 {REPEAT_LABEL[p.repeat]}</div>}
        {p.remind != null && <div class="fine">🔔 {REMIND_LABEL(p.remind)}</div>}
        {p.note && <div class="fine">{p.note}</div>}
      </div>
      {p.google ? (
        <div class="pl-actions">
          <div class="fine center">From your Google Calendar. Only you can see it in Hi.</div>
          {p.google.link && <a class="btn-ghost" href={p.google.link} target="_blank" rel="noopener noreferrer">Open in Google Calendar</a>}
        </div>
      ) : p.virtual ? (
        <div class="pl-actions">
          <div class="fine center">From {contact?.name || 'their'} profile. 🎉</div>
          <button type="button" class="btn-primary" onClick={onEdit}>Plan something</button>
          {onOpenChat && <button type="button" class="btn-ghost" onClick={onOpenChat}>Open chat</button>}
        </div>
      ) : (<>
      {p.roomId && (
        <RsvpRow plan={p} me={me} them={contact?.name || 'They'} onToast={onToast} />
      )}
      <HowWasIt plan={p} me={me} them={contact?.name || 'They'} msg={null} onToast={onToast} />
      <PlanExtras plan={p} me={me} onToast={onToast} />
      <div class="pl-actions">
        <button type="button" class="btn-ghost" onClick={() => addToCalendar({ ...p, startMs: occ.startMs, endMs: p.endMs != null ? occ.endMs : null })}>Add to my calendar</button>
        <button type="button" class="btn-ghost" onClick={onEdit}>Edit</button>
        {onOpenChat && <button type="button" class="btn-ghost" onClick={onOpenChat}>{p.src ? 'Show the message' : 'Open chat'}</button>}
        {!confirm
          ? <button type="button" class="btn-ghost danger-text" onClick={() => setConfirm(true)}>Delete</button>
          : <button type="button" class="btn-primary danger-bg" onClick={() => deletePlan(scope, p.id).then(() => { onClose(); onToast('Deleted'); }).catch((e) => onToast(e.message))}>
              Delete {p.repeat ? 'every time' : 'it'}{p.roomId ? ` (for both)` : ''}
            </button>}
      </div>
      </>)}
    </div>
  );
}

export function RsvpRow({ plan, me, them, onToast }: { plan: Plan; me: string; them: string; onToast(t: string): void }) {
  const mine = plan.rsvp[me];
  const theirs = Object.entries(plan.rsvp).find(([u]) => u !== me)?.[1];
  return (
    <div class="pl-rsvp">
      <div class="pl-who">
        <span class={`pl-rs ${mine || 'none'}`}>You {mine ? RSVP_MARK[mine] : '· not answered'}</span>
        <span class={`pl-rs ${theirs || 'none'}`}>{them} {theirs ? RSVP_MARK[theirs] : '· not answered'}</span>
      </div>
      <div class="pl-rsvp-btns" role="group" aria-label="Are you going?">
        {(['in', 'maybe', 'out'] as Rsvp[]).map((r) => (
          <button type="button" key={r} class={`pl-pill${mine === r ? ' on' : ''}`} aria-pressed={mine === r}
            onClick={() => setRsvp(plan.roomId!, plan.id, me, r).catch((e) => onToast(e.message))}>{RSVP_LABEL[r]}</button>
        ))}
      </div>
    </div>
  );
}

export function TaskDetail({ task: t, me, contact, onOpenChat, onToast, onClose }: {
  task: Task; me: string; contact: PlanContact | null; onOpenChat?: () => void; onToast(s: string): void; onClose(): void;
}) {
  const scope = scopeOf(me, t);
  const [draft, setDraft] = useState('');
  const [editing, setEditing] = useState(false);
  const now = Date.now();
  if (editing) return <NewSheet me={me} contacts={contact ? [contact] : []} plans={[]} init={{ editTask: t, lockRoom: true }} onDone={(m) => { setEditing(false); if (m) onToast(m); }} />;
  const toggleStep = (i: number) => setSteps(scope, t, t.steps.map((s, j) => (j === i ? { ...s, done: !s.done } : s))).catch((e) => onToast(e.message));
  return (
    <div class="pl-detail">
      <div class="pl-detail-head c-plum">
        <div class="pl-detail-kind">{t.roomId ? `✅ ${assignLine(t, me, contact?.name || 'them')}` : '✅ Personal task'}</div>
        <div class="sheet-title">{t.title}</div>
        <div class="pl-detail-when">{t.done ? `Done${t.doneBy && t.doneBy !== me ? ` by ${contact?.name || 'them'}` : ''} ✓` : t.dueMs != null ? `Due ${whenLabel(t.dueMs, !t.dueTime)}` : 'Someday'}</div>
        {carriedLabel(t, now) && <div class="fine">⏮ {carriedLabel(t, now)}</div>}
        {isRepeating(t) && <div class="fine">🔁 {taskRepeatLabel(t)}{liveStreak(t, now) >= 1 ? ` · 🔥 ${liveStreak(t, now)} in a row` : t.streak > 1 ? ' · streak ended, start a new one' : ''}</div>}
      </div>
      {(t.steps.length > 0 || !t.done) && (
        <div class="pl-steps">
          {t.steps.map((s, i) => (
            <button type="button" key={i} class={`pl-stepline${s.done ? ' done' : ''}`} onClick={() => toggleStep(i)} aria-pressed={s.done}>
              <span class={`pl-check sm${s.done ? ' on' : ''}`} aria-hidden="true">{s.done ? '✓' : ''}</span>{s.text}
            </button>
          ))}
          {!t.done && t.steps.length < 20 && (
            <form class="pl-step-add" onSubmit={(e) => { e.preventDefault(); if (draft.trim()) { setSteps(scope, t, [...t.steps, { text: draft.trim().slice(0, 120), done: false }]).catch((er) => onToast(er.message)); setDraft(''); } }}>
              <input class="field" value={draft} maxLength={120} placeholder="Add a step" onInput={(e) => setDraft(e.currentTarget.value)} />
              <button type="submit" class="chip-btn" disabled={!draft.trim()}>Add</button>
            </form>
          )}
        </div>
      )}
      <div class="pl-actions">
        <button type="button" class="btn-primary" onClick={() => { toggleTask(me, t, onToast); if (!t.done && !isRepeating(t)) onClose(); }}>{t.done ? 'Not done yet' : isRepeating(t) ? '✓ Done for now' : '✓ Done'}</button>
        {!t.done && (
          <div class="pl-pills" role="group" aria-label="Move to">
            {(['tomorrow', 'weekend', 'nextweek', 'someday'] as Snooze[]).map((s) => (
              <button type="button" key={s} class="pl-pill" onClick={() => snoozeTask(scope, t, snoozeTo(s, t, Date.now())).then(() => onToast(`Moved to ${SNOOZE_LABEL[s].toLowerCase()}`)).catch((e) => onToast(e.message))}>{SNOOZE_LABEL[s]}</button>
            ))}
          </div>
        )}
        {canNudge(t, me) && (
          <button type="button" class="btn-ghost" onClick={() => nudge(t.roomId!, t, me).then(() => onToast(`Nudged ${contact?.name || 'them'} 👋`)).catch((e) => onToast(e.message))}>👋 Nudge {contact?.name || 'them'}</button>
        )}
        {t.roomId && t.createdBy === me && !t.done && t.assignee !== me && !canNudge(t, me) && <div class="fine center">Nudged today. You can nudge again tomorrow.</div>}
        <button type="button" class="btn-ghost" onClick={() => setEditing(true)}>Edit</button>
        {onOpenChat && <button type="button" class="btn-ghost" onClick={onOpenChat}>{t.src ? 'Show the message' : 'Open chat'}</button>}
        <button type="button" class="btn-ghost danger-text" onClick={() => deleteTask(scope, t.id).then(() => { onClose(); onToast('Deleted'); }).catch((e) => onToast(e.message))}>Delete</button>
      </div>
    </div>
  );
}

function SettingsSheet({ me, settings, onDone, onToast }: { me: string; settings: PlannerSettings | null; onDone(m: string | null): void; onToast(t: string): void }) {
  const [on, setOn] = useState(settings?.on ?? true);
  const [at, setAt] = useState(settings?.at || '08:00');
  const [review, setReview] = useState(settings?.review ?? true);
  return (
    <div class="pl-new">
      <div class="sheet-title">Planner</div>
      <label class="pl-toggle big"><input type="checkbox" checked={on} onChange={(e) => setOn(e.currentTarget.checked)} /> Morning summary</label>
      <div class="fine">One notification a day: today’s plans, tasks due, and what someone is waiting on you for. Nothing is sent on an empty day.</div>
      {on && <label class="pl-field"><span class="field-label">At</span><input type="time" class="field" value={at} step={900} onInput={(e) => setAt(e.currentTarget.value)} /></label>}
      <label class="pl-toggle big"><input type="checkbox" checked={review} onChange={(e) => setReview(e.currentTarget.checked)} /> Sunday week review</label>
      <div class="fine">Sunday at 7 PM: what got done, what was missed, and what’s coming. One tap moves missed tasks to next week.</div>
      <button type="button" class="btn-primary" onClick={() => setPlannerSettings(me, { on, at: /^\d{2}:\d{2}$/.test(at) ? at : '08:00', tz: localTz(), review }).then(() => onDone('Saved')).catch((e) => onDone(e.message))}>Save</button>
      <hr class="pl-hr" />
      <GcalSettings me={me} onToast={onToast} />
      <hr class="pl-hr" />
      <BirthdaySettings me={me} onToast={onToast} />
      <hr class="pl-hr" />
      <FeedSettings me={me} onToast={onToast} />
    </div>
  );
}

// =============================================================== in a chat

/** The 📅 panel inside a chat: what you two have planned, and your tasks. */
export function ChatPlannerPanel({ me, contact, self, data, onClose, onToast, onJump, header, tabId }: {
  me: string; contact: PlanContact | null; self: boolean; data: PlannerData; onClose(): void; onToast(t: string): void;
  onJump(src: MsgLink): void; header: ComponentChildren; tabId: string;
}) {
  const [sheet, setSheet] = useState<PSheet>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useLayoutEffect(() => {
    const close = () => closeRef.current();
    openOverlay(close);
    return () => forgetOverlay(close);
  }, []);
  const now = useNow();
  const roomId = contact?.roomId || null;
  const shared = data.plans.filter((p) => p.roomId === roomId);
  const upcoming = expand(shared, startOfDay(now), addDays(startOfDay(now), 60)).slice(0, 30);
  const voting = shared.filter((p) => p.options);
  const tasks = data.tasks.filter((t) => t.roomId === roomId);
  const groups = groupTasks(tasks.filter((t) => !t.done || (t.doneAt || 0) > now - 3 * DAY), now);
  const tzs = useMemberTz(roomId ? [roomId] : []);
  const nameOfRoom = () => contact?.name || '';
  const task = sheet?.kind === 'task' ? data.tasks.find((t) => t.id === sheet.id) || null : null;
  const { lists } = useLists(me, roomId ? [roomId] : [], true, !roomId);
  const roomLists = lists.filter((l) => l.roomId === roomId);
  const list = sheet?.kind === 'list' ? lists.find((l) => l.id === sheet.id) || null : null;
  return (
    <section class="media-panel planner-panel" aria-label="Planner">
      <div class="media-top">
        <button type="button" class="back-btn" onClick={() => closeOverlay()} aria-label="Close"><BackIcon /></button>
        <div class="scrap-heading">
          <div class="scrap-h1">Planner</div>
          <div class="scrap-h2">{self || !contact ? 'Just for you' : `with ${contact.name}`}</div>
        </div>
        {header}
      </div>
      <div class="media-body">
        {!data.ready && <div class="fine center">Loading…</div>}
        {voting.length > 0 && <div class="media-label">Picking a time</div>}
        {voting.map((p) => <VoteCard key={p.id} plan={p} me={me} them={contact?.name || 'them'} members={contact ? [me, contact.uid] : [me]} onToast={onToast} />)}
        {data.ready && !upcoming.length && !voting.length && !tasks.length && (
          <div class="media-empty">Nothing planned{contact ? ` with ${contact.name}` : ''} yet. Plans and tasks you make here show in both your planners.</div>
        )}
        {upcoming.length > 0 && <div class="media-label">Coming up</div>}
        {upcoming.map((o) => <EventChip key={o.plan.id + o.startMs} occ={o} me={me} nameOfRoom={nameOfRoom} onOpen={() => setSheet({ kind: 'plan', occ: o })} />)}
        {groups.map((g) => (
          <div key={g.group} class="pl-group">
            <div class="media-label">Tasks · {GROUP_LABEL[g.group]}</div>
            {g.tasks.map((t) => <TaskLine key={t.id} t={t} me={me} now={now} nameOfRoom={nameOfRoom} onOpen={() => setSheet({ kind: 'task', id: t.id })} onToggle={() => toggleTask(me, t, onToast)} />)}
          </div>
        ))}
        <div class="media-label">Lists</div>
        <ListsView lists={roomLists} nameOfRoom={nameOfRoom} onOpen={(l) => setSheet({ kind: 'list', id: l.id, roomId: l.roomId })} onNew={() => setSheet({ kind: 'newlist', roomId })} />
        <button type="button" class="chip-btn pl-spin-btn" onClick={() => setSheet({ kind: 'spin', roomId })}>🎡 Can’t decide? Spin for it</button>
      </div>
      <div class="media-add">
        <button type="button" class="btn-primary pl-new-btn" onClick={() => setSheet({ kind: 'new', init: { roomId, lockRoom: true, tabId } })}>＋ New plan or task</button>
      </div>
      {sheet?.kind === 'new' && (
        <SheetFrame onClose={() => setSheet(null)} label="New">
          <NewSheet me={me} contacts={contact ? [contact] : []} plans={data.plans} init={sheet.init} lists={lists} onDone={(m) => { setSheet(null); if (m) onToast(m); }} />
        </SheetFrame>
      )}
      {sheet?.kind === 'newlist' && (
        <SheetFrame onClose={() => setSheet(null)} label="New list">
          <NewListSheet me={me} contacts={contact ? [contact] : []} roomId={roomId}
            onDone={(m, id, r) => { setSheet(id ? { kind: 'list', id, roomId: r ?? null } : null); if (m) onToast(m); }} />
        </SheetFrame>
      )}
      {sheet?.kind === 'list' && list && (
        <SheetFrame onClose={() => setSheet(null)} label={list.title}>
          <ListSheet me={me} list={list} them={contact?.name || 'them'} onToast={onToast} onClose={() => setSheet(null)} />
        </SheetFrame>
      )}
      {sheet?.kind === 'spin' && (
        <SheetFrame onClose={() => setSheet(null)} label="Can’t decide?">
          <CantDecide me={me} roomId={roomId} lists={lists}
            onChosen={(o, from) => setSheet({ kind: 'new', init: { ...spinInit(o, from, roomId), lockRoom: true, tabId } })} />
        </SheetFrame>
      )}
      {sheet?.kind === 'plan' && (
        <SheetFrame onClose={() => setSheet(null)} label={sheet.occ.plan.title}>
          <PlanDetail occ={liveOcc(sheet.occ, data.plans)} me={me} contact={contact} theirTz={contact ? tzs[contact.uid] : null} onToast={onToast}
            onEdit={() => setSheet({ kind: 'new', init: { edit: sheet.occ.plan, lockRoom: true } })}
            onOpenChat={sheet.occ.plan.src ? () => { const s = sheet.occ.plan.src!; setSheet(null); onJump(s); } : undefined}
            onClose={() => setSheet(null)} />
        </SheetFrame>
      )}
      {sheet?.kind === 'task' && task && (
        <SheetFrame onClose={() => setSheet(null)} label={task.title}>
          <TaskDetail task={task} me={me} contact={contact} onToast={onToast}
            onOpenChat={task.src ? () => { const s = task.src!; setSheet(null); onJump(s); } : undefined}
            onClose={() => setSheet(null)} />
        </SheetFrame>
      )}
    </section>
  );
}

/** Find a time: tap the times that work; the first one you both pick becomes the plan. */
export function VoteCard({ plan, me, them, members, onToast }: { plan: Plan; me: string; them: string; members: string[]; onToast(t: string): void }) {
  const mine = plan.votes[me] || [];
  const theirs = Object.entries(plan.votes).find(([u]) => u !== me)?.[1] || [];
  const pick = (o: number) => {
    const next = mine.includes(o) ? mine.filter((x) => x !== o) : [...mine, o];
    const agreed = agreedOption(plan.options, { ...plan.votes, [me]: next }, members);
    vote(plan.roomId!, plan, me, next, agreed).then(() => { if (agreed) onToast(`It’s a plan: ${whenLabel(agreed, false)}`); }).catch((e) => onToast(e.message));
  };
  return (
    <div class="pl-vote">
      <div class="pl-vote-title">🕐 {plan.title}: when works?</div>
      {(plan.options || []).map((o) => (
        <button type="button" key={o} class={`pl-vote-opt${mine.includes(o) ? ' on' : ''}`} aria-pressed={mine.includes(o)} onClick={() => pick(o)}>
          <span>{whenLabel(o, false)}</span>
          <span class="pl-vote-who">{mine.includes(o) ? 'You ✓' : ''}{mine.includes(o) && theirs.includes(o) ? ' · ' : ''}{theirs.includes(o) ? `${them} ✓` : ''}</span>
        </button>
      ))}
      <div class="fine">Tap every time that works. The first one you both pick becomes the plan.</div>
    </div>
  );
}

// =============================================================== chat card

/** A plan or task card in the chat, kept live from its doc. */
export function PlannerCard({ roomId, planId, taskId, mine, me, them, themUid, theirTz, fallback, msg, onToast, onOpen }: {
  roomId: string; planId?: string; taskId?: string; mine: boolean; me: string; them: string; themUid: string; theirTz: string | null;
  fallback: string; msg?: { tabId: string; msgId: string }; onToast(t: string): void; onOpen(): void;
}) {
  const [doc_, setDoc_] = useState<Plan | Task | null | undefined>(undefined);
  useEffect(() => watchOne(roomId, planId ? 'plans' : 'tasks', (planId || taskId)!, setDoc_), [roomId, planId, taskId]);
  const cls = `bubble pl-card-msg ${mine ? 'mine' : 'theirs'}`;
  if (doc_ === undefined) return <div class={cls}><div class="pl-cm-kind">{fallback}</div></div>;
  if (doc_ === null) return <div class={cls}><div class="pl-cm-kind">{fallback}</div><div class="pl-cm-sub">Removed</div></div>;
  if (planId) {
    const p = doc_ as Plan;
    if (p.options) return <div class={cls}><VoteCard plan={p} me={me} them={them} members={themUid ? [me, themUid] : [me]} onToast={onToast} /></div>;
    const next = expand([p], startOfDay(Date.now()), addDays(Date.now(), 400))[0];
    const at = next?.startMs ?? p.startMs;
    const tzLine = tzPair(at, localTz(), theirTz, them);
    return (
      <div class={cls}>
        <button type="button" class="pl-cm-open" onClick={onOpen}>
          <div class="pl-cm-kind">{p.kind === 'movie' ? '🎬 Movie time' : '📅 Plan'}{p.repeat ? ` · 🔁 ${REPEAT_LABEL[p.repeat].toLowerCase()}` : ''}</div>
          <div class="pl-cm-title">{p.emoji && p.kind !== 'movie' ? `${p.emoji} ` : ''}{p.title}</div>
          <div class="pl-cm-sub">{whenLabel(at, p.allDay)}{p.place ? ` · 📍 ${p.place}` : ''}</div>
          {tzLine && <div class="pl-cm-sub">🌍 {tzLine}</div>}
          {p.checklist.length > 0 && <div class="pl-cm-sub">☑︎ {p.checklist.filter((c) => c.done).length}/{p.checklist.length} on the checklist</div>}
        </button>
        {askHowItWas(p, Date.now()) || p.ratings[me]
          ? <HowWasIt plan={p} me={me} them={them} msg={msg || null} onToast={onToast} />
          : (<>
            <RsvpRow plan={p} me={me} them={them} onToast={onToast} />
            <button type="button" class="pl-cm-cal" onClick={() => addToCalendar({ ...p, startMs: at, endMs: p.endMs != null ? at + (p.endMs - p.startMs) : null })}>Add to my calendar</button>
          </>)}
      </div>
    );
  }
  const t = doc_ as Task;
  const forMe = t.assignee === me || t.assignee === 'both';
  const scope = { uid: me, roomId };
  return (
    <div class={cls}>
      <button type="button" class="pl-cm-open" onClick={onOpen}>
        <div class="pl-cm-kind">✅ {t.done ? 'Done' : forMe && t.createdBy !== me ? 'Task for you' : t.assignee === 'both' ? 'Task for both of you' : `Task · ${assignLine(t, me, them)}`}{isRepeating(t) ? ` · ${repeatBadge(t, Date.now())}` : ''}</div>
        <div class={`pl-cm-title${t.done ? ' struck' : ''}`}>{t.title}</div>
        <div class="pl-cm-sub">
          {t.done ? `${t.doneBy === me ? 'You' : them} finished it ✓` : t.dueMs != null ? `Due ${whenLabel(t.dueMs, !t.dueTime)}` : 'No due date'}
          {t.steps.length ? ` · ☰ ${stepsLabel(t.steps)}` : ''}
          {!t.done && !forMe && ' · waiting'}
        </div>
      </button>
      {!t.done && forMe && (
        <div class="pl-cm-btns">
          <button type="button" class="pl-pill on" onClick={() => setDone(scope, t, true).then(() => onToast('Done ✓')).catch((e) => onToast(e.message))}>✓ Done</button>
          <button type="button" class="pl-pill" onClick={() => snoozeTask(scope, t, snoozeTo('tomorrow', t, Date.now())).then(() => onToast('Moved to tomorrow')).catch((e) => onToast(e.message))}>Tomorrow</button>
        </div>
      )}
      {!t.done && canNudge(t, me) && (
        <div class="pl-cm-btns"><button type="button" class="pl-pill" onClick={() => nudge(roomId, t, me).then(() => onToast(`Nudged ${them} 👋`)).catch((e) => onToast(e.message))}>👋 Nudge</button></div>
      )}
      {t.done && t.doneBy !== me && t.createdBy === me && <div class="pl-cm-sub">🎉</div>}
    </div>
  );
}

export { cardText };
