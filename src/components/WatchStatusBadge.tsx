'use client';

import { useWatchStatuses } from '@/lib/watch-status';
import { strings } from '@/lib/strings';

const S = strings.watchStatus;

type Props = {
  animeId: number;
  malId: number | null;
  /** Episodes in the series (or aired so far); null if unknown. */
  total: number | null;
  className?: string;
};

// Your status on an anime card: ✓ watched, ▶ 3/12, plan / on hold / dropped.
// A linked MAL list wins; otherwise what you've watched here.
export default function WatchStatusBadge({ animeId, malId, total, className = '' }: Props) {
  const s = useWatchStatuses();
  if (!s) return null;
  const mal = malId ? s.mal[malId] : undefined;
  const here = s.local[animeId];

  let label: string | null = null;
  let tone = 'bg-scrim text-fg';
  if (mal === 'completed' || (here !== undefined && total && here >= total)) {
    label = `✓ ${S.watched}`;
    tone = 'bg-success text-[#08130c]';
  } else if (mal === 'watching' || here !== undefined) {
    label = here ? `▶ ${here}${total ? `/${total}` : ''}` : `▶ ${S.watching}`;
  } else if (mal === 'plan_to_watch') {
    label = S.plan;
  } else if (mal === 'on_hold') {
    label = `⏸ ${S.onHold}`;
  } else if (mal === 'dropped') {
    label = S.dropped;
    tone = 'bg-scrim text-muted';
  }
  if (!label) return null;

  return (
    <span className={`absolute bottom-2 left-2 rounded-chip px-1.5 py-0.5 text-[11px] font-bold leading-[1.4] backdrop-blur-sm ${tone} ${className}`}>
      {label}
    </span>
  );
}
