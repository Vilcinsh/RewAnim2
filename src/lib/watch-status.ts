'use client';

import { useSyncExternalStore } from 'react';

// The viewer's watch status for every anime, shared by all cards on a page:
// fetched once, refreshed when the tab comes back after a while, and right
// away when something changes it (an episode finished, a MAL edit).

export type WatchStatuses = { local: Record<number, number>; mal: Record<number, string> };

const STALE_MS = 3 * 60 * 1000;
export const WATCH_STATUS_EVENT = 'rew:watch-status-stale';

let data: WatchStatuses | null = null;
let fetchedAt = 0;
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();

function load(force = false) {
  if (inflight || (!force && data && Date.now() - fetchedAt < STALE_MS)) return;
  inflight = fetch('/api/user/statuses', { cache: 'no-store' })
    .then(r => (r.ok ? r.json() : null))
    .then((d: WatchStatuses | null) => {
      if (d && typeof d === 'object') { data = { local: d.local ?? {}, mal: d.mal ?? {} }; fetchedAt = Date.now(); }
      listeners.forEach(fn => fn());
    })
    .catch(() => {})
    .finally(() => { inflight = null; });
}

let hooked = false;
function subscribe(fn: () => void) {
  listeners.add(fn);
  if (!hooked && typeof window !== 'undefined') {
    hooked = true;
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') load(); });
    window.addEventListener('episode-watched', () => load(true));
    window.addEventListener(WATCH_STATUS_EVENT, () => load(true));
  }
  load();
  return () => { listeners.delete(fn); };
}

export function useWatchStatuses(): WatchStatuses | null {
  return useSyncExternalStore(subscribe, () => data, () => null);
}

/** Tell cards their data changed (e.g. after a MAL edit). */
export function markWatchStatusStale() {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(WATCH_STATUS_EVENT));
}
