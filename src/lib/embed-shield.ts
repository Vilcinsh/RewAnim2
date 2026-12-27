'use client';

import { useSyncExternalStore } from 'react';

// Popup/redirect blocking for third-party iframe players (EN embeds, MegaPlay).
//
// A web page can't see or block the requests a cross-origin iframe makes —
// that takes a browser extension (uBlock Origin) or an app like Electron.
// What it *can* do is sandbox the iframe without `allow-popups` and
// `allow-top-navigation`: ad tabs, popunders and "first click redirects you"
// stop working. Some players detect the sandbox and refuse to play, so it's
// switchable per source and remembered in this browser.

const KEY = 'rew:embed-shield';
const EVENT = 'rew:embed-shield-change';

/** Everything a player needs, minus popups and navigating our page away. */
export const SHIELD_SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-presentation allow-pointer-lock allow-orientation-lock';

/** Sources that refuse to play sandboxed ("please disable sandbox"), or whose bridge is tested without it. */
const DEFAULT_OFF = new Set(['megaplay', 'vidnest', 'vidfast', 'vidsrc']);
/** Never sandboxed, and no switch shown: VidRift's docs say a sandboxed frame can't play, and its API breaks. */
export const NEVER_SHIELD = new Set(['vidrift']);

function read(): Record<string, boolean> {
  try { return JSON.parse(localStorage.getItem(KEY) || '{}'); } catch { return {}; }
}

let cache: { raw: string | null; value: Record<string, boolean> } = { raw: null, value: {} };
function snapshot(): Record<string, boolean> {
  let raw: string | null = null;
  try { raw = localStorage.getItem(KEY); } catch { /* storage blocked */ }
  if (raw !== cache.raw) cache = { raw, value: read() };
  return cache.value;
}
const EMPTY: Record<string, boolean> = {};

function subscribe(cb: () => void) {
  window.addEventListener(EVENT, cb);
  window.addEventListener('storage', cb);
  return () => { window.removeEventListener(EVENT, cb); window.removeEventListener('storage', cb); };
}

export function shieldOn(prefs: Record<string, boolean>, source: string): boolean {
  if (NEVER_SHIELD.has(source)) return false;
  return prefs[source] ?? !DEFAULT_OFF.has(source);
}

export function setShield(source: string, on: boolean) {
  const next = { ...read(), [source]: on };
  try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* storage blocked */ }
  window.dispatchEvent(new Event(EVENT));
}

export function useShieldPrefs(): Record<string, boolean> {
  return useSyncExternalStore(subscribe, snapshot, () => EMPTY);
}
