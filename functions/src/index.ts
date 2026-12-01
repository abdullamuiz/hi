import { createHash } from 'node:crypto';
import { initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore, Timestamp } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import { getMessaging } from 'firebase-admin/messaging';
import { getStorage } from 'firebase-admin/storage';
import { setGlobalOptions } from 'firebase-functions/v2';
import { onDocumentCreated, onDocumentDeleted, onDocumentUpdated, onDocumentWritten } from 'firebase-functions/v2/firestore';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { HttpsError, onCall, onRequest } from 'firebase-functions/v2/https';
import { logger } from 'firebase-functions';
import { fetchPreview } from './og.js';
import { notificationBody, openUrl, threadBody } from './notify.js';
import { exhaustedOnce, filesOfRemoved, filesToDelete } from './cleanup.js';
import { accountPlan } from './account.js';
import { sendInvitePushes } from './invites.js';
import { mediaPatch, mediaPushBody } from './media.js';
import { alertPayload, alertTargets, emailApprovalOk, Refused, signOutOthersPlan, tokensOfDevice, type DeviceDoc, type TokenDoc } from './devices.js';
import { birthdayHeadsUp, dayBounds, nudgeTarget, plansToday, reminderPush, reminderRecipients, reviewDue, reviewPush, rollReminder, summaryDue, summaryPush, taskEvent, tasksDue, weekCounts } from './planner.js';
import { gcalForget, gcalMaintenance } from './gcalFunctions.js';
import { feedIcs, feedPlans, parseFeedPath, sameKey, type FeedPlan } from './feed.js';
import { dayKeyIn, due, expiryMs, isMuted, isQuiet, scheduledToMessage, summaryText, urgentDecision, type Held } from './delivery.js';

initializeApp();
// Small, capped instances keep a two-person app comfortably inside the free tier.
setGlobalOptions({ region: 'us-central1', maxInstances: 3, memory: '256MiB' });

export { gcalStart, gcalCallback, gcalDisconnect, gcalCalendars, gcalEvents, gcalBusy, gcalWebhook, gcalPersonalPlan, gcalSharedPlan } from './gcalFunctions.js';

const MESSAGE = 'rooms/{roomId}/tabs/{tabId}/messages/{msgId}';
const VIDEO_RE = /(^|\.)(youtube\.com|youtu\.be|vimeo\.com|netflix\.com|tiktok\.com|twitch\.tv|dailymotion\.com)$/i;

/** Fills in title/description/image for link messages from the page's Open Graph tags. */
export const linkPreview = onDocumentCreated({ document: MESSAGE, timeoutSeconds: 20 }, async (event) => {
  const snap = event.data;
  const msg = snap?.data();
  if (!snap || msg?.kind !== 'link' || msg.link?.status !== 'pending') return;
  try {
    const og = await fetchPreview(String(msg.link.url));
    const domain = new URL(og.finalUrl).hostname.replace(/^www\./, '');
    await snap.ref.update({
      'link.title': og.title,
      'link.description': og.description,
      'link.image': og.image,
      'link.siteName': og.siteName,
      'link.isVideo': Boolean(msg.link.isVideo) || VIDEO_RE.test(domain),
      'link.status': 'ok',
    });
  } catch (e) {
    logger.info('link preview failed', { url: msg.link.url, error: String(e) });
    await snap.ref.update({ 'link.status': 'failed' });
  }
});

/**
 * A link added to the Watch list or Music: fill in the page's title and poster, then a quiet
 * push to the other person ("Sam added Dune to your Watch list"). Muted chats and quiet hours
 * get no push (it isn't worth holding for the summary).
 */
export const mediaAdded = onDocumentCreated({ document: 'rooms/{roomId}/media/{itemId}', timeoutSeconds: 20 }, async (event) => {
  const snap = event.data;
  const item = snap?.data();
  if (!snap || !item || item.preview !== 'pending') return;
  let og = null;
  try { og = await fetchPreview(String(item.url)); } catch (e) { logger.info('media preview failed', { url: item.url, error: String(e) }); }
  const patch = mediaPatch(item, og);
  await snap.ref.update(patch);

  const db = getFirestore();
  const { roomId } = event.params;
  const room = (await db.doc(`rooms/${roomId}`).get()).data();
  if (!room || room.self === true) return;
  const recipients: string[] = (room.members || []).filter((u: string) => u !== item.addedBy);
  const adder = (await db.doc(`rooms/${roomId}/members/${item.addedBy}`).get()).data();
  const now = Date.now();
  for (const uid of recipients) {
    const c = (await db.doc(`users/${uid}/contacts/${item.addedBy}`).get()).data();
    if (isMuted({ muted: c?.muted, mutedUntilMs: c?.mutedUntil?.toMillis?.() ?? null }, now)) continue;
    if (isQuiet(now, (await db.doc(`users/${uid}`).get()).data()?.quiet)) continue;
    await pushTo(uid, {
      title: 'Hi', body: mediaPushBody(String(adder?.name || ''), String(patch.title || item.title || ''), item.kind === 'music' ? 'music' : 'watch'),
      tag: `media-${roomId}`, url: `./?room=${roomId}`, room: roomId,
    });
  }
});

