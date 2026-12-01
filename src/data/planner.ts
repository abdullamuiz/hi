// Planner data: plans and tasks, personal (users/{uid}/…) or shared in a chat (rooms/{id}/…).
// Listeners only run while something on screen needs them (see usePlanner).
import {
  collection, deleteDoc, doc, getDoc, onSnapshot, query, serverTimestamp, setDoc, updateDoc, where, writeBatch,
  type DocumentData, type WriteBatch,
} from 'firebase/firestore';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { db } from '../firebase';
import { addCardMessage } from './messages';
import { FOREVER, OPEN, startOfDay, type MsgLink, type Plan, type PlanKind, type Rsvp, type Step, type Task } from '../lib/planner';
import { isRepeating, nextTaskDue, streakAfter } from '../lib/planextra';
import { localTz, nextRemindAt, type Repeat } from '../lib/recur';

/** Where a plan or task lives: my own planner, or a chat. */
export type Scope = { uid: string; roomId: null } | { uid: string; roomId: string };

const col = (s: Scope, c: 'plans' | 'tasks') => (s.roomId ? collection(db, 'rooms', s.roomId, c) : collection(db, 'users', s.uid, c));
export const newPlanId = (s: Scope) => doc(col(s, 'plans')).id;
export const newTaskId = (s: Scope) => doc(col(s, 'tasks')).id;

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const strOr = (v: unknown, d = '') => (typeof v === 'string' ? v : d);
const linkOf = (v: any): MsgLink | null => (v && typeof v.tabId === 'string' && typeof v.msgId === 'string' ? { tabId: v.tabId, msgId: v.msgId } : null);

export function toPlan(id: string, roomId: string | null, d: DocumentData): Plan {
  return {
    id, roomId,
    title: strOr(d.title, 'Plan'), emoji: strOr(d.emoji), kind: d.kind === 'movie' || d.kind === 'anniversary' ? d.kind : 'plan',
    startMs: num(d.startMs) ?? 0, endMs: num(d.endMs), allDay: d.allDay === true, tz: strOr(d.tz, 'UTC'),
    repeat: ['daily', 'weekly', 'monthly', 'yearly'].includes(d.repeat) ? d.repeat : null,
    place: strOr(d.place), note: strOr(d.note), mediaItemId: typeof d.mediaItemId === 'string' ? d.mediaItemId : null,
    rsvp: d.rsvp && typeof d.rsvp === 'object' ? d.rsvp : {}, remind: num(d.remind), remindAtMs: num(d.remindAtMs),
    untilMs: num(d.untilMs) ?? 0, createdBy: strOr(d.createdBy), src: linkOf(d.src),
    options: Array.isArray(d.options) ? d.options.filter((x: unknown) => typeof x === 'number') : null,
    votes: d.votes && typeof d.votes === 'object' ? d.votes : {},
    big: d.big === true, photoPath: typeof d.photoPath === 'string' ? d.photoPath : null,
    checklist: stepsOf(d.checklist),
    ratings: d.ratings && typeof d.ratings === 'object' ? d.ratings : {},
  };
}

function stepsOf(v: unknown): Step[] {
  return Array.isArray(v) ? v.filter((s: any) => s && typeof s.text === 'string').map((s: any) => ({ text: s.text, done: s.done === true })) : [];
}

export function toTask(id: string, roomId: string | null, d: DocumentData): Task {
  return {
    id, roomId,
    title: strOr(d.title, 'Task'), dueMs: num(d.dueMs), dueTime: d.dueTime === true, assignee: strOr(d.assignee),
    createdBy: strOr(d.createdBy), done: d.done === true, doneAt: num(d.doneAt), doneBy: typeof d.doneBy === 'string' ? d.doneBy : null,
    steps: stepsOf(d.steps),
    planId: typeof d.planId === 'string' ? d.planId : null, src: linkOf(d.src), snoozedFrom: num(d.snoozedFrom),
    nudgedAtMs: d.nudgedAt?.toMillis ? d.nudgedAt.toMillis() : null, closedAtMs: num(d.closedAtMs) ?? OPEN,
    everyDays: num(d.everyDays), weekdays: Array.isArray(d.weekdays) ? d.weekdays.filter((x: unknown) => typeof x === 'number') : null,
    streak: num(d.streak) ?? 0, doneLog: Array.isArray(d.doneLog) ? d.doneLog.filter((x: unknown) => typeof x === 'number') : [],
  };
}

