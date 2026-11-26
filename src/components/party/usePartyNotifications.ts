'use client';

import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { strings } from '@/lib/strings';
import type { WatchParty } from './useWatchParty';

const P = strings.party;
const STORAGE_KEY = 'party:alerts';
/** A reconnect within this long isn't announced as someone (re)joining. */
const REJOIN_QUIET_MS = 30_000;

// ── "alerts on/off", remembered per browser ─────────────────────────────
const listeners = new Set<() => void>();
function readEnabled() {
  try { return localStorage.getItem(STORAGE_KEY) !== 'off'; } catch { return true; }
}
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
function writeEnabled(on: boolean) {
  try { localStorage.setItem(STORAGE_KEY, on ? 'on' : 'off'); } catch { /* private mode */ }
  listeners.forEach(fn => fn());
}

/** Browser notifications need HTTPS (or localhost) — on a LAN IP only the sound works. */
export function canNotify() {
  return typeof window !== 'undefined' && window.isSecureContext && 'Notification' in window;
}

let audio: AudioContext | null = null;
function chime() {
  try {
    audio ??= new AudioContext();
    void audio.resume();
    const t = audio.currentTime;
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, t);
    osc.frequency.setValueAtTime(1320, t + 0.09);
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.12, t + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.32);
    osc.connect(gain).connect(audio.destination);
    osc.start(t);
    osc.stop(t + 0.34);
  } catch { /* no audio */ }
}

/** Test panel: chime + a system notification, whether or not you're away. */
export async function testAlert() {
  chime();
  if (!canNotify()) return 'sound-only' as const;
  if (Notification.permission === 'default') await Notification.requestPermission();
  if (Notification.permission !== 'granted') return 'denied' as const;
  new Notification('Watch party', { body: 'Test notification — alerts work.', tag: 'watch-party-test', icon: '/favicon.ico' });
  return 'ok' as const;
}

function away() {
  return document.visibilityState === 'hidden' || !document.hasFocus();
}

// Pings you (sound + system notification) about party happenings while
// you're in another tab or window: someone joining, control passing to
// you, a chat message.
export function usePartyNotifications(party: WatchParty) {
  const enabled = useSyncExternalStore(subscribe, readEnabled, () => true);
  const { state, chat, me, status } = party;

  const notify = useCallback((title: string, body?: string) => {
    if (!readEnabled() || !away()) return;
    chime();
    if (canNotify() && Notification.permission === 'granted') {
      try {
        const n = new Notification(title, { body, tag: 'watch-party', icon: '/favicon.ico' });
        n.onclick = () => { window.focus(); n.close(); };
      } catch { /* some platforms only allow it from a service worker */ }
    }
  }, []);

  const prevRef = useRef<{ ids: Set<string>; hostId: string } | null>(null);
  const goneAtRef = useRef(new Map<string, number>());
  useEffect(() => {
    if (status !== 'live' || !state || !me) { prevRef.current = null; return; }
    const ids = new Set(state.members.map(m => m.id));
    const prev = prevRef.current;
    prevRef.current = { ids, hostId: state.hostId };
    if (!prev) return; // first snapshot after (re)connecting: nothing is "new"
    const now = Date.now();
    for (const id of prev.ids) if (!ids.has(id)) goneAtRef.current.set(id, now);
    for (const m of state.members) {
      if (m.id === me || prev.ids.has(m.id)) continue;
      const goneAt = goneAtRef.current.get(m.id);
      if (goneAt && now - goneAt < REJOIN_QUIET_MS) continue;
      notify(P.alertJoined(m.name));
    }
    if (state.hostId === me && prev.hostId !== me) notify(P.alertYouHost);
  }, [state, me, status, notify]);

  const lastChatRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const last = chat[chat.length - 1];
    const seen = lastChatRef.current;
    lastChatRef.current = last?.id ?? null;
    if (seen === undefined || !last || last.id === seen || last.userId === me) return;
    notify(last.name, last.text);
  }, [chat, me, notify]);

  /** From a click: flip alerts, asking for notification permission when turning on. */
  const toggle = useCallback(() => {
    const on = !readEnabled();
    writeEnabled(on);
    if (on) chime();
    if (on && canNotify() && Notification.permission === 'default') void Notification.requestPermission();
  }, []);

  return { enabled, toggle };
}