/** Push to all of one person's devices; forgets tokens that no longer work. */
async function pushTo(uid: string, data: Record<string, string>) {
  const db = getFirestore();
  const tokensSnap = await db.collection(`users/${uid}/tokens`).get();
  const tokens = tokensSnap.docs.map((d) => d.id);
  if (!tokens.length) return;
  const res = await getMessaging().sendEachForMulticast({
    tokens,
    webpush: { headers: { Urgency: 'high', TTL: '86400' }, data },
  });
  const dead = res.responses
    .map((r, i) => ({ r, t: tokens[i] }))
    .filter(({ r }) => !r.success && /registration-token-not-registered|invalid-registration-token|invalid-argument/.test(r.error?.code || ''));
  await Promise.all(dead.map(({ t }) => db.doc(`users/${uid}/tokens/${t}`).delete()));
  logger.info('push sent', { success: res.successCount, removed: dead.length });
}

/**
 * Someone was invited by e-mail and already has an account: tell them ("Alice invited you
 * to chat on Hi"). The sender's app is unchanged, so it learns nothing about whether the
 * address has an account. Sent once per chat and address (server-only invitePushes/).
 */
export const notifyInvite = onDocumentWritten('rooms/{roomId}', async (event) => {
  const before = event.data?.before?.data();
  const after = event.data?.after?.data();
  if (!after) return;
  const db = getFirestore();
  await sendInvitePushes(event.params.roomId, before, after, {
    lookup: async (email) => {
      try { return (await getAuth().getUserByEmail(email)).uid; } catch { return null; }
    },
    blocked: async (uid, owner) => (await db.doc(`users/${uid}/blocked/${owner}`).get()).exists,
    claim: async (key) => {
      // Hashed, so no e-mail address is stored.
      const id = createHash('sha256').update(key).digest('hex').slice(0, 40);
      try { await db.doc(`invitePushes/${id}`).create({ at: FieldValue.serverTimestamp() }); return true; } catch { return false; }
    },
    push: (uid, data) => pushTo(uid, data),
  });
});

/** Push for a new message (see notifyMembers). */
export const notifyPartner = onDocumentCreated(MESSAGE, async (event) => {
  const msg = event.data?.data();
  // Setting changes ("… turned on disappearing messages") don't buzz anyone's phone.
  if (!msg || msg.kind === 'system') return;
  const { roomId, tabId } = event.params;
  let dropType: string | undefined;
  if (msg.kind === 'drop' && msg.dropId) {
    dropType = (await getFirestore().doc(`rooms/${roomId}/drops/${msg.dropId}`).get()).data()?.type;
  }
  await notifyMembers(roomId, tabId, msg, notificationBody({ ...msg, dropType }));
});

/** A reply in a thread: same rules as a message (mute, quiet hours), its own text. */
export const notifyThreadReply = onDocumentCreated(`${MESSAGE}/replies/{replyId}`, async (event) => {
  const reply = event.data?.data();
  if (!reply) return;
  const { roomId, tabId } = event.params;
  await notifyMembers(roomId, tabId, reply, threadBody(String(reply.text || '')));
});

/** A reply to a note, inside a chat: tell the other person (muted chats and quiet hours stay silent). */
export const notifyNoteReply = onDocumentCreated('rooms/{roomId}/noteThreads/{noteId}/noteReplies/{replyId}', async (event) => {
  const reply = event.data?.data();
  if (!reply) return;
  const { roomId, noteId } = event.params;
  const db = getFirestore();
  const room = (await db.doc(`rooms/${roomId}`).get()).data();
  const owner = (await db.doc(`rooms/${roomId}/noteThreads/${noteId}`).get()).data()?.owner;
  const sender = (await db.doc(`rooms/${roomId}/members/${reply.uid}`).get()).data();
  const first = String(sender?.name || 'Hi').split(/\s+/)[0];
  const now = Date.now();
  for (const uid of (room?.members || []).filter((u: string) => u !== reply.uid)) {
    const c = (await db.doc(`users/${uid}/contacts/${reply.uid}`).get()).data();
    if (isMuted({ muted: c?.muted, mutedUntilMs: c?.mutedUntil?.toMillis?.() ?? null }, now)) continue;
    if (isQuiet(now, (await db.doc(`users/${uid}`).get()).data()?.quiet)) continue;
    const text = String(reply.text || '').slice(0, 120);
    await pushTo(uid, {
      title: first, body: owner === uid ? `Replied to your note: ${text}` : `On their note: ${text}`,
      tag: `note-${roomId}`, url: `./?room=${roomId}`, room: roomId,
    });
  }
});