/** Plans that are still running at or after `fromMs` (repeating ones always). */
export function watchPlans(s: Scope, fromMs: number, cb: (p: Plan[]) => void, onError?: (e: Error) => void) {
  return onSnapshot(query(col(s, 'plans'), where('untilMs', '>=', fromMs)),
    (q) => cb(q.docs.map((d) => toPlan(d.id, s.roomId, d.data({ serverTimestamps: 'estimate' })))), onError);
}

/** Open tasks, plus those finished since `sinceMs`. */
export function watchTasks(s: Scope, sinceMs: number, cb: (t: Task[]) => void, onError?: (e: Error) => void) {
  return onSnapshot(query(col(s, 'tasks'), where('closedAtMs', '>=', sinceMs)),
    (q) => cb(q.docs.map((d) => toTask(d.id, s.roomId, d.data({ serverTimestamps: 'estimate' })))), onError);
}

/** ⭐ Big plans in a chat (for the countdown banner). */
export function watchBigPlans(roomId: string, cb: (p: Plan[]) => void, onError?: (e: Error) => void) {
  return onSnapshot(query(collection(db, 'rooms', roomId, 'plans'), where('big', '==', true)),
    (q) => cb(q.docs.map((d) => toPlan(d.id, roomId, d.data({ serverTimestamps: 'estimate' })))), onError);
}

/** One shared plan or task, live (for its card in the chat). null once deleted. */
export function watchOne(roomId: string, c: 'plans' | 'tasks', id: string, cb: (x: Plan | Task | null) => void) {
  return onSnapshot(doc(db, 'rooms', roomId, c, id), (d) => {
    if (!d.exists()) { cb(null); return; }
    const data = d.data({ serverTimestamps: 'estimate' });
    cb(c === 'plans' ? toPlan(d.id, roomId, data) : toTask(d.id, roomId, data));
  }, () => cb(null));
}

// ---------------------------------------------------------------- writing plans

export interface PlanDraft {
  title: string;
  emoji: string;
  kind: PlanKind;
  startMs: number;
  endMs: number | null;
  allDay: boolean;
  repeat: Repeat | null;
  /** ⭐ Show a countdown in the chat. */
  big?: boolean;
  checklist?: Step[];
  place: string;
  note: string;
  mediaItemId: string | null;
  remind: number | null;
  src: MsgLink | null;
  options: number[] | null;
}

/** untilMs (for the range query) and the next reminder. */
function derived(p: Pick<PlanDraft, 'startMs' | 'endMs' | 'allDay' | 'repeat' | 'remind' | 'options'>, tz: string) {
  const until = p.repeat ? FOREVER : p.options ? Math.max(...p.options) : Math.max(p.endMs ?? 0, p.startMs);
  const remindAtMs = p.options ? null : nextRemindAt(p.startMs, p.repeat, p.remind, Date.now(), tz);
  return { untilMs: until, remindAtMs };
}

function planDoc(s: Scope, draft: PlanDraft, tz: string, existing?: Plan) {
  return {
    title: draft.title.trim().slice(0, 120) || 'Plan', emoji: draft.emoji.slice(0, 16), kind: draft.kind,
    startMs: Math.round(draft.startMs), endMs: draft.endMs != null && draft.endMs >= draft.startMs ? Math.round(draft.endMs) : null,
    allDay: draft.allDay, tz, repeat: draft.repeat, place: draft.place.slice(0, 200), note: draft.note.slice(0, 1000),
    mediaItemId: draft.mediaItemId, remind: draft.remind, src: draft.src,
    options: draft.options && draft.options.length ? draft.options.slice(0, 3).map(Math.round) : null,
    rsvp: existing ? existing.rsvp : (s.roomId ? { [s.uid]: 'in' } : {}),
    votes: existing ? existing.votes : (draft.options && s.roomId ? { [s.uid]: draft.options.slice(0, 3).map(Math.round) } : {}),
    big: draft.big ?? existing?.big ?? draft.kind === 'anniversary',
    checklist: (draft.checklist ?? existing?.checklist ?? []).slice(0, 20).map((x) => ({ text: x.text.slice(0, 120), done: x.done })),
    photoPath: existing?.photoPath ?? null, ratings: existing?.ratings ?? {},
    ...derived(draft, tz),
    updatedAt: serverTimestamp(), updatedBy: s.uid,
  };
}

