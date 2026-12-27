import { redirect } from 'next/navigation';
import { auth } from '@/lib/auth';
import { getRewind, rewindYear, REWIND_PUBLIC } from '@/lib/rewind';
import { strings } from '@/lib/strings';
import RewindStory from '@/components/rewind/RewindStory';

type Props = { searchParams: Promise<{ year?: string }> };

export async function generateMetadata({ searchParams }: Props) {
  const { year } = await searchParams;
  const y = Number(year) || rewindYear();
  return { title: strings.rewind.title(y) };
}

// /rewind — this year's recap (from mid-December; last year's in January).
// ?year=2026 for a specific year.
export default async function RewindPage({ searchParams }: Props) {
  const session = await auth();
  if (!session?.user?.id) redirect('/login');
  if (!REWIND_PUBLIC && session.user.role !== 'admin') redirect('/dashboard');
  const { year } = await searchParams;
  const now = rewindYear();
  const y = Number.isInteger(Number(year)) && Number(year) >= 2024 && Number(year) <= now + 1 ? Number(year) : now;
  const data = getRewind(Number(session.user.id), y);
  if (!data) redirect('/dashboard');
  return <RewindStory data={data} />;
}
