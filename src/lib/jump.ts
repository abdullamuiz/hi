/** "Open this message": from search (in a chat, or across chats) to the chat that holds it. */
export interface Jump { roomId: string; tabId: string; msgId: string; atMs: number }

let pending: Jump | null = null;

/** Asks the chat that opens next to scroll to a message. */
export const requestJump = (j: Jump) => { pending = j; };

/** The chat takes its jump once, when it opens. */
export function takeJump(roomId: string): Jump | null {
  if (!pending || pending.roomId !== roomId) return null;
  const j = pending;
  pending = null;
  return j;
}

// "Open the planner" (from a planner notification): the chat list takes it once.
// The value is what to show first: '1' (the planner) or 'review' (the week review).
let plannerWanted: string | null = null;
const plannerListeners = new Set<() => void>();
export const requestPlanner = (what = '1') => { plannerWanted = what || '1'; plannerListeners.forEach((f) => f()); };
export const takePlanner = (): string | null => { const w = plannerWanted; plannerWanted = null; return w; };
export function onPlannerRequest(f: () => void) { plannerListeners.add(f); return () => { plannerListeners.delete(f); }; }
