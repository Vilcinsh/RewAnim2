'use client';

import { useEffect, useState, useSyncExternalStore } from 'react';
import Link from 'next/link';
import { useLite, setLite } from '@/lib/lite';
import {
  getSeasonPreview, setSeasonPreview, useSeasonalOn, setSeasonalOn, SEASONAL_EVENT, type SeasonPreview,
} from '@/lib/seasonal';
import { testAlert } from '@/components/party/usePartyNotifications';

// Admin-only floating test panel: flip the site's looks and poke the player
// into states that normally take minutes of watching to reach. Everything
// here is local to this browser — nothing is saved for other users.

const OPEN_KEY = 'rew:test-panel';

const PAGES: [string, string][] = [
  ['/dashboard', 'Sākums'], ['/search', 'Katalogs'], ['/airing', 'Grafiks'], ['/trending', 'Trending'],
  ['/popular', 'Populārie'], ['/stats', 'Stats'], ['/profile', 'Profils'], ['/admin', 'Admin'],
];

const SEASONS: [SeasonPreview, string][] = [
  ['auto', 'Auto'], ['christmas', '❄️ Ziemassv.'], ['newyear', '🎆 Jaunais g.'], ['off', 'Izsl.'],
];

function subscribeSeason(cb: () => void) {
  window.addEventListener(SEASONAL_EVENT, cb);
  return () => window.removeEventListener(SEASONAL_EVENT, cb);
}

/** Sent to VideoPlayer / useWatchParty, which listen for it. */
function poke(action: string) {
  window.dispatchEvent(new CustomEvent('rew:test', { detail: action }));
}

export default function TestPanel() {
  const [open, setOpen] = useState(false);
  const [hasVideo, setHasVideo] = useState(false);
  const [alertNote, setAlertNote] = useState<string | null>(null);
  const lite = useLite();
  const seasonalOn = useSeasonalOn();
  const season = useSyncExternalStore(subscribeSeason, getSeasonPreview, () => 'auto' as SeasonPreview);

  // Remember open/closed; Ctrl+Shift+D toggles.
  useEffect(() => {
    const id = setTimeout(() => {
      try { setOpen(localStorage.getItem(OPEN_KEY) === '1'); } catch { /* storage blocked */ }
    }, 0);
    function onKey(e: KeyboardEvent) {
      if (e.ctrlKey && e.shiftKey && (e.key === 'D' || e.key === 'd')) {
        e.preventDefault();
        setOpen(o => !o);
      }
    }
    window.addEventListener('keydown', onKey);
    return () => { clearTimeout(id); window.removeEventListener('keydown', onKey); };
  }, []);
  useEffect(() => {
    try { localStorage.setItem(OPEN_KEY, open ? '1' : '0'); } catch { /* storage blocked */ }
  }, [open]);

  // Player buttons only make sense when a <video> is on the page.
  useEffect(() => {
    if (!open) return;
    const check = () => setHasVideo(!!document.querySelector('video'));
    const id = setInterval(check, 1000);
    check();
    return () => clearInterval(id);
  }, [open]);

  async function onAlert() {
    const r = await testAlert();
    setAlertNote(r === 'ok' ? 'Nosūtīts ✓' : r === 'denied' ? 'Pārlūks bloķē paziņojumus — tikai skaņa' : 'Tikai skaņa (vajag HTTPS vai localhost)');
    setTimeout(() => setAlertNote(null), 4000);
  }

  const chip = (active: boolean) =>
    `h-8 rounded-md px-2.5 text-[12px] font-medium transition-colors ${active ? 'bg-accent text-white' : 'bg-surface-3 text-fg-2 hover:text-fg'}`;
  const btn = 'h-8 rounded-md bg-surface-3 px-2.5 text-[12px] font-medium text-fg-2 transition-colors hover:text-fg disabled:cursor-not-allowed disabled:opacity-40';
  const label = 'text-[10px] font-bold tracking-[1.2px] text-muted';

  return (
    <div className="fixed bottom-20 left-3 z-[80] flex flex-col items-start gap-2 lg:bottom-4">
      {open && (
        <div role="dialog" aria-label="Testa panelis"
          className="flex max-h-[70vh] w-[min(320px,calc(100vw-24px))] flex-col gap-4 overflow-y-auto rounded-xl border border-line-strong bg-surface p-4 shadow-2xl">
          <div className="flex items-center justify-between">
            <p className="m-0 text-sm font-bold">🧪 Testa panelis</p>
            <span className="text-[11px] text-muted">Ctrl+Shift+D</span>
          </div>

          <section className="flex flex-col gap-2">
            <span className={label}>SEZONA</span>
            <div className="flex flex-wrap gap-1.5">
              {SEASONS.map(([v, text]) => (
                <button key={v} type="button" className={chip(season === v)} onClick={() => setSeasonPreview(v)}>{text}</button>
              ))}
            </div>
            <p className="m-0 text-[11px] text-muted">Skatīšanās lapā sniegs netiek rādīts.</p>
          </section>

          <section className="flex flex-col gap-2">
            <span className={label}>DISPLEJS</span>
            <div className="flex flex-wrap gap-1.5">
              <button type="button" className={chip(lite)} onClick={() => setLite(!lite)}>Lite režīms</button>
              <button type="button" className={chip(seasonalOn)} onClick={() => setSeasonalOn(!seasonalOn)}>Sezonas efekti</button>
            </div>
          </section>

          <section className="flex flex-col gap-2">
            <span className={label}>ATSKAŅOTĀJS</span>
            <div className="flex flex-wrap gap-1.5">
              <button type="button" className={btn} disabled={!hasVideo} onClick={() => poke('next')}>“Up next” kartīte</button>
              <button type="button" className={btn} disabled={!hasVideo} onClick={() => poke('resume')}>“Resumed at”</button>
              <button type="button" className={btn} disabled={!hasVideo} onClick={() => poke('outro')}>Uz outro</button>
              <button type="button" className={btn} disabled={!hasVideo} onClick={() => poke('end')}>Uz beigām (−20 s)</button>
              <button type="button" className={btn} disabled={!hasVideo} onClick={() => poke('fs')}>Pilnekrāns</button>
            </div>
            {!hasVideo && <p className="m-0 text-[11px] text-muted">Atver kādu sēriju.</p>}
          </section>

          <section className="flex flex-col gap-2">
            <span className={label}>WATCH PARTY & PAZIŅOJUMI</span>
            <div className="flex flex-wrap gap-1.5">
              <button type="button" className={btn} onClick={() => poke('reactions')}>Reakciju zalve</button>
              <button type="button" className={btn} onClick={onAlert}>Testa paziņojums</button>
            </div>
            <p className="m-0 text-[11px] text-muted">{alertNote ?? 'Reakcijas redzamas tikai, ja esi party (tikai tev).'}</p>
          </section>

          <section className="flex flex-col gap-2">
            <span className={label}>LAPAS</span>
            <div className="flex flex-wrap gap-1.5">
              {PAGES.map(([href, text]) => (
                <Link key={href} href={href} className={btn + ' inline-flex items-center'}>{text}</Link>
              ))}
            </div>
          </section>
        </div>
      )}
      <button type="button" onClick={() => setOpen(o => !o)} aria-expanded={open} aria-label="Testa panelis"
        title="Testa panelis (Ctrl+Shift+D)"
        className={`flex h-10 w-10 items-center justify-center rounded-full border text-lg shadow-lg transition-colors ${
          open ? 'border-accent bg-accent-soft' : 'border-line-strong bg-surface hover:border-line-hover'
        }`}>
        🧪
      </button>
    </div>
  );
}
