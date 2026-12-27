'use client';

import { useEffect, useState } from 'react';
import type { SourceHealth } from '@/lib/source-health';

// Admin: how each video source has been doing, from real viewers' browsers.
// "Atbild" = the source answered a probe with a stream; "Spēlē" = that stream
// actually started (or died while playing).

function pct(ok: number, n: number) {
  return n ? Math.round((ok / n) * 100) : null;
}

function ago(ms: number | null) {
  if (!ms) return '—';
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 90) return 'tikko';
  if (s < 3600) return `pirms ${Math.round(s / 60)} min`;
  if (s < 86400) return `pirms ${Math.round(s / 3600)} h`;
  return `pirms ${Math.round(s / 86400)} d`;
}

function Rate({ ok, n }: { ok: number; n: number }) {
  const p = pct(ok, n);
  if (p === null) return <span className="text-muted">—</span>;
  const tone = p >= 80 ? 'text-success' : p >= 40 ? 'text-star' : 'text-accent-fg';
  return <span className={`font-semibold tabular-nums ${tone}`}>{p}% <span className="font-normal text-muted">({n})</span></span>;
}

export default function SourceHealthPanel() {
  const [rows, setRows] = useState<SourceHealth[] | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    let stop = false;
    async function load() {
      try {
        const res = await fetch('/api/source-health', { cache: 'no-store' });
        if (!res.ok) throw new Error();
        const data = await res.json() as { sources: SourceHealth[] };
        if (!stop) { setRows(data.sources); setError(false); }
      } catch { if (!stop) setError(true); }
    }
    void load();
    const iv = setInterval(load, 60_000);
    return () => { stop = true; clearInterval(iv); };
  }, []);

  // Worst first: sources failing right now matter most.
  const sorted = [...(rows ?? [])].sort((a, b) => {
    const score = (r: SourceHealth) => {
      const n = r.probes24 + r.plays24;
      return n ? (r.probeOk24 + r.playOk24) / n : 2;
    };
    return score(a) - score(b) || a.source.localeCompare(b.source);
  });

  return (
    <div className="bg-[var(--surface)] border border-[var(--border)] rounded-2xl p-5">
      <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="m-0 text-base font-semibold text-[var(--foreground)]">Avotu veselība</h2>
        <span className="text-xs text-muted">Pēdējās 24 h · no lietotāju pārlūkiem · atjaunojas ik minūti</span>
      </div>
      {error && <p className="text-sm text-accent-fg">Neizdevās ielādēt.</p>}
      {rows && !rows.length && <p className="text-sm text-muted">Vēl nav datu — tie parādās, kad kāds atver sērijas.</p>}
      {sorted.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] border-collapse text-sm">
            <thead>
              <tr className="text-left text-xs text-muted">
                <th className="py-2 pr-3 font-medium">Avots</th>
                <th className="py-2 pr-3 font-medium" title="Avots atdeva straumi">Atbild</th>
                <th className="py-2 pr-3 font-medium" title="Straume tiešām sāka spēlēt (vai nomira)">Spēlē</th>
                <th className="py-2 pr-3 font-medium">Vid. laiks</th>
                <th className="py-2 pr-3 font-medium">7 d</th>
                <th className="py-2 pr-3 font-medium">Pēdējais OK</th>
                <th className="py-2 font-medium">Pēdējā kļūda</th>
              </tr>
            </thead>
            <tbody>
              {sorted.map(r => (
                <tr key={r.source} className="border-t border-[var(--border)]">
                  <td className="py-2 pr-3 font-mono text-[13px]">{r.source}</td>
                  <td className="py-2 pr-3"><Rate ok={r.probeOk24} n={r.probes24} /></td>
                  <td className="py-2 pr-3"><Rate ok={r.playOk24} n={r.plays24} /></td>
                  <td className="py-2 pr-3 tabular-nums text-muted">{r.avgMs24 == null ? '—' : `${(r.avgMs24 / 1000).toFixed(1)} s`}</td>
                  <td className="py-2 pr-3"><Rate ok={r.ok7d} n={r.checks7d} /></td>
                  <td className="py-2 pr-3 text-muted">{ago(r.lastOkAt)}</td>
                  <td className="py-2 text-muted">{ago(r.lastFailAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
