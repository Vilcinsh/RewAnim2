import { auth } from '@/lib/auth';
import { getAnimePageRandom } from '@/lib/anilist';
import { getWatchedAnimeIds } from '@/lib/db-progress';
import { getMalAccount, getMyList } from '@/lib/mal';
import { NextResponse } from 'next/server';

export async function GET() {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const userId = Number(session.user.id);
  const watchedIds = new Set(getWatchedAnimeIds(userId));
  // Also skip what's on the linked MAL list — except "plan to watch", which
  // is exactly what a random pick should be allowed to land on.
  const malSeen = new Set<number>();
  if (getMalAccount(userId)) {
    try {
      for (const [id, status] of await getMyList(userId)) if (status !== 'plan_to_watch') malSeen.add(id);
    } catch { /* MAL down: local history still applies */ }
  }

  for (let attempt = 0; attempt < 5; attempt++) {
    const page = Math.floor(Math.random() * 150) + 1;
    try {
      const anime = await getAnimePageRandom(page, 20);
      const unwatched = anime.filter(a => !watchedIds.has(a.id) && !(a.idMal && malSeen.has(a.idMal)));
      if (unwatched.length > 0) {
        const pick = unwatched[Math.floor(Math.random() * unwatched.length)];
        return NextResponse.json({ id: pick.id });
      }
    } catch {
      // try again
    }
  }
  return NextResponse.json({ error: 'Could not find random anime' }, { status: 500 });
}
