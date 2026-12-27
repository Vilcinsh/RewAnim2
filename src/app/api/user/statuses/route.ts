import { auth } from '@/lib/auth';
import { getEpisodeHighWater } from '@/lib/db-progress';
import { getMalAccount, getMyList } from '@/lib/mal';
import { NextResponse } from 'next/server';

// Everything the status badges on anime cards need, in one small payload:
// the furthest episode finished here per AniList id, and the MAL list status
// per MAL id (when an account is linked).
export async function GET() {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const userId = Number(session.user.id);

  const local: Record<number, number> = {};
  for (const [animeId, { finished, started }] of getEpisodeHighWater(userId)) {
    // 0 = started but nothing finished yet — still worth a "watching" badge.
    if (finished > 0 || started > 0) local[animeId] = finished;
  }

  const mal: Record<number, string> = {};
  if (getMalAccount(userId)) {
    try { for (const [id, status] of await getMyList(userId)) mal[id] = status; } catch { /* MAL down: local only */ }
  }

  return NextResponse.json({ local, mal }, { headers: { 'Cache-Control': 'private, no-store' } });
}
