import { describe, expect, it } from 'vitest';
import { Timestamp } from 'firebase/firestore';
import { clock, isVideoFile, videoExt, videoMime, videoProblem, VIDEO_MAX_BYTES } from '../../src/lib/video';
import { byMonth, galleryItems } from '../../src/lib/gallery';

describe('video limits', () => {
  it('accepts a short small clip', () => {
    expect(videoProblem({ size: 3_000_000, durationMs: 12_000 })).toBeNull();
    expect(videoProblem({ size: 3_000_000, durationMs: 60_400 })).toBeNull();
  });
  it('rejects long, big or unreadable clips with a clear reason', () => {
    expect(videoProblem({ size: 1000, durationMs: 75_000 })).toMatch(/up to 1 minute.*1:15/);
    expect(videoProblem({ size: VIDEO_MAX_BYTES + 1, durationMs: 5000 })).toMatch(/25 MB/);
    expect(videoProblem({ size: 1000, durationMs: NaN })).toMatch(/couldn’t be read/);
  });
  it('knows file types', () => {
    expect(isVideoFile({ type: 'video/mp4' })).toBe(true);
    expect(isVideoFile({ type: '', name: 'clip.MOV' })).toBe(true);
    expect(isVideoFile({ type: 'image/jpeg', name: 'a.jpg' })).toBe(false);
    expect(videoExt({ type: 'video/quicktime' })).toBe('mov');
    expect(videoExt({ type: 'video/webm;codecs=vp9' })).toBe('webm');
    expect(videoExt({ type: '', name: 'x.m4v' })).toBe('mp4');
    expect(videoMime({ type: '', name: 'x.mov' })).toBe('video/quicktime');
    expect(clock(7_000)).toBe('0:07');
    expect(clock(60_000)).toBe('1:00');
  });
});

describe('media gallery', () => {
  const at = (iso: string) => Timestamp.fromDate(new Date(iso));
  const m = (id: string, kind: any, iso: string, extra: any = {}) => ({ id, tabId: 'general', uid: 'a', text: '', kind, createdAt: at(iso), ...extra }) as any;
  const msgs = [
    m('p1', 'photo', '2026-12-01T10:00:00', { photo: { path: 'x', width: 1, height: 1 } }),
    m('v1', 'video', '2026-11-20T10:00:00', { video: { path: 'v', durationMs: 5000, width: 1, height: 1, size: 1, mime: 'video/mp4' } }),
    m('once', 'photo', '2026-12-01T11:00:00', { photo: { path: 'o', width: 1, height: 1 }, viewLimit: 1 }),
    m('del', 'photo', '2026-12-01T12:00:00', { deleted: true }),
    m('hid', 'photo', '2026-12-01T13:00:00', { photo: { path: 'h', width: 1, height: 1 }, hiddenFor: ['me'] }),
    m('link', 'link', '2026-12-01T14:00:00', { link: { url: 'https://a.b' } }),
  ];
  it('keeps only photos and videos I can open, newest first', () => {
    expect(galleryItems(msgs, 'me').map((x) => x.id)).toEqual(['p1', 'v1']);
    expect(galleryItems(msgs, 'me', 'videos').map((x) => x.id)).toEqual(['v1']);
    expect(galleryItems(msgs, 'me', 'photos').map((x) => x.id)).toEqual(['p1']);
  });
  it('groups by month, newest month first', () => {
    const g = byMonth(galleryItems(msgs, 'me'), new Date('2026-12-02T09:00:00').getTime());
    expect(g.map((x) => x.label)).toEqual(['This month', new Date('2026-11-20T10:00:00').toLocaleDateString(undefined, { month: 'long' })]);
  });
});
