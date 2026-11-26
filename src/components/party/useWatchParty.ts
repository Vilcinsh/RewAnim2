'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChatMessage, PartyAction, PartyState } from '@/lib/party';

export type PartyStatus = 'idle' | 'connecting' | 'live' | 'reconnecting' | 'closed' | 'missing';
export type FloatingReaction = { id: string; emoji: string; name: string; x: number; drift: number; scale: number };

const REACTION_MS = 2600;
/** Host ignores echoes this long after its own action, so a stale broadcast can't yank it back. */
const HOST_ECHO_GRACE_MS = 400;

/** Where the shared playhead should be right now, in this browser's clock. */
export function expectedPosition(s: PartyState, offsetMs: number) {
  if (!s.playing) return s.position;
  return s.position + Math.max(0, Date.now() + offsetMs - s.at) / 1000;
}

export function useWatchParty(partyId: string | null) {
  const [state, setState] = useState<PartyState | null>(null);
  const [chat, setChat] = useState<ChatMessage[]>([]);
  const [reactions, setReactions] = useState<FloatingReaction[]>([]);
  const [me, setMe] = useState<string | null>(null);
  const [status, setStatus] = useState<PartyStatus>('idle');

  const stateRef = useRef<PartyState | null>(null);
  // Server clock minus ours. Network latency only ever makes a sample look
  // smaller than the truth, so the largest recent sample is the best guess.
  const offsetRef = useRef(0);
  const samplesRef = useRef<number[]>([]);
  const pendingControlsRef = useRef(0);
  const lastControlRef = useRef(0);
  const meRef = useRef<string | null>(null);

  const sample = useCallback((serverNow: unknown) => {
    if (typeof serverNow !== 'number') return;
    const s = samplesRef.current;
    s.push(serverNow - Date.now());
    if (s.length > 12) s.shift();
    offsetRef.current = Math.max(...s);
  }, []);

  const applyState = useCallback((next: PartyState) => {
    const isHost = meRef.current === next.hostId;
    const prev = stateRef.current;
    const busy = pendingControlsRef.current > 0 || Date.now() - lastControlRef.current < HOST_ECHO_GRACE_MS;
    // Keep the host's own optimistic playhead while its action is in flight;
    // everything else (members, source, waiting list) still updates.
    const merged = isHost && busy && prev
      ? { ...next, intentPlaying: prev.intentPlaying, playing: prev.playing && next.waitingFor.length === 0, position: prev.position, at: prev.at }
      : next;
    stateRef.current = merged;
    setState(merged);
  }, []);

  useEffect(() => {
    if (!partyId) {
      stateRef.current = null;
      // eslint-disable-next-line react-hooks/set-state-in-effect -- reset when leaving a party
      setState(null);
      setChat([]);
      setStatus('idle');
      return;
    }

    setStatus('connecting');
    const timers = new Set<ReturnType<typeof setTimeout>>();
    let es: EventSource | null = null;
    let stopped = false;
    let ended = false;
    let failures = 0;
    const later = (fn: () => void, ms: number) => {
      const t = setTimeout(() => { timers.delete(t); fn(); }, ms);
      timers.add(t);
    };
    const url = `/api/party/${encodeURIComponent(partyId)}`;

    // EventSource gives up for good on *any* non-200 answer — a dev-server
    // recompile, a proxy hiccup — not just a missing room. So on that, ask
    // the server whether the room really is gone; only a 404 means it is.
    async function onFatal() {
      if (stopped || ended) return;
      let gone = false;
      try { gone = (await fetch(url, { cache: 'no-store' })).status === 404; } catch { /* offline: retry */ }
      if (stopped) return;
      if (gone) { setStatus('missing'); return; }
      setStatus('reconnecting');
      failures += 1;
      later(connect, Math.min(10_000, 1000 * 2 ** Math.min(failures - 1, 4)));
    }

    function connect() {
      if (stopped) return;
      const src = new EventSource(`${url}/events`);
      es = src;
      src.addEventListener('init', e => {
        failures = 0;
        const d = JSON.parse((e as MessageEvent).data);
        sample(d.now);
        meRef.current = d.you;
        setMe(d.you);
        setChat(d.chat ?? []);
        applyState(d.state);
        setStatus('live');
      });
      // Keep-alive that also carries the server clock: more samples, better offset.
      src.addEventListener('ping', e => {
        try { sample(JSON.parse((e as MessageEvent).data).now); } catch { /* ignore */ }
      });
      src.addEventListener('state', e => {
        const d = JSON.parse((e as MessageEvent).data);
        sample(d.now);
        applyState(d.state);
      });
      src.addEventListener('chat', e => {
        const msg = JSON.parse((e as MessageEvent).data) as ChatMessage;
        setChat(c => [...c.slice(-99), msg]);
      });
      src.addEventListener('react', e => {
        const d = JSON.parse((e as MessageEvent).data);
        const r: FloatingReaction = {
          id: d.id, emoji: d.emoji, name: d.name,
          x: 4 + Math.random() * 30,
          drift: (Math.random() - 0.5) * 60,
          scale: 0.85 + Math.random() * 0.45,
        };
        setReactions(list => [...list.slice(-50), r]);
        later(() => setReactions(list => list.filter(x => x.id !== r.id)), REACTION_MS);
      });
      src.addEventListener('closed', () => {
        ended = true;
        src.close();
        setStatus('closed');
      });
      src.onerror = () => {
        if (ended || stopped) return;
        // CONNECTING: a dropped connection the browser is already retrying.
        if (src.readyState === EventSource.CLOSED) { src.close(); void onFatal(); }
        else setStatus('reconnecting');
      };
    }
    connect();

    return () => {
      stopped = true;
      es?.close();
      timers.forEach(clearTimeout);
    };
  }, [partyId, sample, applyState]);

  // Admin test panel: a local burst of fake reactions (nothing is sent).
  useEffect(() => {
    function onTest(e: Event) {
      if ((e as CustomEvent<string>).detail !== 'reactions') return;
      const emojis = ['😂', '🔥', '💀', '❤️', '🎉', '😱', '👏', '😭'];
      for (let i = 0; i < 14; i++) {
        setTimeout(() => {
          const r: FloatingReaction = {
            id: `test-${Date.now()}-${i}`, emoji: emojis[i % emojis.length], name: 'Test',
            x: 4 + Math.random() * 30, drift: (Math.random() - 0.5) * 60, scale: 0.85 + Math.random() * 0.45,
          };
          setReactions(list => [...list.slice(-50), r]);
          setTimeout(() => setReactions(list => list.filter(x => x.id !== r.id)), REACTION_MS);
        }, i * 90);
      }
    }
    window.addEventListener('rew:test', onTest);
    return () => window.removeEventListener('rew:test', onTest);
  }, []);

  const send = useCallback(async (action: PartyAction) => {
    if (!partyId) return false;
    try {
      const res = await fetch(`/api/party/${encodeURIComponent(partyId)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(action),
      });
      return res.ok;
    } catch {
      return false;
    }
  }, [partyId]);

  /** Host play/pause/seek: applied locally right away, then sent. */
  const control = useCallback((playing: boolean, position: number) => {
    const prev = stateRef.current;
    if (prev) {
      const next = {
        ...prev,
        intentPlaying: playing,
        playing: playing && prev.waitingFor.length === 0,
        position,
        at: Date.now() + offsetRef.current,
      };
      stateRef.current = next;
      setState(next);
    }
    pendingControlsRef.current += 1;
    lastControlRef.current = Date.now();
    // `at` (server clock): lets the server add the time this spent in flight.
    send({ type: 'control', playing, position, at: Date.now() + offsetRef.current }).finally(() => {
      pendingControlsRef.current -= 1;
      lastControlRef.current = Date.now();
    });
  }, [send]);

  const isHost = !!state && !!me && state.hostId === me;

  return { state, stateRef, offsetRef, chat, reactions, me, status, isHost, send, control };
}

export type WatchParty = ReturnType<typeof useWatchParty>;
