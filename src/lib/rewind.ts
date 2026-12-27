// Rewind — a viewer's year on the site, Spotify-Wrapped style.
//
// Hours come from watch_time (exact since late Nov 2026; earlier days were
// seeded from the old per-episode history, so they're estimates dated by
// when each episode was last watched). Night-owl, party and reaction stats
// only exist from when they started being collected, so each is left out
// when there's too little of it to say anything.

import getDb from './db';
import { siteDay } from './time';

export type RewindAnime = { animeId: number; title: string; cover: string; seconds: number };
export type Rewind = {
  year: number;
  username: string;
  totalSeconds: number;
  activeDays: number;
  animeCount: number;
  episodesFinished: number;
  seriesCompleted: number;
  topAnime: RewindAnime[];
  topGenres: { genre: string; share: number }[];
  bestDay: { day: string; seconds: number; episodes: number } | null;
  longestStreak: number;
  months: number[];
  /** Index 0 = Monday. */
  weekdays: number[];
  /** 24 values, or null when too little was recorded to tell. */
  hours: number[] | null;
  friends: { name: string; seconds: number; you: boolean }[];
  party: { count: number; seconds: number; buddy: { name: string; times: number } | null } | null;
  reactions: { total: number; top: { emoji: string; n: number }[] } | null;
  watchlist: { added: number; started: number };
};

/** Rewind is still being designed: no banner, and /rewind is admin-only until this is true. */
export const REWIND_PUBLIC = false;

/** The year a recap is shown for: this year from mid-December, last year in January. */
export function rewindYear(): number {
  const [y, m, d] = siteDay().split('-').map(Number);
  return m === 12 && d >= 15 ? y : y - 1;
}

/** Show the "your Rewind is ready" banner? (Dec 15 – Jan 31) */
export function rewindSeason(): boolean {
  if (!REWIND_PUBLIC) return false;
  const [, m, d] = siteDay().split('-').map(Number);
  return (m === 12 && d >= 15) || m === 1;
}

function streak(days: string[]): number {
  let best = 0, run = 0, prev = 0;
  for (const day of days) {
    const t = Date.parse(`${day}T12:00:00Z`);
    run = prev && t - prev <= 86_400_000 * 1.5 ? run + 1 : 1;
    best = Math.max(best, run);
    prev = t;
  }
  return best;
}

