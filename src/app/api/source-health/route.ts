import { auth } from '@/lib/auth';
import { getSourceHealth, isValidCheck, recordChecks } from '@/lib/source-health';
import { NextResponse } from 'next/server';

/** Per user per minute — a page probes ~20 sources; this is far above normal use. */
const LIMIT_PER_MIN = 300;
const counts = new Map<string, { n: number; since: number }>();

// Browsers report probe / playback results here (lib/source-report.ts).
export async function POST(req: Request) {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const body = await req.json().catch(() => null) as { checks?: unknown[] } | null;
  const checks = Array.isArray(body?.checks) ? body.checks.slice(0, 60).filter(isValidCheck) : [];

  const now = Date.now();
  const c = counts.get(session.user.id);
  const bucket = c && now - c.since < 60_000 ? c : { n: 0, since: now };
  if (bucket.n + checks.length > LIMIT_PER_MIN) return NextResponse.json({ error: 'Slow down' }, { status: 429 });
  bucket.n += checks.length;
  counts.set(session.user.id, bucket);

  recordChecks(checks);
  return NextResponse.json({ ok: true });
}

// Admin page.
export async function GET() {
  const session = await auth();
  if (session?.user?.role !== 'admin') return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  return NextResponse.json({ sources: getSourceHealth() }, { headers: { 'Cache-Control': 'no-store' } });
}
