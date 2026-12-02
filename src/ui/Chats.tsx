import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { FlameIcon, listStreak } from './Memories';
import type { User } from 'firebase/auth';
import { declineInvite, joinRoom, makeSelfRoom, watchMembers } from '../data/rooms';
import { useNotes, useThread } from '../data/notes';
import { acceptRequest, cancelRequest, declineRequest, ensureUsername, settleRequestRoom, watchRequests, type ChatRequest } from '../data/people';
import { leftLabel } from '../lib/notes';
import { setContact, unblock, type Blocked, type ContactPrefs, type Profile as ProfileT } from '../data/profile';
import { readUpTo, useMyReads } from '../data/delivery';
import { isMuted, muteFor, muteLabel } from '../lib/schedule';
import { MuteSheet } from './Delivery';
import { displayName, noteLabel } from '../lib/profile';
import { Avatar, DeleteAccountSheet, ProfileForm, useProfile } from './Profile';
import { enablePush, pushStatus, type PushStatus } from '../data/push';
import { chooseTheme } from '../data/prefs';
import { currentPrefs, onThemeChange, type ThemePrefs } from '../lib/themes';
import { firstName } from '../lib/names';
import { dayLabel } from '../lib/time';
import type { Member, Room } from '../types';
import { AddContactSheet } from './AddContactSheet';
import { SettingsSheet } from './Sheets';
import { SheetFrame } from './SheetFrame';
import { usePullToRefresh } from './PullToRefresh';
import { ModeToggle } from './ModeToggle';
import { Logo, MoodIcon, MOODS, PlusIcon, SearchIcon, SettingsIcon } from './icons';
import { SearchSheet } from './Search';
import { onPlannerRequest, requestJump, takePlanner } from '../lib/jump';
import { InstallBanner } from './Install';
import { myMoves, roomThreadsSeen, threadDot } from '../lib/moves';
import { ensurePlannerSettings, usePlanner, type PlannerSettings } from '../data/planner';
import { watchProfile } from '../data/profile';
import { watchRequestRooms } from '../data/people';
import { addDays, countdown, expand, isForMe, nextOf, nextUp, startOfDay, timeOf, todaySummary, colourOf, type Occ, type Plan, type Task } from '../lib/planner';
import { PlannerScreen, useNow, type PlanContact } from './Planner';
import { takeGcalReturn, useGcal, useGoogleEvents } from '../data/gcal';
import { googlePlans, planColour } from '../lib/gcal';
import { birthdayPlan, validBirthday, type Birthday } from '../lib/planextra';

interface Props {
  user: User;
  profile: ProfileT | null | undefined;
  rooms: Room[];
  contacts: Record<string, ContactPrefs>;
  blocked: Blocked[];
  /** Rooms that invited my e-mail and that I haven't joined. */
  invites: Room[];
  onOpen(roomId: string): void;
  /** Invite opened from its notification: scrolled to and highlighted. */
  focusInvite?: string | null;
}

type Sheet =
  | null
  | { kind: 'add' }
  | { kind: 'invite'; roomId: string }
  | { kind: 'settings' }
  | { kind: 'profile' }
  | { kind: 'delete-account' }
  | { kind: 'mute'; uid: string; name: string }
  | { kind: 'search' };

const ms = (t: { toMillis(): number } | null | undefined) => (t ? t.toMillis() : 0);
const sortKey = (r: Room) => ms(r.lastMessage?.at) || ms(r.createdAt) || Date.now();
/** Notes to self first, then the newest chats. */
export const sortChats = (rooms: Room[]) => [...rooms].sort((a, b) => (Number(b.self) - Number(a.self)) || (sortKey(b) - sortKey(a)));

