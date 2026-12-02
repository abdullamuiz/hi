import { describe, expect, it } from 'vitest';
import { agoLabel, dayKey, leftLabel, liveNotes, normaliseUsername, noteTabs, searchPrefix, suggestUsername, usernameAlt, validUsername, type PostedNote } from '../../src/lib/notes';

const H = 3_600_000;
const now = 1_800_000_000_000;
const n = (id: string, uid: string, agoH: number, extra: Partial<PostedNote> = {}): PostedNote =>
  ({ id, uid, text: id, emoji: '', atMs: now - agoH * H, expiresMs: now - agoH * H + 24 * H, ...extra });

describe('notes', () => {
  it('keeps live notes, newest first; pending counts as newest', () => {
    const list = liveNotes([n('old', 'a', 23), n('gone', 'a', 25), n('new', 'a', 1), n('saving', 'a', 0, { atMs: null })], now);
    expect(list.map((x) => x.id)).toEqual(['saving', 'new', 'old']);
  });
  it('builds tabs for both people, marks only their unseen notes', () => {
    const tabs = noteTabs([n('mine', 'me', 5)], [n('t1', 'them', 2), n('t2', 'them', 10)], (id) => id === 't2', now);
    expect(tabs.map((t) => [t.note.id, t.mine, t.unseen])).toEqual([['t1', false, true], ['mine', true, false], ['t2', false, false]]);
  });
  it('labels time left and ago', () => {
    expect(leftLabel(now + 18 * H + 5, now)).toBe('18h left');
    expect(leftLabel(now + 30 * 60_000, now)).toBe('30m left');
    expect(agoLabel(now - 3 * H, now)).toBe('3h ago');
    expect(agoLabel(null, now)).toBe('just now');
  });
});

describe('@usernames', () => {
  it('validates', () => {
    for (const ok of ['abc', 'a.b_c', 'muiz2026', 'x'.repeat(20)]) expect(validUsername(ok)).toBe(true);
    for (const bad of ['ab', '.abc', 'abc.', 'a..b', 'ABC', 'x'.repeat(21), 'a-b', '_ab']) expect(validUsername(bad)).toBe(false);
  });
  it('normalises', () => {
    expect(normaliseUsername('@Abdulla.Muiz')).toBe('abdulla.muiz');
    expect(normaliseUsername('  José-Luis ')).toBe('joseluis');
    expect(normaliseUsername('..a...b__')).toBe('a.b');
  });
  it('suggests from the e-mail local part', () => {
    expect(suggestUsername('sam.smith+hi@example.com')).toBe('sam.smithhi');
    expect(validUsername(suggestUsername('a@example.com'))).toBe(true);
    expect(validUsername(suggestUsername('@example.com'))).toBe(true);
  });
  it('makes alternatives that stay valid', () => {
    expect(usernameAlt('sam', 2)).toBe('sam2');
    const long = 'x'.repeat(20);
    expect(usernameAlt(long, 12)).toHaveLength(20);
    expect(validUsername(usernameAlt('abc.def.ghi.jkl.mno.', 3))).toBe(true);
  });
  it('search prefix and day key', () => {
    expect(searchPrefix('@Sam')).toBe('sam');
    expect(dayKey(Date.UTC(2026, 11, 2, 23))).toBe(20261202);
  });
});