/** Someone found me by @username and asked to chat. */
export const notifyChatRequest = onDocumentCreated('chatRequests/{rid}', async (event) => {
  const r = event.data?.data();
  if (!r?.to) return;
  await pushTo(String(r.to), { title: 'Hi', body: `${String(r.fromName || 'Someone').slice(0, 40)} wants to chat`, tag: `request-${event.params.rid}`, url: './' });
});

/**
 * Sends a Web Push to the other member's devices. Skipped for a muted chat. During the
 * recipient's quiet hours it's held and summed up later, unless the sender marked it
 * Urgent (three a day).
 */
async function notifyMembers(roomId: string, tabId: string, msg: Record<string, any>, body: string) {
  const db = getFirestore();
  const room = (await db.doc(`rooms/${roomId}`).get()).data();
  const recipients: string[] = (room?.members || []).filter((u: string) => u !== msg.uid);
  if (!recipients.length) return;

  const sender = (await db.doc(`rooms/${roomId}/members/${msg.uid}`).get()).data();
  const first = String(sender?.name || 'Hi').split(/\s+/)[0];
  // Name the tab unless it's General, e.g. "Sam · Trip plans".
  const tabName = tabId === 'general' ? '' : String((await db.doc(`rooms/${roomId}/tabs/${tabId}`).get()).data()?.name || '');
  const title = tabName ? `${first} · ${tabName}` : first;
  const now = Date.now();

  for (const uid of recipients) {
    const c = (await db.doc(`users/${uid}/contacts/${msg.uid}`).get()).data();
    if (isMuted({ muted: c?.muted, mutedUntilMs: c?.mutedUntil?.toMillis?.() ?? null }, now)) continue;

    const settings = (await db.doc(`users/${uid}`).get()).data();
    if (isQuiet(now, settings?.quiet)) {
      let breakThrough = false;
      if (msg.urgent === true) {
        // Count the sender's urgent messages for today; the 4th and later wait too.
        // The real count lives in urgentCounts/{uid}, which no client can touch (the
        // sender could delete and re-create users/{uid}); users/{uid}.urgent is a copy
        // for the app's "N left today".
        breakThrough = await db.runTransaction(async (tx) => {
          const ref = db.doc(`urgentCounts/${msg.uid}`);
          const d = urgentDecision((await tx.get(ref)).data(), now);
          if (d.allowed) {
            tx.set(ref, d.next);
            tx.set(db.doc(`users/${msg.uid}`), { urgent: d.next }, { merge: true });
          }
          return d.allowed;
        });
      }
      if (!breakThrough) {
        await db.collection(`users/${uid}/held`).add({ roomId, tabId, from: first, at: FieldValue.serverTimestamp() });
        continue;
      }
    }
    await pushTo(uid, {
      title: msg.urgent === true ? `❗ ${title}` : title,
      body, tag: `room-${roomId}-${tabId}`, url: openUrl(roomId, tabId), room: roomId, tab: tabId,
    });
  }
}

/**
 * Every minute: sends scheduled messages that are due, and the one-line summary of
 * notifications held during quiet hours once those hours are over. (The app also
 * sends a scheduled message itself while the sender has it open; the message takes
 * the scheduled id, so it's never sent twice.)
 */