/** Creates a plan. In a chat it also posts a card (same batch). Returns its id. */
export async function createPlan(s: Scope, draft: PlanDraft, tabId = 'general'): Promise<string> {
  const id = newPlanId(s);
  const ref = doc(col(s, 'plans'), id);
  const data = { ...planDoc(s, draft, localTz()), createdBy: s.uid, createdAt: serverTimestamp() };
  if (!s.roomId) {
    await setDoc(ref, data);
    return id;
  }
  const b = writeBatch(db);
  b.set(ref, data);
  await addCardMessage(b, s.roomId, tabId, s.uid, { planId: id }, cardText(draft));
  return id;
}

export async function updatePlan(s: Scope, plan: Plan, draft: PlanDraft) {
  // Keep the creator's time zone unless I moved it (then it's mine).
  const tz = draft.startMs !== plan.startMs || draft.repeat !== plan.repeat ? localTz() : plan.tz;
  await updateDoc(doc(col(s, 'plans'), plan.id), planDoc(s, draft, tz, plan));
}

export const deletePlan = (s: Scope, id: string) => deleteDoc(doc(col(s, 'plans'), id));

export const setRsvp = (roomId: string, planId: string, uid: string, r: Rsvp) =>
  updateDoc(doc(db, 'rooms', roomId, 'plans', planId), { [`rsvp.${uid}`]: r, updatedAt: serverTimestamp(), updatedBy: uid });

/** Find a time: my picks; when we both picked the same one, it becomes the plan's time. */
export async function vote(roomId: string, plan: Plan, uid: string, picks: number[], agreed: number | null) {
  const ref = doc(db, 'rooms', roomId, 'plans', plan.id);
  if (agreed == null) {
    await updateDoc(ref, { [`votes.${uid}`]: picks, updatedAt: serverTimestamp(), updatedBy: uid });
    return;
  }
  const end = plan.endMs != null ? agreed + (plan.endMs - plan.startMs) : null;
  await updateDoc(ref, {
    options: null, votes: {}, startMs: agreed, endMs: end, [`rsvp.${uid}`]: 'in',
    ...derived({ ...plan, startMs: agreed, endMs: end, options: null }, plan.tz),
    updatedAt: serverTimestamp(), updatedBy: uid,
  });
}

/** Change a few details of a plan in place (checklist, photo, ⭐). */
export function patchPlan(s: Scope, planId: string, patch: { checklist?: Step[]; photoPath?: string | null; big?: boolean }) {
  return updateDoc(doc(col(s, 'plans'), planId), { ...patch, updatedAt: serverTimestamp(), updatedBy: s.uid });
}

/** How was it? 1–5 stars, mine only. */
export const ratePlan = (roomId: string, planId: string, uid: string, n: number) =>
  updateDoc(doc(db, 'rooms', roomId, 'plans', planId), { [`ratings.${uid}`]: Math.max(1, Math.min(5, Math.round(n))), updatedAt: serverTimestamp(), updatedBy: uid });

export function cardText(d: Pick<PlanDraft, 'title' | 'emoji' | 'kind'>): string {
  const e = d.emoji || (d.kind === 'movie' ? '🎬' : d.kind === 'anniversary' ? '💞' : '📅');
  return `${e} ${d.title.trim() || 'Plan'}`.slice(0, 200);
}

// ---------------------------------------------------------------- writing tasks