/** Home: every chat (one per contact), invitations, and "+ Add contact". */
export function Chats({ user, profile, rooms, invites, contacts, blocked, onOpen, focusInvite }: Props) {
  const [sheet, setSheet] = useState<Sheet>(null);
  const [toast, setToast] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');
  const [theme, setTheme] = useState<ThemePrefs>(currentPrefs);
  const [push, setPush] = useState<PushStatus>('unsupported');
  const scroller = useRef<HTMLElement>(null);
  const pull = usePullToRefresh(scroller);
  useEffect(() => onThemeChange((p) => setTheme(p)), []);
  useEffect(() => { pushStatus().then(setPush); }, []);

  const sorted = useMemo(() => sortChats(rooms), [rooms]);
  const contactCount = rooms.filter((r) => !r.self).length;
  // People I already have a full chat with (to avoid a second chat with them).
  const partnerOf = useMemo(() => {
    const m = new Map<string, string>();
    rooms.forEach((r) => { if (r.members.length === 2) m.set(r.members.find((u) => u !== user.uid)!, r.id); });
    return m;
  }, [rooms, user.uid]);

  function flash(msg: string) {
    setToast(msg);
    setTimeout(() => setToast((t) => (t === msg ? '' : t)), 3500);
  }

  async function accept(r: Room) {
    setErr('');
    setBusy(r.id);
    try { await joinRoom(r.id, user); onOpen(r.id); } catch (e: any) { setErr(e?.message || 'Could not join.'); } finally { setBusy(''); }
  }
  async function decline(r: Room) {
    setBusy(r.id);
    try { await declineInvite(r.id); } catch (e: any) { setErr(e?.message || 'Could not decline.'); } finally { setBusy(''); }
  }

  const partners = useMemo(() => sorted
    .filter((r) => !r.self)
    .map((r) => ({ roomId: r.id, uid: r.members.find((u) => u !== user.uid) || '' }))
    .filter((x) => x.uid), [sorted, user.uid]);

  // Everyone gets an @username (from their Google e-mail) the first time the app opens.
  const claimed = useRef(false);
  useEffect(() => {
    if (profile === undefined || profile?.username || claimed.current) return;
    claimed.current = true;
    ensureUsername(user, profile?.username, profile?.name || null).catch(() => { claimed.current = false; });
  }, [profile, user]);

  // Chat requests: to me (Accept / Decline) and from me (waiting).
  const [incoming, setIncoming] = useState<ChatRequest[]>([]);
  const [outgoing, setOutgoing] = useState<ChatRequest[] | null>(null);
  useEffect(() => watchRequests(user.uid, 'to', setIncoming), [user.uid]);
  useEffect(() => watchRequests(user.uid, 'from', setOutgoing), [user.uid]);
  // A request of mine that's gone: joined → keep the chat; declined → remove the empty room.
  const requestRooms = profileRequestRooms(rooms, user.uid);
  useEffect(() => {
    if (!outgoing) return;
    for (const r of rooms) {
      if (r.self || r.owner !== user.uid || !requestRooms.has(r.id) || outgoing.some((o) => o.roomId === r.id)) continue;
      settleRequestRoom(user.uid, r.id, r.members.length > 1);
    }
  }, [outgoing, rooms]);
  async function acceptReq(r: ChatRequest) {
    setBusy(r.id);
    try { await acceptRequest(r, user); onOpen(r.roomId); } catch (e: any) { setErr(e?.message || 'Could not accept.'); } finally { setBusy(''); }
  }

  const reads = useMyReads(user.uid);

  // ---- planner: my plans + every chat's shared ones (small, filtered listeners)
  // null = closed; '1' = the planner; 'review' = the planner with the week review open.
  const [planner, setPlanner] = useState<string | null>(() => takePlanner());
  useEffect(() => {
    const off = onPlannerRequest(() => { const w = takePlanner(); if (w) setPlanner(w); });
    // A request made between this list's first render and now (e.g. ?planner= on a fresh load).
    const w = takePlanner();
    if (w) setPlanner(w);
    return off;
  }, []);
  const [planFrom, setPlanFrom] = useState(() => startOfDay(Date.now()));
  const [plannerSettings, setPlannerSettings] = useState<PlannerSettings | null>(null);
  useEffect(() => { ensurePlannerSettings(user.uid).then(setPlannerSettings).catch(() => {}); }, [user.uid]);
  const { names, birthdays } = usePartnerNames(partners.map((p) => p.uid));
  const planContacts: PlanContact[] = useMemo(() => partners.map((p) => ({
    roomId: p.roomId, uid: p.uid, name: displayName(contacts[p.uid]?.nickname, names[p.uid], '', 'Friend'),
  })), [partners, names, contacts]);
  const planLive = usePlanner(user.uid, partners.map((p) => p.roomId), planFrom);
  // Contacts' birthdays (the ones they chose to share) show as yearly all-day plans.
  const bdays = useMemo(() => planContacts.flatMap((c) => {
    const b = birthdays[c.uid];
    return b ? [birthdayPlan(c.uid, c.roomId, c.name, b)] : [];
  }), [planContacts, birthdays]);
  const plan = useMemo(() => (bdays.length ? { ...planLive, plans: [...planLive.plans, ...bdays] } : planLive), [planLive, bdays]);
  // Google Calendar events: only on this phone, only while the planner is open.
  const gcal = useGcal(user.uid);
  const gTo = addDays(startOfDay(Date.now()), 100);
  const gEvents = useGoogleEvents(!!planner && !!gcal?.connected, Math.max(planFrom, gTo - 125 * 86_400_000), gTo, gcal?.show.join(',') || '');
  // The Today card's countdown also uses the next 8 days of Google events (cached for 5 minutes).
  const g0 = startOfDay(Date.now());
  const gSoon = useGoogleEvents(!planner && !!gcal?.connected, g0, addDays(g0, 8), `soon:${gcal?.show.join(',') || ''}`);
  const todayPlans = useMemo(() => {
    const g = planner ? gEvents : gSoon;
    return g.length ? [...plan.plans, ...googlePlans(g)] : plan.plans;
  }, [plan.plans, gEvents, gSoon, planner]);
  const plannerData = useMemo(() => (gEvents.length ? { ...plan, plans: [...plan.plans, ...googlePlans(gEvents)] } : plan), [plan, gEvents]);
  // Back from Google's permission page (?planner=settings&gcal=…).
  useEffect(() => {
    const r = takeGcalReturn();
    if (r === 'connected') flash('Google Calendar connected');
    else if (r === 'cancelled') flash('Google Calendar wasn’t connected');
    else if (r) flash('Connecting Google Calendar didn’t work. Try again.');
  }, []);
  const nowMin = useNow();
  const chips = useMemo(() => rowChips(plan.plans, plan.tasks, user.uid, nowMin), [plan.plans, plan.tasks, user.uid, nowMin]);

  const managed = sheet?.kind === 'invite' ? rooms.find((r) => r.id === sheet.roomId) : undefined;

  return (
    <div class="app">
      <header class="hdr">
        <Logo size={40} />
        <div class="hdr-text"><div class="hdr-name">Chats</div></div>
        <div class="hdr-actions">
          <button type="button" class="icon-btn me-btn" onClick={() => { const self = rooms.find((r) => r.self); if (self) onOpen(self.id); else setSheet({ kind: 'profile' }); }} aria-label="Your note and Notes to self">
            <Avatar profile={profile} name={profile?.name || user.displayName || user.email || '?'} size={34} />
          </button>
          <button type="button" class="pl-open-btn" onClick={() => setPlanner('1')} aria-label="Open your planner">📅 <span>Planner</span></button>
          <ModeToggle uid={user.uid} />
          {rooms.length > 0 && (
            <button type="button" class="icon-btn" onClick={() => setSheet({ kind: 'search' })} aria-label="Search all chats"><SearchIcon size={20} /></button>
          )}
          <button type="button" class="icon-btn" onClick={() => setSheet({ kind: 'settings' })} aria-label="Settings"><SettingsIcon /></button>
        </div>
      </header>

      <main class="feed" ref={scroller}>
        {pull}
        <div class="feed-inner chats">
          {err && <div class="err" role="alert">{err}</div>}
          <InstallBanner />

          {plan.ready && <TodayCard plans={todayPlans} tasks={plan.tasks} me={user.uid} now={nowMin} nameOf={(r) => planContacts.find((c) => c.roomId === r)?.name || ''} onOpen={() => setPlanner('1')} />}

          {incoming.map((r) => <RequestCard key={r.id} req={r} busy={busy === r.id} existing={partnerOf.get(r.from)}
            onAccept={() => acceptReq(r)} onOpen={(id) => { declineRequest(r).catch(() => {}); onOpen(id); }}
            onDecline={() => declineRequest(r).catch((e) => setErr(e.message))} />)}

          {invites.map((r) => {
            const existing = partnerOf.get(r.owner);
            const who = firstName(r.ownerName, 'Someone');
            return (
              <div class={`card invite-card${focusInvite === r.id ? ' flash' : ''}`} key={r.id} id={`invite-${r.id}`}
                ref={(el) => { if (el && focusInvite === r.id) el.scrollIntoView({ block: 'center' }); }}>
                <h2>{who} invited you</h2>
                <p class="lede">{existing ? `You already have a chat with ${who}.` : 'A private chat for just the two of you.'}</p>
                <div class="btn-row">
                  {existing
                    ? <button type="button" class="btn-primary" onClick={() => onOpen(existing)}>Open chat</button>
                    : <button type="button" class="btn-primary" disabled={busy === r.id} onClick={() => accept(r)}>Accept</button>}
                  <button type="button" class="btn-ghost" disabled={busy === r.id} onClick={() => decline(r)}>Decline</button>
                </div>
              </div>
            );
          })}

          {contactCount === 0 && invites.length === 0 && (
            <div class="card">
              <h2>Start your first chat</h2>
              <p class="lede">Add a contact and send them the invite link. Each chat is private, just the two of you.</p>
              <button type="button" class="btn-primary" onClick={() => setSheet({ kind: 'add' })}>Add a contact</button>
            </div>
          )}

          {sorted.length > 0 && (
            <ul class="chat-list" aria-label="Your chats">
              {sorted.map((r) => (
                <ChatRow key={r.id} room={r} me={user.uid} contacts={contacts} reads={reads} chips={chips.get(r.id)}
                  request={outgoing?.find((o) => o.roomId === r.id)}
                  onCancelRequest={(o) => cancelRequest(user.uid, o).then(() => flash('Request cancelled')).catch((e) => flash(e.message))}
                  onOpen={() => onOpen(r.id)} onInvite={() => setSheet({ kind: 'invite', roomId: r.id })}
                  onMute={(uid, name) => setSheet({ kind: 'mute', uid, name })} />
              ))}
            </ul>
          )}
        </div>
      </main>

      <footer class="composer chats-foot">
        <button type="button" class="btn-primary add-contact" onClick={() => setSheet({ kind: 'add' })}>
          <PlusIcon /> Add contact
        </button>
      </footer>

      {sheet && (
        <SheetFrame onClose={() => setSheet(null)} label={SHEET_LABEL[sheet.kind]}>
          {sheet.kind === 'profile' && (<>
            <div class="sheet-title">Your profile</div>
            <ProfileForm user={user} profile={profile} roomIds={rooms.map((r) => r.id)} submitLabel="Save"
              onSaved={() => { setSheet(null); flash('Profile saved'); }} />
          </>)}
          {sheet.kind === 'delete-account' && <DeleteAccountSheet user={user} onCancel={() => setSheet(null)} />}
          {sheet.kind === 'search' && (
            <SearchSheet
              me={user.uid}
              global
              scope={rooms.filter((r) => r.self || r.members.length === 2 || r.left).map((r) => {
                if (r.self) return { roomId: r.id, name: 'Notes to self' };
                const uid = r.members.find((u) => u !== user.uid) || (r.left && r.left !== user.uid ? r.left : '');
                return { roomId: r.id, name: (uid && contacts[uid]?.nickname) || '' };
              })}
              onOpen={(j) => { setSheet(null); requestJump(j); onOpen(j.roomId); }}
            />
          )}
          {sheet.kind === 'mute' && (
            <MuteSheet name={sheet.name} state={contacts[sheet.uid] || {}} onPick={(c) => {
              const uid = sheet.uid;
              setSheet(null);
              setContact(user.uid, uid, muteFor(c)).then(() => flash(c === 'off' ? 'Unmuted' : 'Muted')).catch((e) => flash(e.message));
            }} />
          )}
          {sheet.kind === 'add' && (
            <AddContactSheet user={user} onToast={flash} onClose={() => setSheet(null)} myName={profile?.name || user.displayName || ''}
              partnerOf={partnerOf} pending={(outgoing || []).map((o) => o.to)}
              onOpenChat={(id) => { setSheet(null); onOpen(id); }} />
          )}
          {sheet.kind === 'invite' && managed && (
            <AddContactSheet user={user} room={managed} onToast={flash} onClose={() => setSheet(null)}
              onMakeSelf={async () => { await makeSelfRoom(managed, user.uid); flash('This is now your Notes to self'); }} />
          )}
          {sheet.kind === 'settings' && (
            <SettingsSheet
              user={user}
              prefs={theme}
              onTheme={(t) => { setTheme(t); chooseTheme(user.uid, t); }}
              push={push}
              blocked={blocked}
              onUnblock={(uid) => unblock(user.uid, uid).then(() => flash('Unblocked')).catch((e) => flash(e.message))}
              onEditProfile={() => setSheet({ kind: 'profile' })}
              onDeleteAccount={() => setSheet({ kind: 'delete-account' })}
              onToast={flash}
              onPush={async () => {
                try { await enablePush(user.uid); setPush('granted'); flash('Notifications on.'); } catch (e: any) { setPush(await pushStatus()); flash(e?.message || 'Could not turn on notifications.'); }
              }}
            />
          )}
        </SheetFrame>
      )}
      {planner && (
        <PlannerScreen me={user.uid} contacts={planContacts} data={plannerData} settings={plannerSettings} initialView={planner === 'review' ? 'review' : planner === 'settings' ? 'settings' : 'day'}
          onRange={(ms) => setPlanFrom((cur) => (ms < cur ? ms : cur))}
          onClose={() => { setPlanner(null); setPlanFrom(startOfDay(Date.now())); }}
          onToast={flash}
          onOpenChat={(roomId, src) => {
            if (src) requestJump({ roomId, tabId: src.tabId, msgId: src.msgId, atMs: 0 });
            setPlanner(null);
            onOpen(roomId);
          }} />
      )}
      {toast && <div class="toast" role="status">{toast}</div>}
    </div>
  );
}