export const minuteJob = onSchedule({ schedule: 'every 1 minutes', timeoutSeconds: 50 }, async () => {
  const db = getFirestore();
  const now = Date.now();

  const scheduled = await db.collectionGroup('scheduled').get();
  const ready = due(scheduled.docs.map((d) => ({ d, sendAtMs: d.data().sendAt?.toMillis?.() ?? 0 })), now);
  for (const { d } of ready) {
    const roomRef = d.ref.parent.parent!;
    const s = d.data();
    try {
      await db.runTransaction(async (tx) => {
        const cur = await tx.get(d.ref);
        if (!cur.exists) return;
        const tab = await tx.get(roomRef.collection('tabs').doc(s.tabId));
        const room = await tx.get(roomRef);
        // Same as the rules for a message from the app: only a member, in a chat nobody
        // has left. Otherwise (left, blocked, account deleted) the scheduled one is dropped.
        const rd = room.data();
        const members: unknown[] = Array.isArray(rd?.members) ? rd!.members : [];
        if (!rd || rd.left != null || !members.includes(s.senderId)) {
          tx.delete(d.ref);
          return;
        }
        const { message, preview } = scheduledToMessage(cur.data() as any);
        const at = FieldValue.serverTimestamp();
        const exp = expiryMs(tab.data(), Date.now());
        tx.delete(d.ref);
        tx.set(roomRef.collection('tabs').doc(s.tabId).collection('messages').doc(d.id), {
          ...message, ...(exp ? { expiresAt: Timestamp.fromMillis(exp) } : {}), createdAt: at,
        });
        tx.update(roomRef.collection('tabs').doc(s.tabId), { lastMessageAt: at });
        tx.update(roomRef, { lastMessage: { id: d.id, uid: s.senderId, tabId: s.tabId, text: preview, at } });
        // The sender was active today (streaks and Rewind count rooms/{id}/days).
        tx.set(roomRef.collection('days').doc(dayKeyIn(Date.now(), room.data()?.timezone)), { uids: FieldValue.arrayUnion(s.senderId) }, { merge: true });
      });
    } catch (e) {
      logger.warn('scheduled delivery failed', { id: d.id, error: String(e) });
    }
  }

  const held = await db.collectionGroup('held').get();
  const byUser = new Map<string, FirebaseFirestore.QueryDocumentSnapshot[]>();
  held.docs.forEach((d) => {
    const uid = d.ref.parent.parent!.id;
    byUser.set(uid, [...(byUser.get(uid) || []), d]);
  });
  for (const [uid, docs] of byUser) {
    const settings = (await db.doc(`users/${uid}`).get()).data();
    if (isQuiet(now, settings?.quiet)) continue;
    const list = docs
      .sort((a, b) => (a.data().at?.toMillis?.() ?? 0) - (b.data().at?.toMillis?.() ?? 0))
      .map((d) => d.data() as Held);
    const sum = summaryText(list);
    if (sum) {
      await pushTo(uid, { title: sum.title, body: sum.body, tag: 'quiet-summary', url: openUrl(sum.roomId, sum.tabId), room: sum.roomId, tab: sum.tabId });
    }
    await Promise.all(docs.map((d) => d.ref.delete()));
  }
  const reminded = await sendPlanReminders(now);
  if (ready.length || held.size || reminded) logger.info('minute job', { delivered: ready.length, held: held.size, reminded });
});

// ---------------------------------------------------------------- planner

/**
 * Plan reminders that are due (personal plans under users/{uid}/plans, shared ones under
 * rooms/{id}/plans). Repeating plans roll on to their next reminder. A reminder more than
 * an hour late (e.g. functions were down) is skipped, not sent.
 */
async function sendPlanReminders(now: number): Promise<number> {
  const db = getFirestore();
  const snap = await db.collectionGroup('plans').where('remindAtMs', '<=', now).get();
  let sent = 0;
  for (const d of snap.docs) {
    const p = d.data();
    const parent = d.ref.parent.parent!;
    const isRoom = parent.parent.id === 'rooms';
    try {
      // Claim it first (so two overlapping runs never send twice).
      const next = rollReminder(p as any, now);
      const claimed = await db.runTransaction(async (tx) => {
        const cur = await tx.get(d.ref);
        if (!cur.exists || cur.data()?.remindAtMs !== p.remindAtMs) return false;
        tx.update(d.ref, { remindAtMs: next });
        return true;
      });
      if (!claimed || now - Number(p.remindAtMs) > 3_600_000) continue;
      const occurrence = Number(p.remindAtMs) + Number(p.remind ?? 60) * 60_000;
      let recipients: string[];
      if (isRoom) {
        const room = (await parent.get()).data();
        if (!room || room.left != null) continue;
        recipients = reminderRecipients(room.members || [], p.rsvp);
      } else recipients = [parent.id];
      for (const uid of recipients) {
        const settings = (await db.doc(`users/${uid}`).get()).data();
        const tz = settings?.planner?.tz || p.tz || 'UTC';
        const msg = reminderPush(p as any, occurrence, tz);
        await pushTo(uid, { ...msg, tag: `plan-${d.id}`, url: isRoom ? `./?room=${parent.id}` : './?planner=1', ...(isRoom ? { room: parent.id } : { planner: '1' }) });
        sent++;
      }
    } catch (e) {
      logger.warn('plan reminder failed', { id: d.id, error: String(e) });
    }
  }
  return sent;
}

