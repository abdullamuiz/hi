// Short video messages: limits, checks and labels (pure; the browser parts live in data/video.ts).

export const VIDEO_MAX_MS = 60_000;
export const VIDEO_MAX_BYTES = 25 * 1024 * 1024;

export const isVideoFile = (f: { type?: string; name?: string }) =>
  /^video\//.test(f.type || '') || /\.(mp4|m4v|mov|webm)$/i.test(f.name || '');

/** Storage extension for a video: mp4 (also m4v), mov or webm. */
export function videoExt(f: { type?: string; name?: string }): 'mp4' | 'mov' | 'webm' {
  const t = (f.type || '').toLowerCase();
  const n = (f.name || '').toLowerCase();
  if (t.includes('webm') || n.endsWith('.webm')) return 'webm';
  if (t.includes('quicktime') || n.endsWith('.mov')) return 'mov';
  return 'mp4';
}

/** The content type stored with the file (always video/*). */
export function videoMime(f: { type?: string; name?: string }): string {
  if (/^video\/[A-Za-z0-9.+-]+$/.test(f.type || '')) return f.type!;
  return { mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm' }[videoExt(f)];
}

/** Why this video can't be sent, or null if it's fine. */
export function videoProblem(v: { size: number; durationMs: number }): string | null {
  if (!Number.isFinite(v.durationMs) || v.durationMs <= 0) return 'That video couldn’t be read. Try another one.';
  if (v.durationMs > VIDEO_MAX_MS + 500) return `Videos can be up to 1 minute. This one is ${clock(v.durationMs)}.`;
  if (v.size > VIDEO_MAX_BYTES) return `Videos can be up to 25 MB. This one is ${Math.ceil(v.size / 1024 / 1024)} MB.`;
  return null;
}

/** "0:07", "1:00". */
export function clock(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
