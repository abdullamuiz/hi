// Notes (24-hour status lines) and @usernames: pure helpers.
import { NOTE_MS } from './profile';

/** One posted note: profiles/{uid}/notes/{id}. */
export interface PostedNote {
  id: string;
  uid: string;
  text: string;
  emoji: string;
  /** ms; null while the server time is pending. */
  atMs: number | null;
  /** ms; when it disappears. */
  expiresMs: number;
}

/** Still showing (a note being saved counts as fresh). */
export function isLive(n: PostedNote, now = Date.now()): boolean {
  return n.expiresMs > now && (!!n.text.trim() || !!n.emoji);
}

/** Live notes, newest first. */
export function liveNotes(notes: PostedNote[], now = Date.now()): PostedNote[] {
  return notes.filter((n) => isLive(n, now)).sort((a, b) => (b.atMs ?? Infinity) - (a.atMs ?? Infinity));
}

/** Notes in a chat's panel: both people's live notes, newest first; unseen ones of theirs are marked. */
export interface NoteTab { note: PostedNote; mine: boolean; unseen: boolean }
export function noteTabs(mine: PostedNote[], theirs: PostedNote[], seenByMe: (noteId: string) => boolean, now = Date.now()): NoteTab[] {
  return [
    ...liveNotes(mine, now).map((note) => ({ note, mine: true, unseen: false })),
    ...liveNotes(theirs, now).map((note) => ({ note, mine: false, unseen: !seenByMe(note.id) })),
  ].sort((a, b) => (b.note.atMs ?? Infinity) - (a.note.atMs ?? Infinity));
}

/** "18h left", "45m left". */
export function leftLabel(expiresMs: number, now = Date.now()): string {
  const m = Math.max(1, Math.ceil((expiresMs - now) / 60_000));
  return m < 60 ? `${m}m left` : `${Math.floor(m / 60)}h left`;
}

/** "just now", "12m ago", "3h ago". */
export function agoLabel(atMs: number | null, now = Date.now()): string {
  if (atMs == null) return 'just now';
  const m = Math.floor((now - atMs) / 60_000);
  if (m < 1) return 'just now';
  return m < 60 ? `${m}m ago` : `${Math.floor(m / 60)}h ago`;
}

export const noteExpiry = (atMs: number) => atMs + NOTE_MS;

// ---------------------------------------------------------------- @usernames

export const USERNAME_RE = /^[a-z0-9](?:[a-z0-9._]{1,18})[a-z0-9]$/;

/** Valid @username: 3–20 of a–z 0–9 . _ , no leading/trailing dot or underscore, no "..". */
export function validUsername(u: string): boolean {
  return USERNAME_RE.test(u) && !u.includes('..');
}

/** Lowercase, drop @ and anything not allowed, tidy dots; may return '' if nothing usable. */
export function normaliseUsername(raw: string): string {
  let u = (raw || '').toLowerCase().trim().replace(/^@+/, '');
  u = u.normalize('NFKD').replace(/[̀-ͯ]/g, '');
  u = u.replace(/[^a-z0-9._]/g, '').replace(/\.{2,}/g, '.').replace(/^[._]+|[._]+$/g, '');
  return u.slice(0, 20).replace(/[._]+$/g, '');
}

/** A starting @username from the part of a Google e-mail before @ (or a name). */
export function suggestUsername(emailOrName: string): string {
  const base = normaliseUsername((emailOrName || '').split('@')[0]);
  if (base.length >= 3) return base;
  return (base + 'hi' + '000').slice(0, Math.max(3, base.length + 2));
}

/** The n-th alternative when the first is taken: name2, name3 … (kept within 20). */
export function usernameAlt(base: string, n: number): string {
  const tail = String(n);
  return base.slice(0, 20 - tail.length).replace(/[._]+$/g, '') + tail;
}

/** What someone typed into search → the username prefix to look up ('' = not a username search). */
export function searchPrefix(q: string): string {
  return normaliseUsername(q).slice(0, 20);
}

/** Today's key for the chat-request limit, e.g. 20261202 (UTC, like the rules). */
export const dayKey = (ms: number) => { const d = new Date(ms); return d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate(); };
export const REQUESTS_PER_DAY = 20;
export const requestId = (from: string, to: string) => `${from}_${to}`;