/**
 * Every 15 minutes: the morning summary for people whose chosen time has come ("Today:
 * 2 plans, 3 tasks · Sam's waiting on 'Book tickets'"). One a day; nothing on an empty day.
 */
export const plannerSummary = onSchedule({ schedule: 'every 15 minutes', timeoutSeconds: 120 }, async () => {
  const db = getFirestore();
  const now = Date.now();
  // Morning summary on, or the Sunday review on (either can be switched off on its own).
  const [withSummary, withReview] = await Promise.all([
    db.collection('users').where('planner.on', '==', true).get(),
    db.collection('users').where('planner.review', '==', true).get(),
  ]);
  const users = [...new Map([...withSummary.docs, ...withReview.docs].map((d) => [d.id, d])).values()];
  let sent = 0;
  for (const u of users) {
    const s = u.data().planner;
    // Sunday evening: the week review (its own push, its own switch).
    const week = reviewDue(s, now);
    if (week && !isQuiet(now, u.data().quiet)) {
      await u.ref.set({ planner: { lastReview: week } }, { merge: true });
      await sendWeekReview(u.id, s.tz || 'UTC', now).then((ok) => { if (ok) sent++; }).catch((e) => logger.warn('week review failed', { uid: u.id, error: String(e) }));
    }
    const day = summaryDue(s, now);
    if (!day) continue;
    const uid = u.id;
    const tz = s.tz || 'UTC';
    // During quiet hours, wait (the window stays open for 3 hours).
    if (isQuiet(now, u.data().quiet)) continue;
    try {
      await u.ref.set({ planner: { lastDay: day } }, { merge: true });
      const [start] = dayBounds(now, tz);
      const OPEN = 8_000_000_000_000_000;
      const mine = await db.collection(`users/${uid}/plans`).where('untilMs', '>=', start).get();
      const myTasks = await db.collection(`users/${uid}/tasks`).where('closedAtMs', '>=', OPEN).get();
      let plans = plansToday(mine.docs.map((d) => d.data()), now, tz);
      let tasks = tasksDue(myTasks.docs.map((d) => ({ ...d.data(), assignee: uid })), uid, now, tz).length;
      let waiting: { name: string; title: string } | null = null;
      const extra: string[] = [];
      const rooms = await db.collection('rooms').where('members', 'array-contains', uid).get();
      for (const r of rooms.docs) {
        if (r.data().left != null || r.data().self === true) continue;
        // A contact's birthday a week from today (only if they share it on their profile).
        const partner = (r.data().members || []).find((m: string) => m !== uid);
        if (partner) {
          const prof = (await db.doc(`profiles/${partner}`).get()).data();
          const nick = (await db.doc(`users/${uid}/contacts/${partner}`).get()).data()?.nickname;
          const line = birthdayHeadsUp(String(nick || prof?.name || 'A friend').split(/\s+/)[0], prof?.birthday, now, tz);
          if (line) extra.push(line);
        }
        const rp = await r.ref.collection('plans').where('untilMs', '>=', start).get();
        plans += plansToday(rp.docs.map((d) => d.data()).filter((p) => p.rsvp?.[uid] !== 'out'), now, tz);
        const rt = await r.ref.collection('tasks').where('closedAtMs', '>=', OPEN).get();
        const due = tasksDue(rt.docs.map((d) => d.data()), uid, now, tz);
        tasks += due.length;
        const theirs = rt.docs.map((d) => d.data()).find((t) => !t.done && t.createdBy !== uid && (t.assignee === uid || t.assignee === 'both'));
        if (!waiting && theirs) {
          const who = (await r.ref.collection('members').doc(String(theirs.createdBy)).get()).data();
          waiting = { name: String(who?.name || 'Someone').split(/\s+/)[0], title: String(theirs.title || '') };
        }
      }
      const msg = summaryPush(plans, tasks, waiting, extra);
      if (!msg) continue;
      await pushTo(uid, { ...msg, tag: 'planner-summary', url: './?planner=1', planner: '1' });
      sent++;
    } catch (e) {
      logger.warn('planner summary failed', { uid, error: String(e) });
    }
  }
  if (sent) logger.info('planner summaries', { sent });
  // Google Calendar: catch up on changes and keep push channels alive.
  await gcalMaintenance(now).catch((e) => logger.warn('gcal maintenance failed', { error: String(e) }));
});