/** Profile names (and shared birthdays) of the people I chat with (for the planner). */
function usePartnerNames(uids: string[]): { names: Record<string, string>; birthdays: Record<string, Birthday> } {
  const [names, setNames] = useState<Record<string, string>>({});
  const [birthdays, setBirthdays] = useState<Record<string, Birthday>>({});
  const key = uids.join(',');
  useEffect(() => {
    const offs = uids.map((u) => watchProfile(u, (p) => {
      setNames((cur) => (cur[u] === (p?.name || '') ? cur : { ...cur, [u]: p?.name || '' }));
      const b = p?.birthday && validBirthday(p.birthday) ? p.birthday : null;
      setBirthdays((cur) => {
        const was = cur[u];
        if ((!was && !b) || (was && b && was.m === b.m && was.d === b.d)) return cur;
        const next = { ...cur };
        if (b) next[u] = b; else delete next[u];
        return next;
      });
    }));
    return () => offs.forEach((o) => o());
  }, [key]);
  return { names, birthdays };
}

interface RowChips { next: number | null; forMe: number }

/** "📅 Fri" (next shared plan within a week) and "✅ 1 for you" (open tasks for me) per chat. */
function rowChips(plans: Plan[], tasks: Task[], me: string, now: number): Map<string, RowChips> {
  const out = new Map<string, RowChips>();
  const get = (r: string) => out.get(r) || { next: null, forMe: 0 };
  const horizon = addDays(startOfDay(now), 7);
  for (const p of plans) {
    if (!p.roomId) continue;
    const n = nextOf(p, now);
    if (n == null || n >= horizon) continue;
    const c = get(p.roomId);
    if (c.next == null || n < c.next) out.set(p.roomId, { ...c, next: n });
  }
  for (const t of tasks) {
    if (!t.roomId || t.done || !isForMe(t, me)) continue;
    const c = get(t.roomId);
    out.set(t.roomId, { ...c, forMe: c.forMe + 1 });
  }
  return out;
}

