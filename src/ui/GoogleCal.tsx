// Planner settings → Google Calendar: connect, pick calendars, copy plans, share busy times.
import { useEffect, useState } from 'preact/hooks';
import { connectGoogle, disconnectGoogle, forgetGoogleEvents, googleCalendars, setGcalPrefs, useGcal, type GCalendar } from '../data/gcal';

export function GcalSettings({ me, onToast }: { me: string; onToast(t: string): void }) {
  const s = useGcal(me);
  const [cals, setCals] = useState<GCalendar[] | null>(null);
  const [going, setGoing] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [dropCal, setDropCal] = useState(false);
  useEffect(() => {
    if (!s?.connected) { setCals(null); return; }
    googleCalendars().then(setCals).catch(() => setCals([]));
  }, [s?.connected]);

  const connect = () => {
    setGoing(true);
    connectGoogle().catch((e) => { setGoing(false); onToast(e?.message || 'Could not open Google. Try again.'); });
  };
  const save = (p: Parameters<typeof setGcalPrefs>[1], msg?: string) =>
    setGcalPrefs(me, p).then(() => { forgetGoogleEvents(); if (msg) onToast(msg); }).catch((e) => onToast(e.message));
  const toggleCal = (id: string, on: boolean) => {
    const cur = s?.show || ['primary'];
    const next = on ? [...new Set([...cur, id])] : cur.filter((x) => x !== id);
    save({ show: next.slice(0, 10) });
  };

  return (
    <div class="pl-field gcal">
      <span class="field-label">🗓 Google Calendar</span>
      {s === null && <div class="fine">Loading…</div>}
      {s && !s.connected && (<>
        <div class="fine">See your Google events in your planner, keep your Hi plans in a “Hi” calendar in Google (edits there come back to Hi), and let Find a time check when you’re both busy.</div>
        {s.error && <div class="fine danger-text" role="alert">{s.error}</div>}
        <button type="button" class="btn-primary" disabled={going} onClick={connect}>{going ? 'Opening Google…' : 'Connect Google Calendar'}</button>
        <div class="fine">Google may say this app isn’t verified yet. That’s expected for now: tap <b>Advanced</b>, then <b>Go to hi-dropchat.web.app</b>, then allow access.</div>
      </>)}
      {s?.connected && (<>
        <div class="gcal-on" role="status">✓ Connected. Your Hi plans are in the “Hi” calendar in Google.</div>
        {s.error && <div class="fine danger-text" role="alert">{s.error}</div>}
        <div class="field-label small">Show in my planner</div>
        {cals === null && <div class="fine">Loading your calendars…</div>}
        {cals && cals.length === 0 && <div class="fine">Couldn’t load your calendars right now.</div>}
        {cals && cals.map((c) => (
          <label class="pl-toggle" key={c.id}>
            <input type="checkbox" checked={s.show.includes(c.id)} onChange={(e) => toggleCal(c.id, e.currentTarget.checked)} />
            <i class="gcal-dot" style={c.color ? { background: c.color } : undefined} /> {c.name}{c.primary ? ' (main)' : ''}
          </label>
        ))}
        <label class="pl-toggle big"><input type="checkbox" checked={s.copy} onChange={(e) => save({ copy: e.currentTarget.checked }, e.currentTarget.checked ? 'Plans will be copied to Google' : 'Plans won’t be copied any more')} /> Copy Hi plans to Google</label>
        <label class="pl-toggle big"><input type="checkbox" checked={s.shareBusy} onChange={(e) => save({ shareBusy: e.currentTarget.checked })} /> Let Find a time see when I’m busy</label>
        <div class="fine">Only the times, never what the events are. Only for people you chat with.</div>
        {!confirm
          ? <button type="button" class="chip-btn" onClick={() => setConfirm(true)}>Disconnect</button>
          : (<div class="gcal-confirm">
              <label class="pl-toggle"><input type="checkbox" checked={dropCal} onChange={(e) => setDropCal(e.currentTarget.checked)} /> Also delete the “Hi” calendar in Google</label>
              <div class="pl-pills">
                <button type="button" class="chip-btn danger-text" disabled={going} onClick={() => {
                  setGoing(true);
                  disconnectGoogle(dropCal).then(() => { forgetGoogleEvents(); onToast('Google Calendar disconnected'); })
                    .catch((e) => onToast(e?.message || 'Could not disconnect. Try again.'))
                    .finally(() => { setGoing(false); setConfirm(false); });
                }}>Disconnect</button>
                <button type="button" class="chip-btn" onClick={() => setConfirm(false)}>Keep</button>
              </div>
            </div>)}
      </>)}
    </div>
  );
}

const PROMPT_KEY = 'hi.gcalPrompt';
/** A one-time card at the top of the planner: connect Google Calendar, or "Not now" (hidden on this device). */
export function GcalPrompt({ me, onToast }: { me: string; onToast(t: string): void }) {
  const s = useGcal(me);
  const [hidden, setHidden] = useState(() => { try { return localStorage.getItem(PROMPT_KEY) === 'off'; } catch { return false; } });
  const [going, setGoing] = useState(false);
  if (hidden || !s || s.connected) return null;
  const hide = () => { setHidden(true); try { localStorage.setItem(PROMPT_KEY, 'off'); } catch { /* ignore */ } };
  const connect = () => {
    setGoing(true);
    connectGoogle().catch((e) => { setGoing(false); onToast(e?.message || 'Could not open Google. Try again.'); });
  };
  return (
    <div class="gcal-prompt" role="region" aria-label="Connect Google Calendar">
      <div class="gcal-prompt-txt">
        <b>🗓 Bring in your Google Calendar?</b>
        <span class="fine">See your Google events here, keep Hi plans in a “Hi” calendar in Google, and let Find a time check when you’re both busy.</span>
      </div>
      <div class="gcal-prompt-btns">
        <button type="button" class="btn-primary small" disabled={going} onClick={connect}>{going ? 'Opening Google…' : 'Connect'}</button>
        <button type="button" class="btn-ghost small" onClick={hide}>Not now</button>
      </div>
      <span class="fine">You can connect any time in ⚙︎ Settings.</span>
    </div>
  );
}
