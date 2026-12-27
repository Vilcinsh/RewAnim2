// Source health for the admin page. Browsers report what actually happened —
// a source answered a probe or not ("probe"), a stream really started or
// died ("play") — and this keeps 7 days of it.

import getDb from './db';

export type SourceCheck = { source: string; kind: 'probe' | 'play'; ok: boolean; ms?: number | null };

const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const SOURCE_RE = /^[a-z0-9:_-]{1,48}$/;
let lastPrune = 0;

export function isValidCheck(c: unknown): c is SourceCheck {
  if (!c || typeof c !== 'object') return false;
  const o = c as Record<string, unknown>;
  return typeof o.source === 'string' && SOURCE_RE.test(o.source)
    && (o.kind === 'probe' || o.kind === 'play')
    && typeof o.ok === 'boolean'
    && (o.ms == null || (typeof o.ms === 'number' && o.ms >= 0 && o.ms < 120_000));
}

export function recordChecks(checks: SourceCheck[]): void {
  if (!checks.length) return;
  const db = getDb();
  const now = Date.now();
  const insert = db.prepare('INSERT INTO source_checks (source, kind, ok, ms, at) VALUES (?, ?, ?, ?, ?)');
  db.transaction(() => {
    for (const c of checks) insert.run(c.source, c.kind, c.ok ? 1 : 0, c.ms == null ? null : Math.round(c.ms), now);
  })();
  if (now - lastPrune > 60 * 60 * 1000) {
    lastPrune = now;
    db.prepare('DELETE FROM source_checks WHERE at < ?').run(now - KEEP_MS);
  }
}

export type SourceHealth = {
  source: string;
  /** Last 24 h. */
  probes24: number; probeOk24: number;
  plays24: number; playOk24: number;
  avgMs24: number | null;
  /** Last 7 days. */
  checks7d: number; ok7d: number;
  lastOkAt: number | null;
  lastFailAt: number | null;
};

export function getSourceHealth(): SourceHealth[] {
  const now = Date.now();
  const day = now - 24 * 60 * 60 * 1000;
  const rows = getDb().prepare(`
    SELECT source,
      SUM(CASE WHEN kind = 'probe' AND at >= @day THEN 1 ELSE 0 END) AS probes24,
      SUM(CASE WHEN kind = 'probe' AND at >= @day AND ok = 1 THEN 1 ELSE 0 END) AS probeOk24,
      SUM(CASE WHEN kind = 'play' AND at >= @day THEN 1 ELSE 0 END) AS plays24,
      SUM(CASE WHEN kind = 'play' AND at >= @day AND ok = 1 THEN 1 ELSE 0 END) AS playOk24,
      AVG(CASE WHEN at >= @day AND ok = 1 AND kind = 'probe' THEN ms END) AS avgMs24,
      COUNT(*) AS checks7d,
      SUM(ok) AS ok7d,
      MAX(CASE WHEN ok = 1 THEN at END) AS lastOkAt,
      MAX(CASE WHEN ok = 0 THEN at END) AS lastFailAt
    FROM source_checks
    WHERE at >= @week
    GROUP BY source
  `).all({ day, week: now - KEEP_MS }) as SourceHealth[];
  return rows.map(r => ({ ...r, avgMs24: r.avgMs24 == null ? null : Math.round(r.avgMs24) }));
}