function chipDay(ms: number, now: number) {
  const d = startOfDay(ms);
  const t = startOfDay(now);
  if (d === t) return 'Today';
  if (d === addDays(t, 1)) return 'Tmrw';
  return new Date(ms).toLocaleDateString(undefined, { weekday: 'short' });
}

/** Top of the chat list: what's next (counting down) and what's on today, from Hi and Google Calendar. */
function TodayCard({ plans, tasks, me, now, nameOf, onOpen }: { plans: Plan[]; tasks: Task[]; me: string; now: number; nameOf(r: string | null): string; onOpen(): void }) {
  const t0 = startOfDay(now);
  const occ = useMemo(() => expand(plans, t0, addDays(t0, 8)), [plans, t0]);
  const s = todaySummary(occ, tasks, me, now);
  const next = nextUp(occ, now, me);
  const label = new Date(now).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
  const empty = !s.plans.length && !s.due;
  const who = (o: Occ) => (o.plan.google ? ' · Google' : o.plan.roomId ? ` · ${nameOf(o.plan.roomId)}` : '');
  const when = (o: Occ) => (startOfDay(o.startMs) === t0 ? timeOf(o.startMs)
    : `${chipDay(o.startMs, now)} ${timeOf(o.startMs)}`);
  const rest = s.plans.filter((o) => o !== next?.occ);
  return (
    <button type="button" class={`today-card${empty && !next ? ' empty' : ''}`} onClick={onOpen} aria-label={`Today: ${s.plans.length} plans, ${s.due} tasks due. Open planner`}>
      <span class="today-top"><b>Today · {label}</b><span class="today-open">Open ›</span></span>
      {next && (
        <span class="today-next">
          <span class="today-next-when">{next.live ? `Now · ends in ${countdown(next.occ.endMs - now)}` : `in ${countdown(next.occ.startMs - now)}`}</span>
          <span class="today-next-title"><i class={`c-${planColour(next.occ.plan)}`} />{next.occ.plan.title}</span>
          <span class="today-next-sub">{next.live ? `until ${timeOf(next.occ.endMs)}` : when(next.occ)}{who(next.occ)}</span>
        </span>
      )}
      {empty && !next && <span class="today-line">Nothing planned. Tap to plan something.</span>}
      {empty && next && startOfDay(next.occ.startMs) !== t0 && <span class="today-line"><i class="c-none" />Nothing else today</span>}
      {rest.slice(0, 3).map((o) => (
        <span class="today-line" key={o.plan.id + o.startMs}>
          <i class={`c-${planColour(o.plan)}`} />{o.plan.allDay ? 'All day' : timeOf(o.startMs)} {o.plan.title}{who(o)}
        </span>
      ))}
      {rest.length > 3 && <span class="today-line"><i class="c-none" />+{rest.length - 3} more</span>}
      {s.due > 0 && <span class="today-line"><i class="c-plum" />{s.due} {s.due === 1 ? 'task' : 'tasks'} due{s.fromThem ? ` · ${s.fromThem} from ${s.fromThem === 1 ? 'a friend' : 'friends'}` : ''}</span>}
    </button>
  );
}