/** "🗓 Your week: 5 done · 2 missed · 3 coming up". false when there's nothing to say. */
async function sendWeekReview(uid: string, tz: string, now: number): Promise<boolean> {
  const db = getFirestore();
  const since = now - 15 * 86_400_000;
  const [start] = dayBounds(now, tz);
  const all: any[] = [];
  let coming = 0;
  const countComing = (docs: FirebaseFirestore.QueryDocumentSnapshot[]) => {
    for (let i = 1; i <= 7; i++) coming += plansToday(docs.map((d) => d.data()), start + i * 86_400_000 + 3_600_000, tz);
  };
  const mine = await db.collection(`users/${uid}/tasks`).where('closedAtMs', '>=', since).get();
  all.push(...mine.docs.map((d) => ({ ...d.data(), assignee: uid })));
  countComing((await db.collection(`users/${uid}/plans`).where('untilMs', '>=', start).get()).docs);
  const rooms = await db.collection('rooms').where('members', 'array-contains', uid).get();
  for (const r of rooms.docs) {
    if (r.data().left != null || r.data().self === true) continue;
    all.push(...(await r.ref.collection('tasks').where('closedAtMs', '>=', since).get()).docs.map((d) => d.data()));
    countComing((await r.ref.collection('plans').where('untilMs', '>=', start).get()).docs);
  }
  const { done, missed } = weekCounts(all, uid, now, tz);
  const msg = reviewPush(done, missed, coming);
  if (!msg) return false;
  await pushTo(uid, { ...msg, tag: 'planner-review', url: './?planner=review', planner: 'review' });
  return true;
}

/**
 * The calendar subscription link: /feed/{uid}/{key}.ics (the site forwards it here). The key is
 * a secret only its owner can read (users/{uid}/private/feed); a wrong or old key gets a 404.
 */
export const plannerFeed = onRequest({ cors: false, timeoutSeconds: 60, memory: '256MiB' }, async (req, res) => {
  const who = parseFeedPath(req.path || '', req.query as Record<string, unknown>);
  if (!who || req.method !== 'GET') { res.status(404).send('Not found'); return; }
  const db = getFirestore();
  const stored = (await db.doc(`users/${who.uid}/private/feed`).get()).data()?.key;
  if (typeof stored !== 'string' || !sameKey(stored, who.key)) { res.status(404).send('Not found'); return; }
  const now = Date.now();
  const from = now - 60 * 86_400_000;
  const plans: FeedPlan[] = [];
  const names: Record<string, string> = {};
  (await db.collection(`users/${who.uid}/plans`).where('untilMs', '>=', from).get()).docs
    .forEach((d) => plans.push({ id: d.id, roomId: null, ...(d.data() as any) }));
  const rooms = await db.collection('rooms').where('members', 'array-contains', who.uid).get();
  for (const r of rooms.docs) {
    if (r.data().left != null) continue;
    const rp = await r.ref.collection('plans').where('untilMs', '>=', from).get();
    if (!rp.size) continue;
    const partner = (r.data().members || []).find((m: string) => m !== who.uid);
    if (partner) {
      const nick = (await db.doc(`users/${who.uid}/contacts/${partner}`).get()).data()?.nickname;
      const prof = nick ? null : (await db.doc(`profiles/${partner}`).get()).data();
      names[r.id] = String(nick || prof?.name || '').split(/\s+/)[0];
    }
    rp.docs.forEach((d) => plans.push({ id: d.id, roomId: r.id, ...(d.data() as any) }));
  }
  res.set('Content-Type', 'text/calendar; charset=utf-8');
  res.set('Cache-Control', 'private, max-age=900');
  res.set('Content-Disposition', 'inline; filename="hi-planner.ics"');
  res.status(200).send(feedIcs(feedPlans(plans, who.uid), now, names));
});

/** A shared task: 👋 nudges go to the assignee; "Sam finished ✓ Book tickets" to whoever assigned it. */
export const plannerTaskChanged = onDocumentUpdated('rooms/{roomId}/tasks/{taskId}', async (event) => {
  const before = event.data?.before.data();
  const after = event.data?.after.data();
  const kind = taskEvent(before as any, after as any);
  if (!kind || !after) return;
  const db = getFirestore();
  const { roomId } = event.params;
  const room = (await db.doc(`rooms/${roomId}`).get()).data();
  if (!room || room.left != null) return;
  const members: string[] = room.members || [];
  const actor = kind === 'nudge' ? String(after.createdBy) : String(after.doneBy);
  const to = kind === 'nudge' ? nudgeTarget(after as any, members) : String(after.createdBy);
  if (!to || to === actor || !members.includes(to)) return;
  const c = (await db.doc(`users/${to}/contacts/${actor}`).get()).data();
  if (isMuted({ muted: c?.muted, mutedUntilMs: c?.mutedUntil?.toMillis?.() ?? null }, Date.now())) return;
  const who = String((await db.doc(`rooms/${roomId}/members/${actor}`).get()).data()?.name || 'Hi').split(/\s+/)[0];
  const title = String(after.title || 'a task');
  await pushTo(to, kind === 'nudge'
    ? { title: `👋 ${who}`, body: `A gentle reminder: ${title}`, tag: `task-${event.params.taskId}`, url: `./?room=${roomId}`, room: roomId }
    : { title: who, body: `${who} finished ✓ ${title}`, tag: `task-${event.params.taskId}`, url: `./?room=${roomId}`, room: roomId });
});


