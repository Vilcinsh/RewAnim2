import { auth } from '@/lib/auth';
import { NextRequest, NextResponse } from 'next/server';

type Range = { start: number; end: number; /** Length (s) of the file these times were taken from. */ len: number };
type Result = { skipType: string; interval: { startTime: number; endTime: number }; episodeLength: number };

// AniSkip: community OP/ED timestamps per MAL episode. `len` is the length of
// the stream actually playing — AniSkip then returns, per type, the submission
// whose file length is closest to it, and we pass that length back so the
// client can line the times up with a dub that adds its own studio intro.
export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const { searchParams } = req.nextUrl;
  const malId = searchParams.get('mal_id');
  const ep = searchParams.get('ep');
  const len = Math.max(0, Math.round(Number(searchParams.get('len')) || 0));

  if (!malId || !ep) return NextResponse.json({ intro: null, outro: null });

  try {
    const qs = 'types=op&types=ed&types=mixed-op&types=mixed-ed';
    // AniSkip answers with one submission per type, picked near the length we
    // send — but not reliably the closest. A dub with a studio intro is longer
    // than the clean episode, so also ask a few lengths below it and gather
    // every submission they turn up (each request cached for a day).
    const lengths = len ? [...new Set([len, len - 8, len - 16, len - 24].filter(l => l > 0))] : [0];
    const batches = await Promise.all(lengths.map(async l => {
      try {
        const res = await fetch(
          `https://api.aniskip.com/v2/skip-times/${encodeURIComponent(malId)}/${encodeURIComponent(ep)}?${qs}&episodeLength=${l}`,
          { next: { revalidate: 86400 } },
        );
        const data = await res.json() as { found?: boolean; results?: Result[] };
        return data.found ? data.results ?? [] : [];
      } catch { return []; }
    }));
    const all = batches.flat();
    if (!all.length) return NextResponse.json({ intro: null, outro: null });

    // Best match for this stream: the longest submission not longer than it
    // (the clean episode a studio intro was added to); failing that, the
    // nearest length. A clean OP/ED beats a "mixed" one.
    const pick = (clean: string, mixed: string): Range | null => {
      for (const type of [clean, mixed]) {
        const c = all.filter(r => r.skipType === type);
        if (!c.length) continue;
        const below = c.filter(r => !len || r.episodeLength <= len + 1).sort((a, b) => b.episodeLength - a.episodeLength);
        const r = below[0] ?? [...c].sort((a, b) => Math.abs(a.episodeLength - len) - Math.abs(b.episodeLength - len))[0];
        return { start: Math.floor(r.interval.startTime), end: Math.floor(r.interval.endTime), len: r.episodeLength || 0 };
      }
      return null;
    };
    return NextResponse.json({ intro: pick('op', 'mixed-op'), outro: pick('ed', 'mixed-ed') });
  } catch {
    return NextResponse.json({ intro: null, outro: null });
  }
}
