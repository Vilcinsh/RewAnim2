'use client';

import { useEffect, useState } from 'react';
import { strings } from '@/lib/strings';
import { CheckIcon, SpinnerIcon } from '@/components/ui/icons';
import { markWatchStatusStale } from '@/lib/watch-status';

const M = strings.mal;
const STATUSES = ['watching', 'completed', 'on_hold', 'dropped', 'plan_to_watch'] as const;
type Status = typeof STATUSES[number];
type Mine = { status: Status | null; score: number; episodes: number; totalEpisodes: number | null };

type Props = {
  animeId: number;
  malId: number | null;
  totalEpisodes: number | null;
  /** Episodes finished (85 %+) on this site. */
  watchedHere: number;
};

// The viewer's own status for this anime: what they've watched here, and —
// with a linked MyAnimeList account — their MAL status, score and episode
// count, editable in place.
export default function MalStatusPanel({ animeId, malId, totalEpisodes, watchedHere }: Props) {
  const [account, setAccount] = useState<{ configured: boolean; connected: boolean } | null>(null);
  const [mine, setMine] = useState<Mine | null>(null);
  const [state, setState] = useState<'idle' | 'loading' | 'saving' | 'saved' | 'error' | 'loadError'>('loading');

  useEffect(() => {
    let stop = false;
    (async () => {
      try {
        const me = await (await fetch('/api/mal/me', { cache: 'no-store' })).json();
        if (stop) return;
        setAccount({ configured: !!me.configured, connected: !!me.connected });
        if (!me.connected || !malId) { setState('idle'); return; }
        const res = await fetch(`/api/mal/anime?mal_id=${malId}`, { cache: 'no-store' });
        const d = await res.json();
        if (stop) return;
        if (!res.ok) { setState('loadError'); return; }
        setMine({ status: d.status ?? null, score: d.score ?? 0, episodes: d.episodes ?? 0, totalEpisodes: d.totalEpisodes ?? null });
        setState('idle');
      } catch { if (!stop) setState('loadError'); }
    })();
    return () => { stop = true; };
  }, [malId]);

  useEffect(() => {
    if (state !== 'saved') return;
    const id = setTimeout(() => setState('idle'), 2000);
    return () => clearTimeout(id);
  }, [state]);

  async function save(change: Partial<Mine>) {
    if (!malId || !mine) return;
    const prev = mine;
    const next = { ...mine, ...change };
    setMine(next);
    setState('saving');
    try {
      const res = await fetch('/api/mal/anime', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mal_id: malId, ...change }),
      });
      if (!res.ok) throw new Error();
      setState('saved');
      markWatchStatusStale();
    } catch {
      setMine(prev);
      setState('error');
    }
  }

  const total = mine?.totalEpisodes ?? totalEpisodes;
  const here = watchedHere === 0 ? M.hereNone
    : total && watchedHere >= total ? M.hereDone : M.hereWatched(watchedHere, total);
  const field = 'h-9 rounded-btn border border-line-strong bg-surface-2 px-2.5 text-[13px] text-fg outline-none focus:border-line-hover pointer-coarse:h-11 disabled:opacity-50';
  const btn = 'h-9 rounded-btn border border-line-strong bg-surface-2 px-3 text-[13px] font-semibold text-fg-2 transition-colors hover:text-fg pointer-coarse:h-11 disabled:opacity-50';
  const busy = state === 'saving';

  return (
    <section aria-label={M.yourStatus} className="flex flex-col gap-3 rounded-panel border border-line bg-surface p-[18px]">
      <span className="text-xs font-bold tracking-[1px] text-muted">{M.yourStatus.toUpperCase()}</span>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className={`inline-flex items-center gap-1.5 text-sm ${watchedHere ? 'text-fg' : 'text-muted'}`}>
          {total && watchedHere >= total && <CheckIcon size={14} strokeWidth={2.5} className="text-success" />}
          {here}
        </span>
        <span className="flex items-center gap-1.5 text-xs text-muted" aria-live="polite">
          {state === 'loading' || busy ? <SpinnerIcon size={12} /> : null}
          {state === 'saved' && <><CheckIcon size={12} strokeWidth={2.5} className="text-success" />{M.saved}</>}
          {state === 'error' && <span className="text-accent-fg">{M.saveFailed}</span>}
          {state === 'loadError' && <span className="text-accent-fg">{M.loadFailed}</span>}
        </span>
      </div>

      {account && !account.connected && (
        account.configured ? (
          <div className="flex flex-wrap items-center gap-3">
            <a href={`/api/mal/connect?return=${encodeURIComponent(`/anime/${animeId}`)}`}
              className="flex h-9 items-center rounded-btn bg-[#2e51a2] px-3.5 text-[13px] font-semibold text-white transition-colors hover:brightness-110 pointer-coarse:h-11">
              {M.connect}
            </a>
            <span className="text-xs text-muted">{M.connectHint}</span>
          </div>
        ) : null
      )}

      {account?.connected && malId && mine && (
        <div className="flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1 text-xs text-muted">
            {M.status}
            <select value={mine.status ?? ''} disabled={busy} className={field}
              onChange={e => {
                const v = e.target.value as Status | '';
                if (!v) { void save({ status: null }); return; }
                // Completing also fills in the episode count.
                void save(v === 'completed' && total ? { status: v, episodes: total } : { status: v });
              }}>
              <option value="">{M.notOnList}</option>
              {STATUSES.map(s => <option key={s} value={s}>{M.statuses[s]}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs text-muted">
            {M.score}
            <select value={mine.score} disabled={busy || !mine.status} className={field}
              onChange={e => void save({ score: Number(e.target.value) })}>
              <option value={0}>{M.noScore}</option>
              {[10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map(n => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
          <div className="flex flex-col gap-1 text-xs text-muted">
            {M.episodes}
            <div className="flex items-center gap-1.5">
              <span className="min-w-[64px] text-sm tabular-nums text-fg">{mine.episodes}{total ? ` / ${total}` : ''}</span>
              <button type="button" className={btn} disabled={busy || (!!total && mine.episodes >= total)}
                onClick={() => {
                  const episodes = mine.episodes + 1;
                  const done = !!total && episodes >= total;
                  void save({ episodes, status: done ? 'completed' : (mine.status && mine.status !== 'plan_to_watch' ? mine.status : 'watching') });
                }}>
                {M.plusOne}
              </button>
            </div>
          </div>
          {mine.status !== 'completed' && (
            <button type="button" className={btn} disabled={busy}
              onClick={() => void save(total ? { status: 'completed', episodes: total } : { status: 'completed' })}>
              {M.markCompleted}
            </button>
          )}
        </div>
      )}
    </section>
  );
}