function timeLabel(ms: number, now = Date.now()) {
  if (!ms) return '';
  const day = dayLabel(ms, now);
  return day === 'Today' ? new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : day;
}

const SHEET_LABEL: Record<NonNullable<Sheet>['kind'], string> = {
  add: 'Add contact', invite: 'Invite', settings: 'Settings', profile: 'Your profile',
  'delete-account': 'Delete account', mute: 'Mute', search: 'Search',
};


// ---------------------------------------------------------------------------- one chat row

interface RowProps {
  room: Room;
  me: string;
  contacts: Record<string, ContactPrefs>;
  reads: ReturnType<typeof useMyReads>;
  onOpen(): void;
  onInvite(): void;
  onMute(uid: string, name: string): void;
  chips?: RowChips;
  /** My chat request for this (still empty) room, while they haven't answered. */
  request?: ChatRequest;
  onCancelRequest?(r: ChatRequest): void;
}

function ChatRow(props: RowProps) {
  return props.room.self ? <SelfRow {...props} /> : <ContactRow {...props} />;
}

/** My Notes to self: always at the top, never anyone else in it. */
function SelfRow({ room, me, onOpen }: RowProps) {
  const myProfile = useProfile(me);
  const myNote = useNotes(me)[0];
  const last = room.lastMessage;
  const sub = last ? last.text : 'Notes, photos and reminders only you see';
  return (
    <li class="chat-row self-row">
      <button type="button" class="chat-open" onClick={onOpen} aria-label={`Notes to self. ${sub}`}>
        <span class="self-avatar" aria-hidden="true">
          <Avatar profile={myProfile} name={myProfile?.name || '?'} />
          <span class="self-badge">📝</span>
        </span>
        <span class="chat-text" aria-hidden="true">
          <span class="chat-top">
            <span class="chat-name">Notes to self</span>
            <span class="chat-time">{timeLabel(ms(last?.at))}</span>
          </span>
          {myNote
            ? <span class="my-note-tag">{noteLabel({ ...myNote, atMs: myNote.atMs })} · {leftLabel(myNote.expiresMs)}</span>
            : <span class="chat-sub">{sub}</span>}
        </span>
      </button>
    </li>
  );
}