/** A message removed outright (disappearing tab TTL, deleted chat): remove its files too. */
export const deleteRemovedFiles = onDocumentDeleted(MESSAGE, async (event) => {
  const paths = filesOfRemoved(event.data?.data(), event.params.roomId);
  if (!paths.length) return;
  const bucket = getStorage().bucket();
  await Promise.all(paths.map((p) => bucket.file(p).delete({ ignoreNotFound: true })));
  logger.info('deleted files of removed message', { roomId: event.params.roomId, count: paths.length });
});

/**
 * A chat deleted from the app (the last person in it removes it): the app can only
 * delete the room doc, so its tabs, messages and the rest are removed here. Each
 * deleted message then has its files removed by deleteRemovedFiles.
 */
export const deleteRoomData = onDocumentDeleted({ document: 'rooms/{roomId}', timeoutSeconds: 120 }, async (event) => {
  const db = getFirestore();
  await db.recursiveDelete(db.doc(`rooms/${event.params.roomId}`));
  logger.info('deleted data of removed chat', { roomId: event.params.roomId });
});

/**
 * "Delete for everyone": removes the message's photo from Storage too.
 * A view-once / view-twice photo that has just been used up: its file goes, and the
 * message keeps only "Opened".
 */
export const deleteMessageFiles = onDocumentUpdated(MESSAGE, async (event) => {
  const before = event.data?.before.data();
  const after = event.data?.after.data();
  const bucket = getStorage().bucket();
  const paths = filesToDelete(before, after, event.params.roomId);
  if (paths.length) {
    await Promise.all(paths.map((p) => bucket.file(p).delete({ ignoreNotFound: true })));
    logger.info('deleted message files', { roomId: event.params.roomId, count: paths.length });
  }
  const once = exhaustedOnce(before, after, event.params.roomId);
  if (once) {
    await bucket.file(once).delete({ ignoreNotFound: true });
    await event.data!.after.ref.update({ 'photo.path': FieldValue.delete() });
    logger.info('view-once photo used up', { roomId: event.params.roomId });
  }
});

/**
 * Settings → Delete account. Leaves every shared chat (the other person sees that you
 * left), deletes chats only you are in, your profile and private data, then the
 * sign-in account itself. The app falls back to doing the same steps itself when
 * Cloud Functions aren't deployed (they need the Blaze plan).
 */
export const deleteAccount = onCall({ timeoutSeconds: 120 }, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Sign in first.');
  const db = getFirestore();
  await gcalForget(uid).catch(() => {});
  const rooms = await db.collection('rooms').where('members', 'array-contains', uid).get();
  const plan = accountPlan(uid, rooms.docs.map((d) => ({ id: d.id, members: d.data().members })));
  for (const id of plan.leave) {
    await db.doc(`rooms/${id}`).update({ members: FieldValue.arrayRemove(uid), left: uid, invites: [] });
  }
  for (const id of plan.remove) await db.recursiveDelete(db.doc(`rooms/${id}`));
  await db.recursiveDelete(db.doc(`users/${uid}`));
  await db.doc(`urgentCounts/${uid}`).delete();
  // Release the @username, notes and chat requests too.
  const uname = (await db.doc(`profiles/${uid}`).get()).data()?.username;
  if (typeof uname === 'string' && uname) {
    const u = await db.doc(`usernames/${uname}`).get();
    if (u.data()?.uid === uid) await u.ref.delete();
  }
  for (const side of ['from', 'to']) {
    const reqs = await db.collection('chatRequests').where(side, '==', uid).get();
    await Promise.all(reqs.docs.map((d) => d.ref.delete()));
  }
  await db.doc(`requestLimits/${uid}`).delete();
  await db.recursiveDelete(db.doc(`profiles/${uid}`));
  await getAuth().deleteUser(uid);
  logger.info('account deleted', { left: plan.leave.length, removed: plan.remove.length });
  return { left: plan.leave.length, removed: plan.remove.length };
});

