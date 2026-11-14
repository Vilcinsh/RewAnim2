'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { PartyState } from '@/lib/party';
import type { PlayerHandle, SyncTarget } from '@/components/player/VideoPlayer';
import { expectedPosition } from './useWatchParty';

const TICK_MS = 250;
/** Further off than this: jump. */
const HARD_SYNC_S = 1.0;
/** Start quietly speeding up / slowing down past this… */
const SOFT_START_S = 0.15;
/** …and stop once back within this (hysteresis, so the rate doesn't flicker). */
const SOFT_STOP_S = 0.04;
/** Rate change per second of drift, clamped — big drifts catch up faster. */
const NUDGE_PER_S = 0.12;
const NUDGE_MIN = 0.02;
const NUDGE_MAX = 0.1;
/** A brief stall shorter than this doesn't pause the whole room. */
const STALL_GRACE_MS = 800;
/** After we jump, give the (possibly slow, proxied) stream this long to land before jumping again. */
const SEEK_SETTLE_MS = 8000;
/** A player that can only jump (MegaPlay's iframe) — no rate nudging, so jump sooner. */
const COARSE_SYNC_S = 0.7;
/** Cap on how far ahead we aim a jump to cover the time the seek takes to load. */
const MAX_LEAD_S = 3;

// The <video> is an external DOM object, not React state — mutate it via
// plain helpers so the compiler doesn't treat it as a frozen hook value.
function setTime(v: SyncTarget, t: number) { v.currentTime = t; }
function setRate(v: SyncTarget, r: number) { if (!v.coarse && v.playbackRate !== r) v.playbackRate = r; }

type Opts = {
  enabled: boolean;
  playerRef: React.RefObject<PlayerHandle | null>;
  stateRef: React.RefObject<PartyState | null>;
  offsetRef: React.RefObject<number>;
  /** Changes whenever the shared state changes, so we react immediately. */
  stateVersion: unknown;
  onBuffering: (value: boolean) => void;
  /** Seconds ahead (+) / behind (−) the room, or null when it can't be told. */
  onDrift?: (drift: number | null) => void;
};

