/**
 * Full-screen overlays (the photo viewer, the planner…) that the phone's back gesture should
 * close without leaving the chat. Opening one adds a history entry; going back closes it.
 *
 * Each overlay's entry carries its own number. An overlay can also close some other way (one
 * panel swaps for another, or the thing it shows goes away); its entry is then left behind.
 * Landing on such a stale entry steps straight past it, so one tap of "back" always does
 * something you can see.
 */
let seq = 0;
const stack: { id: number; close: () => void }[] = [];
// Numbers start again after a reload, so entries also carry which page load made them. An
// entry from an earlier load counts as "no overlay".
const PAGE = Math.random().toString(36).slice(2, 10);

const current = (): number => {
  try {
    const st = history.state;
    const v = st?.hiOverlay;
    return typeof v === 'number' && st?.hiPage === PAGE ? v : 0;
  } catch { return 0; }
};

export function openOverlay(close: () => void) {
  const id = ++seq;
  stack.push({ id, close });
  try { history.pushState({ ...(history.state || {}), hiOverlay: id, hiPage: PAGE }, '', location.href); } catch { /* ignore */ }
}

/** Close the top overlay (from a button): goes back, which runs its close. */
export function closeOverlay() {
  const top = stack[stack.length - 1];
  if (!top) return;
  if (current() === top.id) history.back();
  else { stack.pop(); top.close(); }
}

/**
 * Call first in popstate handlers: true when the back gesture closed an overlay (or stepped
 * past a stale entry), so the page itself shouldn't react.
 */
export function handleOverlayPop(): boolean {
  const cur = current();
  let closed = false;
  // Close every overlay opened after the entry we're now on.
  while (stack.length && stack[stack.length - 1].id > cur) {
    stack.pop()!.close();
    closed = true;
  }
  // An entry whose overlay already closed: keep going back.
  if (cur && !stack.some((s) => s.id === cur)) {
    try { history.back(); } catch { /* ignore */ }
    return true;
  }
  return closed;
}

/** An overlay unmounted some other way: forget it (its history entry is skipped later). */
export function forgetOverlay(close: () => void) {
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i].close === close) { stack.splice(i, 1); return; }
  }
}

/** For tests. */
export const overlayDepth = () => stack.length;
