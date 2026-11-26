'use client';

import { useSyncExternalStore } from 'react';
import { SITE_TZ } from './time';

// Seasonal decorations (snow for Christmas, fireworks for New Year), picked by
// the date in Riga. Per-device on/off switch, like lite mode. For a preview
// outside the season: add ?season=christmas (or newyear, or off) to any URL —
// it sticks for the rest of the browser session.

export type Season = 'christmas' | 'newyear';

const KEY = 'rew:seasonal';
const PREVIEW_KEY = 'rew:season-preview';
export const SEASONAL_EVENT = 'rew:seasonal-change';
const EVENT = SEASONAL_EVENT;

export type SeasonPreview = 'auto' | Season | 'off';

export function getSeasonPreview(): SeasonPreview {
  try {
    const v = sessionStorage.getItem(PREVIEW_KEY);
    return v === 'christmas' || v === 'newyear' || v === 'off' ? v : 'auto';
  } catch { return 'auto'; }
}

/** Test panel: force a season (or none) for this browser session. */
export function setSeasonPreview(v: SeasonPreview) {
  try {
    if (v === 'auto') sessionStorage.removeItem(PREVIEW_KEY);
    else sessionStorage.setItem(PREVIEW_KEY, v);
  } catch { /* storage blocked */ }
  window.dispatchEvent(new Event(EVENT));
}

export function seasonFor(date: Date): Season | null {
  const [m, d] = new Intl.DateTimeFormat('en-CA', { timeZone: SITE_TZ, month: 'numeric', day: 'numeric' })
    .formatToParts(date)
    .filter(p => p.type === 'month' || p.type === 'day')
    .map(p => Number(p.value));
  if ((m === 12 && d === 31) || (m === 1 && d <= 2)) return 'newyear';
  if (m === 12) return 'christmas';
  return null;
}

/** The season to show right now (respecting a ?season= preview), or null. */
export function activeSeason(): Season | null {
  if (typeof window === 'undefined') return null;
  try {
    const param = new URLSearchParams(window.location.search).get('season');
    if (param) sessionStorage.setItem(PREVIEW_KEY, param);
    const preview = sessionStorage.getItem(PREVIEW_KEY);
    if (preview === 'christmas' || preview === 'newyear') return preview;
    if (preview === 'off') return null;
  } catch { /* storage blocked */ }
  return seasonFor(new Date());
}

export function isSeasonalOn(): boolean {
  if (typeof window === 'undefined') return true;
  try { return localStorage.getItem(KEY) !== '0'; } catch { return true; }
}

export function setSeasonalOn(on: boolean) {
  try { localStorage.setItem(KEY, on ? '1' : '0'); } catch { /* storage blocked */ }
  window.dispatchEvent(new Event(EVENT));
}

function subscribe(cb: () => void) {
  window.addEventListener(EVENT, cb);
  window.addEventListener('storage', cb);
  return () => { window.removeEventListener(EVENT, cb); window.removeEventListener('storage', cb); };
}

export function useSeasonalOn(): boolean {
  return useSyncExternalStore(subscribe, isSeasonalOn, () => true);
}