export interface TaskDraft {
  title: string;
  dueMs: number | null;
  dueTime: boolean;
  assignee: string;
  steps: Step[];
  planId: string | null;
  src: MsgLink | null;
  /** Repeating: every N days or on these weekdays. */
  everyDays?: number | null;
  weekdays?: number[] | null;
}

function taskDoc(s: Scope, d: TaskDraft) {
  const days = d.weekdays && d.weekdays.length ? [...new Set(d.weekdays)].filter((x) => x >= 0 && x <= 6).sort() : null;
  return {
    everyDays: days ? null : d.everyDays && d.everyDays > 0 ? Math.min(365, Math.round(d.everyDays)) : null,
    weekdays: days,
    title: d.title.trim().slice(0, 200) || 'Task', dueMs: d.dueMs != null ? Math.round(d.dueMs) : null, dueTime: d.dueTime,
    assignee: s.roomId ? d.assignee : s.uid, steps: d.steps.slice(0, 20).map((x) => ({ text: x.text.slice(0, 120), done: x.done })),
    planId: d.planId, src: d.src, updatedAt: serverTimestamp(), updatedBy: s.uid,
  };
}

export async function createTask(s: Scope, d: TaskDraft, tabId = 'general', opts: { card?: boolean; batch?: WriteBatch } = {}): Promise<string> {
  const id = newTaskId(s);
  const ref = doc(col(s, 'tasks'), id);
  const data = {
    ...taskDoc(s, d), createdBy: s.uid, createdAt: serverTimestamp(), done: false, doneAt: null, doneBy: null,
    snoozedFrom: null, nudgedAt: null, closedAtMs: OPEN, streak: 0, doneLog: [],
  };
  const b = opts.batch || writeBatch(db);
  b.set(ref, data);
  if (s.roomId && opts.card !== false) {
    await addCardMessage(b, s.roomId, tabId, s.uid, { taskId: id }, `✅ ${data.title}`.slice(0, 200), !opts.batch);
  } else if (!opts.batch) await b.commit();
  return id;
}

/** A movie/plan with a task to go with it ("Book tickets → Sam"), one card for each. */
export async function createPlanWithTask(s: Scope & { roomId: string }, plan: PlanDraft, task: TaskDraft, tabId = 'general') {
  const planId = await createPlan(s, plan, tabId);
  await createTask(s, { ...task, planId }, tabId);
  return planId;
}

export const updateTask = (s: Scope, t: Task, d: TaskDraft) => updateDoc(doc(col(s, 'tasks'), t.id), taskDoc(s, d));

export function setDone(s: Scope, t: Task, done: boolean) {
  const now = Date.now();
  // A repeating task rolls on to its next day instead (and keeps its streak going).
  if (done && isRepeating(t)) {
    return updateDoc(doc(col(s, 'tasks'), t.id), {
      dueMs: nextTaskDue(t, now), streak: streakAfter(t.streak, t.dueMs, now), doneLog: [...t.doneLog, now].slice(-30),
      doneAt: now, doneBy: s.uid, snoozedFrom: null, updatedAt: serverTimestamp(), updatedBy: s.uid,
    });
  }
  return updateDoc(doc(col(s, 'tasks'), t.id), {
    done, doneAt: done ? now : null, doneBy: done ? s.uid : null, closedAtMs: done ? now : OPEN,
    doneLog: done ? [...t.doneLog, now].slice(-30) : t.doneLog.filter((x) => x !== t.doneAt),
    updatedAt: serverTimestamp(), updatedBy: s.uid,
  });
}

export const snoozeTask = (s: Scope, t: Task, dueMs: number | null) =>
  updateDoc(doc(col(s, 'tasks'), t.id), { dueMs, snoozedFrom: t.dueMs, updatedAt: serverTimestamp(), updatedBy: s.uid });

export const setSteps = (s: Scope, t: Task, steps: Step[]) =>
  updateDoc(doc(col(s, 'tasks'), t.id), { steps, updatedAt: serverTimestamp(), updatedBy: s.uid });

