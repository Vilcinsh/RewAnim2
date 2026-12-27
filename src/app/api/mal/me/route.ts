import { auth } from '@/lib/auth';
import { disconnectMal, getMalAccount, malConfigured, setMalAutoSync } from '@/lib/mal';
import { NextResponse } from 'next/server';

async function userId() {
  const session = await auth();
  return session?.user?.id ? Number(session.user.id) : null;
}

// Linked MAL account: who, and whether watching here updates MAL.
export async function GET() {
  const id = await userId();
  if (!id) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const acc = getMalAccount(id);
  return NextResponse.json({ configured: malConfigured(), connected: !!acc, name: acc?.malName ?? null, autoSync: acc?.autoSync ?? false });
}

export async function POST(req: Request) {
  const id = await userId();
  if (!id) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const body = await req.json().catch(() => null) as { autoSync?: unknown } | null;
  if (typeof body?.autoSync !== 'boolean') return NextResponse.json({ error: 'Bad request' }, { status: 400 });
  if (!getMalAccount(id)) return NextResponse.json({ error: 'Not linked' }, { status: 409 });
  setMalAutoSync(id, body.autoSync);
  return NextResponse.json({ ok: true });
}

export async function DELETE() {
  const id = await userId();
  if (!id) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  disconnectMal(id);
  return NextResponse.json({ ok: true });
}
