'use client';

// Browser side of the admin's source-health panel: results are batched and
// sent every few seconds, and flushed with sendBeacon when the tab hides.

type Check = { source: string; kind: 'probe' | 'play'; ok: boolean; ms?: number | null };

const FLUSH_MS = 4000;
const queue: Check[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;
let hooked = false;

function flush(beacon = false) {
  if (timer) { clearTimeout(timer); timer = null; }
  if (!queue.length) return;
  const body = JSON.stringify({ checks: queue.splice(0, 60) });
  if (beacon && navigator.sendBeacon?.('/api/source-health', new Blob([body], { type: 'application/json' }))) return;
  void fetch('/api/source-health', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }).catch(() => {});
  if (queue.length) timer = setTimeout(() => flush(), FLUSH_MS);
}

/** e.g. reportSource('miruro-ally-sub', 'probe', true, 840). */
export function reportSource(source: string, kind: Check['kind'], ok: boolean, ms?: number | null) {
  if (typeof window === 'undefined') return;
  const name = source.toLowerCase().replace(/[^a-z0-9:_-]/g, '').slice(0, 48);
  if (!name) return;
  queue.push({ source: name, kind, ok, ms: ms == null ? null : Math.round(ms) });
  if (!hooked) {
    hooked = true;
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(true); });
  }
  if (!timer) timer = setTimeout(() => flush(), FLUSH_MS);
}