// Makes the local <video> follow the room's shared playhead. Runs for the
// host too: the host's own clicks update the room first (optimistically),
// and this loop then simply agrees with them — so "everyone waits for the
// slowest viewer" pauses the host exactly like everyone else.
export function usePartyFollower({ enabled, playerRef, stateRef, offsetRef, stateVersion, onBuffering, onDrift }: Opts) {
  const [needsGesture, setNeedsGesture] = useState(false);
  const playPendingRef = useRef(false);
  const bufferingRef = useRef<boolean | null>(null);
  const stallSinceRef = useRef<number | null>(null);
  const seekAtRef = useRef(0);
  const nudgingRef = useRef(false);
  // How far ahead to aim a jump so that, once the seek has loaded, we come
  // out on the room's playhead instead of behind it. Learned from each jump.
  const leadRef = useRef(0);
  const measuringRef = useRef<number | null>(null);
  const onBufferingRef = useRef(onBuffering);
  useEffect(() => { onBufferingRef.current = onBuffering; }, [onBuffering]);
  const onDriftRef = useRef(onDrift);
  useEffect(() => { onDriftRef.current = onDrift; }, [onDrift]);

  const tick = useCallback(() => {
    const s = stateRef.current;
    const handle = playerRef.current;
    const v = handle?.video ?? null;
    if (!enabled || !s) return;

    // Only count as "buffering" when the room wants to play — otherwise a
    // paused viewer without data would hold everyone up forever. A seek is
    // reported at once; a short mid-playback stall (common on proxied EN
    // streams) only after STALL_GRACE_MS, so it doesn't stop-start everyone.
    const now = Date.now();
    const stalled = s.intentPlaying && (!v || v.readyState < 3 || v.seeking);
    if (stalled) stallSinceRef.current ??= now;
    else stallSinceRef.current = null;
    const buffering = stalled && (!!v?.seeking || now - (stallSinceRef.current ?? now) >= STALL_GRACE_MS);
    if (buffering !== bufferingRef.current) {
      bufferingRef.current = buffering;
      onBufferingRef.current(buffering);
    }

    if (!v || !handle || v.readyState < 1) { onDriftRef.current?.(null); return; }

    const dur = Number.isFinite(v.duration) ? v.duration : Infinity;
    const target = Math.min(expectedPosition(s, offsetRef.current), Math.max(0, dur - 0.3));
    const diff = v.currentTime - target;

    // A jump made while playing has landed: however far behind (or ahead)
    // of the room it came out is how much to adjust the aim next time.
    if (measuringRef.current !== null && !v.seeking && v.readyState >= 3 && !v.paused) {
      leadRef.current = Math.min(MAX_LEAD_S, Math.max(0, leadRef.current - diff * 0.8));
      measuringRef.current = null;
    }
    const atEnd = v.ended || target >= dur - 0.35;
    // Our last jump hasn't produced playable data yet — jumping again now
    // would just restart the load and chase the target forever.
    const landing = (v.seeking || v.readyState < 3) && now - seekAtRef.current < SEEK_SETTLE_MS;
    const jump = (t: number) => { setTime(v, t); seekAtRef.current = now; };
    // Mid-jump numbers are meaningless; otherwise this is what the member list shows.
    if (atEnd) onDriftRef.current?.(null);
    else if (!landing && !v.seeking && v.readyState >= 3) onDriftRef.current?.(diff);

    if (s.playing && !atEnd) {
      if (landing) {
        setRate(v, 1);
      } else if (!v.seeking && Math.abs(diff) > (v.coarse ? COARSE_SYNC_S : HARD_SYNC_S)) {
        jump(Math.min(target + leadRef.current, Math.max(0, dur - 0.3)));
        measuringRef.current = now;
        nudgingRef.current = false;
        setRate(v, 1);
      } else if (!v.coarse) {
        const off = Math.abs(diff);
        if (off > SOFT_START_S) nudgingRef.current = true;
        else if (off < SOFT_STOP_S) nudgingRef.current = false;
        if (nudgingRef.current) {
          const n = Math.min(NUDGE_MAX, Math.max(NUDGE_MIN, off * NUDGE_PER_S));
          setRate(v, diff > 0 ? 1 - n : 1 + n);
        } else {
          setRate(v, 1);
        }
      }
      if (v.paused && !playPendingRef.current) {
        playPendingRef.current = true;
        handle.play()
          .then(ok => setNeedsGesture(!ok))
          .finally(() => { playPendingRef.current = false; });
      }
    } else {
      nudgingRef.current = false;
      measuringRef.current = null;
      setRate(v, 1);
      if (!v.paused) v.pause();
      // Paused: line up exactly, no lead needed.
      if (!landing && !v.seeking && !atEnd && Math.abs(diff) > (v.coarse ? 0.4 : 0.1)) jump(target);
    }
  }, [enabled, playerRef, stateRef, offsetRef]);

  useEffect(() => {
    if (!enabled) {
      // Don't leave the room waiting on us after we stop following.
      if (bufferingRef.current) onBufferingRef.current(false);
      onDriftRef.current?.(null);
      bufferingRef.current = null;
      stallSinceRef.current = null;
      // eslint-disable-next-line react-hooks/set-state-in-effect -- reset when leaving a party
      setNeedsGesture(false);
      return;
    }
    const iv = setInterval(tick, TICK_MS);
    return () => clearInterval(iv);
  }, [enabled, tick]);

  useEffect(() => { tick(); }, [stateVersion, tick]);

  /** Called from a real click, which lets the browser allow playback. */
  const resume = useCallback(() => {
    const handle = playerRef.current;
    if (!handle) return;
    if (stateRef.current?.playing) handle.play(true).then(ok => setNeedsGesture(!ok));
    else setNeedsGesture(false);
  }, [playerRef, stateRef]);

  return { needsGesture, resume };
}
