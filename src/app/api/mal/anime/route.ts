import { auth } from '@/lib/auth';
import { getMalAccount, getMyAnimeStatus, MAL_STATUSES, updateMyAnimeStatus, type MalStatus } from '@/lib/mal';
import { NextRequest, NextResponse } from 'next/server';

async function userId() {
  const session = await auth();
  return session?.user?.id ? Number(session.user.id) : null;
}

// One anime on the user's MAL list: GET ?mal_id=… → status / score / episodes.
export async function GET(req: NextRequest) {
  const id = await userId();
  if (!id) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const malId = Number(req.nextUrl.searchParams.get('mal_id'));
  if (!Number.isInteger(malId) || malId <= 0) return NextResponse.json({ error: 'Bad request' }, { status: 400 });
  if (!getMalAccount(id)) return NextResponse.json({ connected: false });
  const status = await getMyAnimeStatus(id, malId);
  if (!status) return NextResponse.json({ connected: true, error: 'MAL unavailable' }, { status: 502 });
  return NextResponse.json({ connected: true, ...status }, { headers: { 'Cache-Control': 'no-store' } });
}

// POST { mal_id, status?, score?, episodes? } — status null removes it from the list.
export async function POST(req: Request) {
  const id = await userId();
  if (!id) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const b = await req.json().catch(() => null) as { mal_id?: unknown; status?: unknown; score?: unknown; episodes?: unknown } | null;
  const malId = Number(b?.mal_id);
  if (!Number.isInteger(malId) || malId <= 0) return NextResponse.json({ error: 'Bad request' }, { status: 400 });
  const change: { status?: MalStatus | null; score?: number; episodes?: number } = {};
  if (b?.status === null) change.status = null;
  else if (b?.status !== undefined) {
    if (!MAL_STATUSES.includes(b.status as MalStatus)) return NextResponse.json({ error: 'Bad status' }, { status: 400 });
    change.status = b.status as MalStatus;
  }
  if (b?.score !== undefined) {
    const s = Number(b.score);
    if (!Number.isInteger(s) || s < 0 || s > 10) return NextResponse.json({ error: 'Bad score' }, { status: 400 });
    change.score = s;
  }
  if (b?.episodes !== undefined) {
    const e = Number(b.episodes);
    if (!Number.isInteger(e) || e < 0 || e > 5000) return NextResponse.json({ error: 'Bad episodes' }, { status: 400 });
    change.episodes = e;
  }
  if (!getMalAccount(id)) return NextResponse.json({ error: 'Not linked' }, { status: 409 });
  const ok = await updateMyAnimeStatus(id, malId, change);
  return ok ? NextResponse.json({ ok: true }) : NextResponse.json({ error: 'MAL refused' }, { status: 502 });
}
