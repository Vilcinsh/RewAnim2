'use client';

import { useEffect, useState } from 'react';
import { strings } from '@/lib/strings';
import { PARTY_REACTIONS } from '@/lib/party-shared';
import { formatClockTime } from '@/lib/party-format';
import ReactionButton from './ReactionButton';
import { expectedPosition, type WatchParty } from './useWatchParty';

const P = strings.party;

type Props = {
  party: WatchParty;
  needsGesture: boolean;
  onResume: () => void;
  /**
   * The player's controls are showing (mouse moved / paused): the emoji button
   * comes and goes with them. 'hover' = no way to tell (a foreign iframe
   * swallows mouse moves) → it stays invisible until the pointer is on it.
   */
  controlsVisible: boolean | 'hover';
  /** This viewer isn't on the host's exact source, so timestamps won't line up. */
  sourceMismatch?: boolean;
  /** MegaPlay's bridge isn't answering, so we can't drive it: show where the host is instead. */
  unsynced?: boolean;
  /** Over an iframe, which can't host our controls: we bring our own fullscreen button. */
  onToggleFullscreen?: () => void;
  /** The player only starts from a click inside it (VidRift): say so instead of offering a button. */
  gestureInFrame?: boolean;
};

// Drawn inside the video player so reactions, the emoji picker and
// "waiting for…" stay visible in fullscreen. Only its own buttons catch clicks.
export default function PartyOverlay({ party, needsGesture, onResume, controlsVisible, sourceMismatch, unsynced, onToggleFullscreen, gestureInFrame }: Props) {
  const { state, status, reactions, isHost, send, stateRef, offsetRef } = party;
  const [pickerOpen, setPickerOpen] = useState(false);
  const [hostPos, setHostPos] = useState<number | null>(null);
  // Server-clock "now", ticking only while the host-handoff countdown shows.
  const [serverNow, setServerNow] = useState(0);
  const counting = !!state?.hostAwaySince && !state.hostOnline;
  useEffect(() => {
    if (!counting) return;
    const iv = setInterval(() => setServerNow(Date.now() + offsetRef.current), 200);
    return () => clearInterval(iv);
  }, [counting, offsetRef]);

  useEffect(() => {
    if (!unsynced || isHost) return;
    const update = () => {
      const s = stateRef.current;
      setHostPos(s ? expectedPosition(s, offsetRef.current) : null);
    };
    update();
    const iv = setInterval(update, 1000);
    return () => clearInterval(iv);
  }, [unsynced, isHost, stateRef, offsetRef]);

  function react(emoji: string) {
    void send({ type: 'react', emoji });
  }

  // 1–9 fire the first nine reactions — handy for spamming in fullscreen.
  useEffect(() => {
    if (status !== 'live') return;
    function onKey(e: KeyboardEvent) {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      const n = Number(e.key);
      if (!Number.isInteger(n) || n < 1 || n > 9) return;
      const emoji = PARTY_REACTIONS[n - 1];
      if (emoji) void send({ type: 'react', emoji });
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [status, send]);

  let pill: string | null = null;
  if (status === 'connecting') pill = P.connecting;
  else if (status === 'reconnecting') pill = P.reconnecting;
  else if (state) {
    if (state.waitingFor.length) pill = P.waitingFor(state.waitingFor);
    else if (!state.hostOnline && !isHost) {
      const left = state.hostAwaySince && serverNow
        ? Math.max(0, Math.ceil((state.hostAwaySince + state.handoffMs - serverNow) / 1000)) : null;
      pill = left !== null ? `${P.hostOffline} · ${P.handoffIn(left)}` : P.hostOffline;
    }
    else if (unsynced) pill = isHost ? P.mpHost : P.mpGuest(formatClockTime(hostPos ?? state.position), state.playing);
    else if (sourceMismatch) pill = P.sourceMismatch;
    else if (!state.intentPlaying && !isHost) pill = P.pausedByHost;
  }

  // Controls hid (idle mouse, fullscreen): the open picker goes with them.
  if (controlsVisible === false && pickerOpen) setPickerOpen(false);
  const hoverOnly = controlsVisible === 'hover';
  const showPicker = status === 'live' && controlsVisible !== false;

  return (
    <div className="pointer-events-none absolute inset-0 z-20">
      {pill && (
        <div role="status" className="absolute left-4 top-4 flex max-w-[calc(100%-32px)] items-center gap-2 rounded-full border border-white/15 bg-black/70 px-3.5 py-1.5 text-[13px] font-medium text-white backdrop-blur-sm">
          <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--primary)]" aria-hidden="true" />
          <span className="truncate">{pill}</span>
        </div>
      )}

      {needsGesture && (gestureInFrame ? (
        <div className="absolute inset-x-0 top-1/2 flex -translate-y-1/2 justify-center">
          <p className="m-0 rounded-full border border-white/20 bg-black/75 px-5 py-3 text-sm font-semibold text-white backdrop-blur-sm">
            ▶ {P.clickPlayer}
          </p>
        </div>
      ) : (
        <div className="absolute inset-0 flex items-center justify-center">
          <button type="button" onClick={e => { e.stopPropagation(); onResume(); }}
            className="pointer-events-auto rounded-full border border-white/20 bg-black/75 px-5 py-3 text-sm font-semibold text-white backdrop-blur-sm transition-colors hover:bg-[var(--primary)]">
            ▶ {P.tapToJoin}
          </button>
        </div>
      ))}

      {reactions.map(r => (
        <div key={r.id} className="animate-party-float absolute bottom-24 flex flex-col items-center"
          style={{ right: `${r.x}%`, '--drift': `${r.drift}px` } as React.CSSProperties}>
          <span className="drop-shadow-[0_2px_6px_rgba(0,0,0,0.6)]" style={{ fontSize: `${2.25 * r.scale}rem`, lineHeight: 1 }}>{r.emoji}</span>
          <span className="mt-0.5 rounded bg-black/60 px-1.5 text-[11px] text-white/90">{r.name}</span>
        </div>
      ))}

      {onToggleFullscreen && (
        // Invisible, sitting exactly on MP's own fullscreen icon (bottom-right
        // of their control bar): their icon shows through, the click is ours —
        // so fullscreen takes the overlay along instead of only their iframe.
        <button type="button" onClick={onToggleFullscreen} aria-label={P.fullscreen} title={P.fullscreen}
          className="pointer-events-auto absolute bottom-[3px] right-[10px] h-10 w-11 rounded-md transition-colors hover:bg-white/10" />
      )}

      {showPicker && (
        <div data-no-video-toggle className={`pointer-events-auto absolute bottom-[92px] right-3 flex flex-col items-end gap-2 transition-opacity duration-300 ${
          hoverOnly && !pickerOpen ? 'opacity-0 hover:opacity-100 focus-within:opacity-100' : ''
        }`}>
          {pickerOpen && (
            <div role="group" aria-label={P.reactions} title={P.reactHint}
              className="grid grid-cols-6 gap-0.5 rounded-xl border border-white/15 bg-black/75 p-1.5 backdrop-blur-sm">
              {PARTY_REACTIONS.map(e => (
                <ReactionButton key={e} emoji={e} label={P.react(e)} onReact={react}
                  className="flex h-9 w-9 items-center justify-center rounded-lg text-xl transition-transform hover:scale-110 hover:bg-white/10 active:scale-95" />
              ))}
            </div>
          )}
          <div className="flex gap-2">
            <button type="button" onClick={() => setPickerOpen(o => !o)} aria-expanded={pickerOpen} aria-label={P.reactions}
              className={`flex h-10 w-10 items-center justify-center rounded-full border text-xl text-white backdrop-blur-sm transition-colors ${
                pickerOpen ? 'border-[var(--primary)] bg-[var(--primary)]/30' : 'border-white/15 bg-black/70 hover:bg-black/85'
              }`}>
              {pickerOpen ? '×' : '😂'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