/** Their newest note, as a little bubble on their avatar; a dot until I've opened it. */
function AvatarNote({ roomId, uid, me }: { roomId: string; uid: string; me: string }) {
  const note = useNotes(uid)[0];
  const thread = useThread(roomId, note?.id);
  if (!note) return null;
  const unseen = thread !== undefined && !(thread?.seenBy || []).includes(me);
  return (
    <span class="row-note" aria-hidden="true">{noteLabel({ ...note, atMs: note.atMs })}{unseen && <i class="row-note-dot" />}</span>
  );
}

function ContactRow({ room, me, contacts, reads, onOpen, onInvite, onMute, chips, request, onCancelRequest }: RowProps) {
  const [members, setMembers] = useState<Record<string, Member>>({});
  useEffect(() => watchMembers(room.id, setMembers, () => {}), [room.id]);
  const partnerUid = room.members.find((u) => u !== me) || (room.left && room.left !== me ? room.left : '');
  const partner = partnerUid ? members[partnerUid] : undefined;
  const profile = useProfile(partnerUid || null);
  const prefs = partnerUid ? contacts[partnerUid] : undefined;
  const alone = !partnerUid;
  const asked = useProfile(alone && request ? request.to : null);
  const name = alone
    ? (request ? displayName(contacts[request.to]?.nickname, asked?.name, '', 'Someone') : room.invites[0] ? firstName(room.invites[0]) : 'New invite')
    : displayName(prefs?.nickname, profile?.name, partner?.name, '…');
  const last = room.lastMessage;
  const lastMs = ms(last?.at);
  const readMs = last ? readUpTo(reads, room.id, last.tabId, members[me]?.lastRead?.[last.tabId]) : 0;
  const unread = !room.left && !!last && last.uid !== me && lastMs > readMs + 500;
  const typingUntil = !room.left && partner?.typingUntil ? partner.typingUntil.toMillis() : 0;
  const now = useTick(typingUntil > Date.now());
  const typing = typingUntil > Math.max(now, Date.now());
  const sub = room.left
    ? `${name} left this chat`
    : alone
      ? (request ? `Asked to chat · waiting for ${name}` : room.invites[0] ? `Waiting for ${room.invites[0]} to join` : 'Invite link not used yet')
      : typing ? 'typing…' : last ? `${last.uid === me ? 'You: ' : ''}${last.text}` : 'Say hi';
  const mood = partner?.mood ? MOODS.find((m) => m.id === partner.mood) : undefined;
  const muted = isMuted(prefs);
  const fire = room.left ? 0 : listStreak(room);
  const moves = room.left ? 0 : myMoves(room.moves, me);
  const thread = !room.left && threadDot(ms(room.lastThreadReplyAt), room.lastThreadReplyBy, me, roomThreadsSeen(room.id));

  return (
    <li class="chat-row">
      <button type="button" class="chat-open" onClick={onOpen}
        aria-label={`${name}${mood ? `, mood ${mood.label}` : ''}${fire ? `, ${fire}-day streak` : ''}${unread ? ', unread messages' : ''}${moves ? ', your move' : ''}${thread ? ', new thread reply' : ''}${muted ? ', muted' : ''}. ${sub}`}>
        {alone
          ? (request ? <Avatar profile={asked} name={name} /> : <span class="avatar" aria-hidden="true">+</span>)
          : <span class="row-avatar"><Avatar profile={profile} fallbackPhoto={partner?.photoURL} name={name} />{!room.left && <AvatarNote roomId={room.id} uid={partnerUid} me={me} />}</span>}
        <span class="chat-text" aria-hidden="true">
          <span class="chat-top">
            <span class="chat-name">{name}</span>
            {partner?.mood && !room.left && <MoodIcon mood={partner.mood} size={20} accent />}
            {fire > 0 && <span class="row-streak"><FlameIcon size={13} />{fire}</span>}
            {muted && <span class="muted-mark" title={muteLabel(prefs)}>🔕</span>}
            <span class="chat-time">{timeLabel(lastMs)}</span>
          </span>
          <span class="chat-sub-row">
            <span class={`chat-sub${unread ? ' unread' : ''}${typing ? ' typing' : ''}`}>{sub}</span>
            {thread && <span class="row-thread" title="New reply in a thread">💬</span>}
            {moves > 0 && <span class="move-chip">Your move{moves > 1 ? ` · ${moves}` : ''}</span>}
            {!room.left && chips?.next != null && <span class={`plan-chip c-${colourOf(room.id)}`}>📅 {chipDay(chips.next, Date.now())}</span>}
            {!room.left && !!chips?.forMe && <span class="plan-chip c-plum">✅ {chips.forMe} for you</span>}
          </span>
        </span>
        {unread && <span class="chat-dot" aria-hidden="true" />}
      </button>
      {!alone && !room.left && (
        <button type="button" class="row-more" onClick={() => onMute(partnerUid, name)} aria-label={`${muted ? 'Muted. Change' : 'Mute'} notifications for ${name}`}>
          <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="2" /><circle cx="12" cy="12" r="2" /><circle cx="19" cy="12" r="2" /></svg>
        </button>
      )}
      {alone && !room.left && room.owner === me && !request && (
        <button type="button" class="chip-btn" onClick={onInvite} aria-label={`Share the invite for ${name} again`}>Share</button>
      )}
      {alone && request && (
        <button type="button" class="chip-btn" onClick={() => onCancelRequest?.(request)} aria-label={`Cancel your request to ${name}`}>Cancel</button>
      )}
    </li>
  );
}