/** 👋 a gentle reminder to the other person (once a day; the server sends the push). */
export const nudge = (roomId: string, t: Task, uid: string) =>
  updateDoc(doc(db, 'rooms', roomId, 'tasks', t.id), { nudgedAt: serverTimestamp(), updatedAt: serverTimestamp(), updatedBy: uid });

export const deleteTask = (s: Scope, id: string) => deleteDoc(doc(col(s, 'tasks'), id));

export const canNudge = (t: Task, me: string, now = Date.now()) =>
  !!t.roomId && t.createdBy === me && t.assignee !== me && !t.done && (t.nudgedAtMs == null || now - t.nudgedAtMs > 24 * 3_600_000);

// ---------------------------------------------------------------- settings

/** Morning summary (on, at HH:MM) and the Sunday-evening week review. */
export interface PlannerSettings { on: boolean; at: string; tz: string; review: boolean }
const SETTINGS_KEY = 'hi.planner.settings';

/** Morning summary is on at 8:00 by default. Written once per device (keeps the time zone current). */
export async function ensurePlannerSettings(uid: string): Promise<PlannerSettings> {
  const tz = localTz();
  try {
    const cached = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null');
    if (cached && cached.uid === uid && cached.tz === tz && cached.s?.review != null) return cached.s;
  } catch { /* ignore */ }
  const snap = await getDoc(doc(db, 'users', uid));
  const cur = snap.data()?.planner;
  const s: PlannerSettings = { on: cur?.on ?? true, at: typeof cur?.at === 'string' ? cur.at : '08:00', tz, review: cur?.review ?? true };
  if (!cur || cur.tz !== tz || cur.review == null) await setDoc(doc(db, 'users', uid), { planner: { ...(cur || {}), ...s } }, { merge: true });
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify({ uid, tz, s })); } catch { /* ignore */ }
  return s;
}

export async function setPlannerSettings(uid: string, s: PlannerSettings) {
  await setDoc(doc(db, 'users', uid), { planner: s }, { merge: true });
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify({ uid, tz: s.tz, s })); } catch { /* ignore */ }
}

// ---------------------------------------------------------------- hook

export interface PlannerData {
  plans: Plan[];
  tasks: Task[];
  /** All listeners have answered at least once. */
  ready: boolean;
}

/**
 * Plans and tasks from my own planner plus every given chat. `fromMs` is the earliest day
 * on screen; finished tasks show for two weeks.
 */
export function usePlanner(uid: string, roomIds: string[], fromMs: number, on = true, personal = true): PlannerData {
  const [plans, setPlans] = useState<Record<string, Plan[]>>({});
  const [tasks, setTasks] = useState<Record<string, Task[]>>({});
  const key = roomIds.join(',');
  // Re-listen only when the window moves to an earlier day than the one we have.
  const from = startOfDay(fromMs);
  useEffect(() => {
    if (!on) return;
    const scopes: Scope[] = [...(personal ? [{ uid, roomId: null } as Scope] : []), ...roomIds.map((r) => ({ uid, roomId: r }))];
    const since = startOfDay(Date.now()) - 14 * 86_400_000;
    const offs = scopes.flatMap((s) => {
      const k = s.roomId || '_me';
      return [
        watchPlans(s, from, (p) => setPlans((cur) => ({ ...cur, [k]: p })), () => setPlans((cur) => ({ ...cur, [k]: cur[k] || [] }))),
        watchTasks(s, since, (t) => setTasks((cur) => ({ ...cur, [k]: t })), () => setTasks((cur) => ({ ...cur, [k]: cur[k] || [] }))),
      ];
    });
    return () => offs.forEach((o) => o());
  }, [uid, key, from, on, personal]);
  return useMemo(() => {
    const keys = [...(personal ? ['_me'] : []), ...roomIds];
    return {
      plans: keys.flatMap((k) => plans[k] || []),
      tasks: keys.flatMap((k) => tasks[k] || []),
      ready: keys.every((k) => plans[k] && tasks[k]),
    };
  }, [plans, tasks, key, personal]);
}