export function getRewind(userId: number, year: number): Rewind | null {
  const db = getDb();
  const user = db.prepare('SELECT COALESCE(nickname, username) AS username FROM users WHERE id = ?').get(userId) as { username: string } | undefined;
  if (!user) return null;
  const from = `${year}-01-01`, to = `${year}-12-31`;
  const fromTs = `${year}-01-01 00:00:00`, toTs = `${year + 1}-01-01 00:00:00`;
  const fromMs = Date.parse(`${year}-01-01T00:00:00Z`), toMs = Date.parse(`${year + 1}-01-01T00:00:00Z`);

  const byAnime = db.prepare(`
    SELECT anime_id, SUM(seconds) s FROM watch_time
    WHERE user_id = ? AND day BETWEEN ? AND ? GROUP BY anime_id ORDER BY s DESC
  `).all(userId, from, to) as { anime_id: number; s: number }[];
  const totalSeconds = byAnime.reduce((a, r) => a + r.s, 0);

  const byDay = db.prepare(`
    SELECT day, SUM(seconds) s FROM watch_time
    WHERE user_id = ? AND day BETWEEN ? AND ? GROUP BY day ORDER BY day
  `).all(userId, from, to) as { day: string; s: number }[];
  const activeDays = byDay.filter(d => d.s >= 60);

  // Titles, covers and genres from each anime's newest history row.
  const meta = new Map<number, { title: string; cover: string; genres: string[] }>();
  for (const r of db.prepare(`
    SELECT anime_id, anime_title, cover_image, genres_json FROM watch_history
    WHERE user_id = ? ORDER BY updated_at DESC
  `).all(userId) as { anime_id: number; anime_title: string; cover_image: string; genres_json: string }[]) {
    if (meta.has(r.anime_id)) continue;
    let genres: string[] = [];
    try { genres = JSON.parse(r.genres_json); } catch { /* none */ }
    meta.set(r.anime_id, { title: r.anime_title, cover: r.cover_image, genres });
  }

  const topAnime = byAnime.filter(a => meta.has(a.anime_id)).slice(0, 5).map(a => ({
    animeId: a.anime_id, title: meta.get(a.anime_id)!.title, cover: meta.get(a.anime_id)!.cover, seconds: a.s,
  }));

  // Genres weighted by time spent on each anime.
  const genreTime = new Map<string, number>();
  for (const a of byAnime) for (const g of meta.get(a.anime_id)?.genres ?? []) genreTime.set(g, (genreTime.get(g) ?? 0) + a.s);
  const genreTotal = [...genreTime.values()].reduce((a, b) => a + b, 0) || 1;
  const topGenres = [...genreTime].sort((a, b) => b[1] - a[1]).slice(0, 5)
    .map(([genre, s]) => ({ genre, share: s / genreTotal }));

  const finished = db.prepare(`
    SELECT date(updated_at) d, COUNT(*) n FROM watch_history
    WHERE user_id = ? AND updated_at >= ? AND updated_at < ?
      AND duration_seconds > 0 AND CAST(watched_seconds AS FLOAT) / duration_seconds >= 0.85
    GROUP BY d
  `).all(userId, fromTs, toTs) as { d: string; n: number }[];
  const episodesFinished = finished.reduce((a, r) => a + r.n, 0);

  const best = [...byDay].sort((a, b) => b.s - a.s)[0];
  const bestDay = best ? { day: best.day, seconds: best.s, episodes: finished.find(f => f.d === best.day)?.n ?? 0 } : null;

  const months = Array(12).fill(0) as number[];
  const weekdays = Array(7).fill(0) as number[];
  for (const d of byDay) {
    months[Number(d.day.slice(5, 7)) - 1] += d.s;
    weekdays[(new Date(`${d.day}T12:00:00Z`).getUTCDay() + 6) % 7] += d.s;
  }

  const hourRows = db.prepare('SELECT hour, seconds FROM watch_hours WHERE user_id = ? AND year = ?')
    .all(userId, year) as { hour: number; seconds: number }[];
  const hoursArr = Array(24).fill(0) as number[];
  for (const h of hourRows) hoursArr[h.hour] = h.seconds;
  const hours = hoursArr.reduce((a, b) => a + b, 0) >= 2 * 3600 ? hoursArr : null;

  const friends = (db.prepare(`
    SELECT u.id, COALESCE(u.nickname, u.username) AS username, COALESCE(SUM(wt.seconds), 0) s FROM users u
    LEFT JOIN watch_time wt ON wt.user_id = u.id AND wt.day BETWEEN ? AND ?
    GROUP BY u.id ORDER BY s DESC
  `).all(from, to) as { id: number; username: string; s: number }[])
    .filter(f => f.s > 0 || f.id === userId)
    .map(f => ({ name: f.username, seconds: f.s, you: f.id === userId }));

  const partyRows = db.prepare('SELECT seconds, companions_json FROM party_log WHERE user_id = ? AND first_at >= ? AND first_at < ?')
    .all(userId, fromMs, toMs) as { seconds: number; companions_json: string }[];
  let party: Rewind['party'] = null;
  if (partyRows.length) {
    const together = new Map<number, number>();
    for (const p of partyRows) {
      let ids: number[] = [];
      try { ids = JSON.parse(p.companions_json); } catch { /* none */ }
      for (const id of ids) together.set(id, (together.get(id) ?? 0) + 1);
    }
    const [buddyId, times] = [...together].sort((a, b) => b[1] - a[1])[0] ?? [];
    const buddyName = buddyId != null
      ? (db.prepare('SELECT COALESCE(nickname, username) AS username FROM users WHERE id = ?').get(buddyId) as { username: string } | undefined)?.username
      : undefined;
    party = {
      count: partyRows.length,
      seconds: partyRows.reduce((a, p) => a + p.seconds, 0),
      buddy: buddyName && times ? { name: buddyName, times } : null,
    };
  }

  const reactRows = db.prepare('SELECT emoji, n FROM reaction_counts WHERE user_id = ? AND year = ? ORDER BY n DESC')
    .all(userId, year) as { emoji: string; n: number }[];
  const reactTotal = reactRows.reduce((a, r) => a + r.n, 0);

  const completions = (db.prepare('SELECT COUNT(*) n FROM completions WHERE user_id = ? AND year = ?').get(userId, year) as { n: number }).n;
  const watchlist = db.prepare(`
    SELECT COUNT(*) added,
      SUM(CASE WHEN EXISTS (SELECT 1 FROM watch_history h WHERE h.user_id = w.user_id AND h.anime_id = w.anime_id) THEN 1 ELSE 0 END) started
    FROM watchlist w WHERE w.user_id = ? AND w.added_at >= ? AND w.added_at < ?
  `).get(userId, fromTs, toTs) as { added: number; started: number | null };

  return {
    year,
    username: user.username,
    totalSeconds,
    activeDays: activeDays.length,
    animeCount: byAnime.length,
    episodesFinished,
    seriesCompleted: completions,
    topAnime,
    topGenres,
    bestDay,
    longestStreak: streak(activeDays.map(d => d.day)),
    months,
    weekdays,
    hours,
    friends,
    party,
    reactions: reactTotal >= 10 ? { total: reactTotal, top: reactRows.slice(0, 3) } : null,
    watchlist: { added: watchlist.added, started: watchlist.started ?? 0 },
  };
}