/** Ticks every second while `active` (for the typing… line). */
function useTick(active: boolean) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

/** Rooms I made for a chat request (users/{me}.requestRooms), so a declined one can be tidied away. */
function profileRequestRooms(_rooms: Room[], me: string): Set<string> {
  const [ids, setIds] = useState<Set<string>>(new Set());
  useEffect(() => watchRequestRooms(me, setIds), [me]);
  return ids;
}

/** "Sara wants to chat · Accept / Decline". */
function RequestCard({ req, busy, existing, onAccept, onDecline, onOpen }: { req: ChatRequest; busy: boolean; existing?: string; onAccept(): void; onDecline(): void; onOpen(roomId: string): void }) {
  const p = useProfile(req.from);
  const name = p?.name || req.fromName || 'Someone';
  return (
    <div class="card invite-card request-card">
      <div class="request-top">
        <Avatar profile={p} name={name} size={44} />
        <div>
          <h2>{name} wants to chat</h2>
          <p class="lede">{p?.username ? `@${p.username}` : 'Found you on Hi'}{existing ? ' · you already have a chat' : ''}</p>
        </div>
      </div>
      <div class="btn-row">
        {existing
          ? <button type="button" class="btn-primary" onClick={() => onOpen(existing)}>Open chat</button>
          : <button type="button" class="btn-primary" disabled={busy} onClick={onAccept}>Accept</button>}
        <button type="button" class="btn-ghost" disabled={busy} onClick={onDecline}>Decline</button>
      </div>
    </div>
  );
}
