'use client';

import { useEffect, useState } from 'react';
import { strings } from '@/lib/strings';

const M = strings.mal;

// Profile: link / unlink MyAnimeList and switch "update MAL as I watch".
// Also shows the result of a connect attempt (?mal=connected|failed|…).
export default function MalAccountCard({ flash, className = '' }: { flash: string | null; className?: string }) {
  const [me, setMe] = useState<{ configured: boolean; connected: boolean; name: string | null; autoSync: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  async function load() {
    try { setMe(await (await fetch('/api/mal/me', { cache: 'no-store' })).json()); } catch { /* card stays empty */ }
  }
  useEffect(() => {
    const id = setTimeout(load, 0);
    return () => clearTimeout(id);
  }, []);

  async function setAutoSync(on: boolean) {
    setBusy(true);
    setMe(m => (m ? { ...m, autoSync: on } : m));
    await fetch('/api/mal/me', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ autoSync: on }) }).catch(() => {});
    setBusy(false);
  }

  async function disconnect() {
    setBusy(true);
    await fetch('/api/mal/me', { method: 'DELETE' }).catch(() => {});
    await load();
    setBusy(false);
  }

  const flashText = flash ? M.flash[flash] : null;

  return (
    <section aria-label={M.title} className={`flex flex-col gap-3 rounded-panel border border-line bg-surface p-6 ${className}`}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-col gap-0.5">
          <h2 className="m-0 text-[15px] font-bold">{M.title}</h2>
          <p className="m-0 text-sm text-muted">
            {!me ? '…' : !me.configured ? M.notConfigured : me.connected ? M.connectedAs(me.name ?? '?') : M.connectHint}
          </p>
        </div>
        {me?.configured && (me.connected ? (
          <button type="button" onClick={disconnect} disabled={busy}
            className="h-9 rounded-btn border border-line-hover bg-surface-2 px-3.5 text-[13px] font-semibold text-accent-fg transition-colors hover:border-accent disabled:opacity-50 pointer-coarse:h-11">
            {M.disconnect}
          </button>
        ) : (
          <a href={`/api/mal/connect?return=${encodeURIComponent('/profile?tab=settings')}`}
            className="flex h-9 items-center rounded-btn bg-[#2e51a2] px-3.5 text-[13px] font-semibold text-white transition-colors hover:brightness-110 pointer-coarse:h-11">
            {M.connect}
          </a>
        ))}
      </div>
      {me?.connected && (
        <label className="flex items-start gap-3 border-t border-line pt-3">
          <input type="checkbox" checked={me.autoSync} disabled={busy} onChange={e => setAutoSync(e.target.checked)}
            className="mt-0.5 h-4 w-4 accent-[var(--accent)]" />
          <span className="flex flex-col gap-0.5">
            <span className="text-sm">{M.autoSync}</span>
            <span className="text-xs text-muted">{M.autoSyncHint}</span>
          </span>
        </label>
      )}
      {flashText && (
        <p role="status" className={`m-0 text-sm ${flash === 'connected' ? 'text-success' : 'text-accent-fg'}`}>{flashText}</p>
      )}
    </section>
  );
}