// ---------------------------------------------------------------- devices

/** Push to some of one person's tokens; forgets tokens that no longer work. */
async function pushToTokens(uid: string, tokens: string[], data: Record<string, string>) {
  if (!tokens.length) return;
  const db = getFirestore();
  const res = await getMessaging().sendEachForMulticast({ tokens, webpush: { headers: { Urgency: 'high', TTL: '86400' }, data } });
  const dead = res.responses
    .map((r, i) => ({ r, t: tokens[i] }))
    .filter(({ r }) => !r.success && /registration-token-not-registered|invalid-registration-token|invalid-argument/.test(r.error?.code || ''));
  await Promise.all(dead.map(({ t }) => db.doc(`users/${uid}/tokens/${t}`).delete()));
}

async function tokenDocs(uid: string): Promise<TokenDoc[]> {
  const snap = await getFirestore().collection(`users/${uid}/tokens`).get();
  return snap.docs.map((d) => ({ id: d.id, deviceId: d.data().deviceId }));
}

/**
 * A new device signed in: tell the primary device (or all the others). A device signed out
 * remotely loses its push tokens straight away, so nothing more arrives there.
 */
export const onDeviceWrite = onDocumentWritten('users/{uid}/devices/{deviceId}', async (event) => {
  const { uid, deviceId } = event.params;
  const before = event.data?.before?.data() as DeviceDoc | undefined;
  const after = event.data?.after?.data() as DeviceDoc | undefined;
  const db = getFirestore();
  if (!before && after) {
    const user = (await db.doc(`users/${uid}`).get()).data() || {};
    const targets = alertTargets(deviceId, user.primaryDevice, await tokenDocs(uid));
    await pushToTokens(uid, targets, alertPayload(deviceId, after));
    return;
  }
  if (after?.status === 'signedOut' && before?.status !== 'signedOut') {
    const gone = tokensOfDevice(deviceId, after, await tokenDocs(uid));
    await Promise.all(gone.map((t) => db.doc(`users/${uid}/tokens/${t}`).delete()));
    if (after.pushToken) await event.data!.after!.ref.update({ pushToken: null });
  }
});

/** "Sign out all other devices" (and "That wasn't me"): see signOutOthersPlan. */
export const signOutOthers = onCall(async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Sign in first.');
  const callerDevice = String(req.data?.deviceId || '');
  const db = getFirestore();
  const snap = await db.collection(`users/${uid}/devices`).get();
  let plan;
  try {
    plan = signOutOthersPlan(callerDevice, Number(req.auth!.token.auth_time), Math.floor(Date.now() / 1000),
      snap.docs.map((d) => ({ id: d.id, ...(d.data() as DeviceDoc) })));
  } catch (e) {
    if (e instanceof Refused) throw new HttpsError('failed-precondition', e.message, { reason: e.code });
    throw e;
  }
  const batch = db.batch();
  batch.set(db.doc(`users/${uid}`), { sessionsValidAfter: plan.cutoff }, { merge: true });
  for (const id of plan.signOut) batch.update(db.doc(`users/${uid}/devices/${id}`), { status: 'signedOut', pushToken: null });
  await batch.commit();
  // Their push tokens go too, so nothing more arrives on them.
  const keep = new Set((await tokenDocs(uid)).filter((t) => t.deviceId === callerDevice).map((t) => t.id));
  const all = await tokenDocs(uid);
  await Promise.all(all.filter((t) => !keep.has(t.id)).map((t) => db.doc(`users/${uid}/tokens/${t.id}`).delete()));
  logger.info('signed out other devices', { count: plan.signOut.length });
  return { count: plan.signOut.length };
});

/** Lost the primary device: a fresh e-mail-link sign-in on the new device approves it (and makes it primary). */
export const approveDeviceByEmail = onCall(async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Sign in first.');
  if (!emailApprovalOk(req.auth!.token as any, Math.floor(Date.now() / 1000))) {
    throw new HttpsError('failed-precondition', 'Open the e-mail link on this device first.');
  }
  const id = String(req.data?.deviceId || '');
  if (!/^[A-Za-z0-9_-]{8,40}$/.test(id)) throw new HttpsError('invalid-argument', 'Unknown device.');
  const db = getFirestore();
  const ref = db.doc(`users/${uid}/devices/${id}`);
  if (!(await ref.get()).exists) throw new HttpsError('not-found', 'Unknown device.');
  await ref.update({ status: 'active' });
  await db.doc(`users/${uid}`).set({ primaryDevice: id }, { merge: true });
  return { ok: true };
});
