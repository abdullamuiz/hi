// Reads a picked video in the browser: length, size and a poster frame for the bubble.

export interface ProbedVideo { durationMs: number; width: number; height: number; poster: Blob | null }

export function probeVideo(file: Blob): Promise<ProbedVideo> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    let done = false;
    const finish = (r: ProbedVideo | Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      URL.revokeObjectURL(url);
      v.removeAttribute('src');
      if (r instanceof Error) reject(r); else resolve(r);
    };
    const timer = setTimeout(() => finish(new Error('That video couldn’t be read. Try another one.')), 15_000);
    let durationMs = 0;
    v.onloadedmetadata = () => {
      // Some recorded WebM files report Infinity until the end has been seen.
      if (!Number.isFinite(v.duration)) { v.currentTime = 1e9; return; }
      durationMs = Math.round(v.duration * 1000);
      v.currentTime = Math.min(0.1, v.duration / 2);
    };
    v.onseeked = async () => {
      if (!durationMs) {
        if (!Number.isFinite(v.duration)) return finish(new Error('That video couldn’t be read. Try another one.'));
        durationMs = Math.round(v.duration * 1000);
        v.currentTime = Math.min(0.1, v.duration / 2);
        return;
      }
      const width = v.videoWidth || 0, height = v.videoHeight || 0;
      let poster: Blob | null = null;
      try {
        const scale = Math.min(1, 480 / Math.max(width, height, 1));
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(width * scale));
        c.height = Math.max(1, Math.round(height * scale));
        c.getContext('2d')!.drawImage(v, 0, 0, c.width, c.height);
        poster = await new Promise<Blob | null>((r) => c.toBlob(r, 'image/jpeg', 0.72));
      } catch { poster = null; }
      finish({ durationMs, width, height, poster });
    };
    v.onerror = () => finish(new Error('That video couldn’t be read. Try another one.'));
    v.src = url;
  });
}
