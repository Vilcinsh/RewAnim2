import getDb from './db';
import { siteDay, siteHour } from './time';

export type UserPreferences = {
  language: 'ru' | 'en';
  autoSkip: boolean;
  autoPlay: boolean;
};

export type ContinueItem = {
  animeId: number;
  animeTitle: string;
  coverImage: string;
  episode: number;
  watchedSeconds: number;
  durationSeconds: number;
  updatedAt: string;
};

export type WatchlistItem = {
  animeId: number;
  animeTitle: string;
  coverImage: string;
  addedAt: string;
};

export type UserStats = {
  totalSeconds: number;
  animeCount: number;
  episodeCount: number;
};

export type HistoryItem = {
  animeId: number;
  animeTitle: string;
  coverImage: string;
  episodeCount: number;
  completedEpisodes: number;
  totalSeconds: number;
  lastWatched: string;
};

export type TopWatcher = {
  userId: number;
  username: string;
  totalSeconds: number;
  animeCount: number;
};

export type TopAnime = {
  animeId: number;
  animeTitle: string;
  coverImage: string;
  viewerCount: number;
};

const DEFAULT_PREFS: UserPreferences = { language: 'ru', autoSkip: true, autoPlay: true };

export function getPreferences(userId: number): UserPreferences {
  const db = getDb();
  const row = db.prepare('SELECT language, auto_skip, auto_play FROM user_preferences WHERE user_id = ?').get(userId) as
    { language: string; auto_skip: number; auto_play: number } | undefined;
  if (!row) return DEFAULT_PREFS;
  return {
    language: (row.language as 'ru' | 'en') ?? 'ru',
    autoSkip: !!row.auto_skip,
    autoPlay: !!row.auto_play,
  };
}

export function setPreferences(userId: number, prefs: Partial<UserPreferences>): void {
  const db = getDb();
  const current = getPreferences(userId);
  const clean = Object.fromEntries(Object.entries(prefs).filter(([, v]) => v !== undefined)) as Partial<UserPreferences>;
  const merged = { ...current, ...clean };
  db.prepare(`
    INSERT INTO user_preferences (user_id, language, auto_skip, auto_play, updated_at)
    VALUES (?, ?, ?, ?, datetime('now'))
    ON CONFLICT(user_id) DO UPDATE SET
      language = excluded.language,
      auto_skip = excluded.auto_skip,
      auto_play = excluded.auto_play,
      updated_at = datetime('now')
  `).run(userId, merged.language, merged.autoSkip ? 1 : 0, merged.autoPlay ? 1 : 0);
}

export function upsertProgress(
  userId: number,
  animeId: number,
  animeTitle: string,
  coverImage: string,
  episode: number,
  watchedSeconds: number,
  durationSeconds: number,
  genres: string[],
): void {
  const db = getDb();
  db.prepare(`
    INSERT INTO watch_history
      (user_id, anime_id, anime_title, cover_image, episode, watched_seconds, duration_seconds, genres_json, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(user_id, anime_id, episode) DO UPDATE SET
      watched_seconds = excluded.watched_seconds,
      duration_seconds = excluded.duration_seconds,
      anime_title = excluded.anime_title,
      cover_image = excluded.cover_image,
      genres_json = excluded.genres_json,
      updated_at = datetime('now')
  `).run(userId, animeId, animeTitle, coverImage, episode, watchedSeconds, durationSeconds, JSON.stringify(genres));
}

export function getWatchedEpisodes(userId: number, animeId: number): number[] {
  const db = getDb();
  const rows = db.prepare(`
    SELECT episode FROM watch_history
    WHERE user_id = ? AND anime_id = ?
      AND duration_seconds > 0
      AND CAST(watched_seconds AS FLOAT) / duration_seconds >= 0.85
  `).all(userId, animeId) as { episode: number }[];
  return rows.map(r => r.episode);
}

export type EpisodeProgress = {
  episode: number;
  watchedSeconds: number;
  durationSeconds: number;
  updatedAt: string;
};

/** Every saved position for one anime, for per-episode progress bars. */
export function getEpisodeProgress(userId: number, animeId: number): EpisodeProgress[] {
  const db = getDb();
  const rows = db.prepare(`
    SELECT episode, watched_seconds, duration_seconds, updated_at
    FROM watch_history
    WHERE user_id = ? AND anime_id = ?
    ORDER BY updated_at DESC
  `).all(userId, animeId) as { episode: number; watched_seconds: number; duration_seconds: number; updated_at: string }[];
  return rows.map(r => ({
    episode: r.episode,
    watchedSeconds: r.watched_seconds,
    durationSeconds: r.duration_seconds,
    updatedAt: r.updated_at,
  }));
}

/** Per anime: highest episode finished (>=85%) and highest episode started. */
export function getEpisodeHighWater(userId: number): Map<number, { finished: number; started: number }> {
  const db = getDb();
  const rows = db.prepare(`
    SELECT anime_id,
      MAX(CASE WHEN duration_seconds > 0 AND CAST(watched_seconds AS FLOAT) / duration_seconds >= 0.85 THEN episode ELSE 0 END) AS finished,
      MAX(episode) AS started
    FROM watch_history
    WHERE user_id = ?
    GROUP BY anime_id
  `).all(userId) as { anime_id: number; finished: number; started: number }[];
  return new Map(rows.map(r => [r.anime_id, { finished: r.finished, started: r.started }]));
}

export function getContinueWatching(userId: number, limit = 20): ContinueItem[] {
  const db = getDb();
  const rows = db.prepare(`
    WITH latest AS (
      SELECT anime_id, MAX(updated_at) as max_at
      FROM watch_history
      WHERE user_id = ?
        AND duration_seconds > 0
        AND CAST(watched_seconds AS FLOAT) / duration_seconds >= 0.03
      GROUP BY anime_id
    )
    SELECT w.anime_id, w.anime_title, w.cover_image, w.episode,
      w.watched_seconds, w.duration_seconds, w.updated_at
    FROM watch_history w
    JOIN latest ON w.anime_id = latest.anime_id AND w.updated_at = latest.max_at
    WHERE w.user_id = ?
    ORDER BY w.updated_at DESC
    LIMIT ?
  `).all(userId, userId, limit) as {
    anime_id: number; anime_title: string; cover_image: string;
    episode: number; watched_seconds: number; duration_seconds: number; updated_at: string;
  }[];
  return rows.map(r => {
    // The most recent watched row can be a finished episode (>=85%, the
    // same threshold that marks it "watched" elsewhere) rather than one
    // genuinely in progress — that used to just drop the whole anime from
    // this list until the next episode was started. Show it as ready to
    // continue onto the next episode instead, at 0% rather than the finished
    // episode's own progress.
    const finished = r.duration_seconds > 0 && r.watched_seconds / r.duration_seconds >= 0.85;
    return {
      animeId: r.anime_id,
      animeTitle: r.anime_title,
      coverImage: r.cover_image,
      episode: finished ? r.episode + 1 : r.episode,
      watchedSeconds: finished ? 0 : r.watched_seconds,
      durationSeconds: finished ? 0 : r.duration_seconds,
      updatedAt: r.updated_at,
    };
  });
}

export function getUserStats(userId: number): UserStats {
  const db = getDb();
  const row = db.prepare(`
    SELECT
      COALESCE(SUM(watched_seconds), 0) as total_seconds,
      COUNT(DISTINCT anime_id) as anime_count,
      SUM(CASE WHEN duration_seconds > 0 AND CAST(watched_seconds AS FLOAT) / duration_seconds >= 0.85 THEN 1 ELSE 0 END) as episode_count
    FROM watch_history
    WHERE user_id = ? AND duration_seconds > 0 AND watched_seconds > 0
  `).get(userId) as { total_seconds: number; anime_count: number; episode_count: number } | undefined;
  return {
    totalSeconds: row?.total_seconds ?? 0,
    animeCount: row?.anime_count ?? 0,
    episodeCount: row?.episode_count ?? 0,
  };
}

export function getWatchHistory(userId: number, limit = 50): HistoryItem[] {
  const db = getDb();
  const rows = db.prepare(`
    SELECT
      anime_id, anime_title, cover_image,
      COUNT(*) as episode_count,
      SUM(CASE WHEN duration_seconds > 0 AND CAST(watched_seconds AS FLOAT) / duration_seconds >= 0.85 THEN 1 ELSE 0 END) as completed_episodes,
      SUM(watched_seconds) as total_seconds,
      MAX(updated_at) as last_watched
    FROM watch_history
    WHERE user_id = ? AND watched_seconds > 0
    GROUP BY anime_id
    ORDER BY last_watched DESC
    LIMIT ?
  `).all(userId, limit) as {
    anime_id: number; anime_title: string; cover_image: string;
    episode_count: number; completed_episodes: number; total_seconds: number; last_watched: string;
  }[];
  return rows.map(r => ({
    animeId: r.anime_id,
    animeTitle: r.anime_title,
    coverImage: r.cover_image,
    episodeCount: r.episode_count,
    completedEpisodes: r.completed_episodes,
    totalSeconds: r.total_seconds,
    lastWatched: r.last_watched,
  }));
}

export function addWatchlist(userId: number, animeId: number, animeTitle: string, coverImage: string): void {
  const db = getDb();
  db.prepare(`
    INSERT OR IGNORE INTO watchlist (user_id, anime_id, anime_title, cover_image, added_at)
    VALUES (?, ?, ?, ?, datetime('now'))
  `).run(userId, animeId, animeTitle, coverImage);
}

export function removeWatchlist(userId: number, animeId: number): void {
  const db = getDb();
  db.prepare('DELETE FROM watchlist WHERE user_id = ? AND anime_id = ?').run(userId, animeId);
}

export function getWatchlist(userId: number): WatchlistItem[] {
  const db = getDb();
  const rows = db.prepare(`
    SELECT anime_id, anime_title, cover_image, added_at
    FROM watchlist WHERE user_id = ?
    ORDER BY added_at DESC
  `).all(userId) as { anime_id: number; anime_title: string; cover_image: string; added_at: string }[];
  return rows.map(r => ({
    animeId: r.anime_id,
    animeTitle: r.anime_title,
    coverImage: r.cover_image,
    addedAt: r.added_at,
  }));
}

export function isWatchlisted(userId: number, animeId: number): boolean {
  const db = getDb();
  const row = db.prepare('SELECT 1 FROM watchlist WHERE user_id = ? AND anime_id = ?').get(userId, animeId);
  return !!row;
}

export function getUserTopGenres(userId: number, limit = 5): string[] {
  const db = getDb();
  const rows = db.prepare(`
    SELECT j.value as genre, COUNT(*) as cnt
    FROM watch_history wh, json_each(wh.genres_json) j
    WHERE wh.user_id = ?
      AND wh.duration_seconds > 0
      AND CAST(wh.watched_seconds AS FLOAT) / wh.duration_seconds >= 0.5
    GROUP BY j.value
    ORDER BY cnt DESC
    LIMIT ?
  `).all(userId, limit) as { genre: string }[];
  return rows.map(r => r.genre);
}

export function getWatchedAnimeIds(userId: number): number[] {
  const db = getDb();
  const rows = db.prepare('SELECT DISTINCT anime_id FROM watch_history WHERE user_id = ?').all(userId) as { anime_id: number }[];
  return rows.map(r => r.anime_id);
}

// ── Weekly leaderboard ──────────────────────────────────────────────────
// Built from watch_time over the last 7 *complete* days (Europe/Riga), and
// worked out once per day: the first request after midnight recomputes it,
// everyone else gets the same snapshot until the next day. Today's watching
// shows up tomorrow.

const LEADERBOARD_SIZE = 100;
const MAX_REPORT_S = 300;
const statsMemo = globalThis as unknown as {
  __weeklyStats?: { day: string; watchers: TopWatcher[]; anime: TopAnime[] };
  __watchTimeLastAt?: Map<number, number>;
};

function weeklyStats() {
  const today = siteDay();
  const memo = statsMemo.__weeklyStats;
  if (memo?.day === today) return memo;

  const db = getDb();
  const from = siteDay(-7);
  const to = siteDay(-1);
  const watchers = (db.prepare(`
    SELECT wt.user_id, COALESCE(u.nickname, u.username) AS username,
      SUM(wt.seconds) AS total_seconds,
      COUNT(DISTINCT wt.anime_id) AS anime_count
    FROM watch_time wt
    JOIN users u ON u.id = wt.user_id
    WHERE wt.day BETWEEN ? AND ?
    GROUP BY wt.user_id
    HAVING total_seconds >= 60
    ORDER BY total_seconds DESC
    LIMIT ?
  `).all(from, to, LEADERBOARD_SIZE) as { user_id: number; username: string; total_seconds: number; anime_count: number }[])
    .map(r => ({ userId: r.user_id, username: r.username, totalSeconds: r.total_seconds, animeCount: r.anime_count }));

  // Title/cover come from the newest history row for that anime.
  const anime = (db.prepare(`
    SELECT wt.anime_id,
      COUNT(DISTINCT wt.user_id) AS viewer_count,
      SUM(wt.seconds) AS total_seconds,
      (SELECT h.anime_title FROM watch_history h WHERE h.anime_id = wt.anime_id ORDER BY h.updated_at DESC LIMIT 1) AS anime_title,
      (SELECT h.cover_image FROM watch_history h WHERE h.anime_id = wt.anime_id ORDER BY h.updated_at DESC LIMIT 1) AS cover_image
    FROM watch_time wt
    WHERE wt.day BETWEEN ? AND ?
    GROUP BY wt.anime_id
    HAVING total_seconds >= 60
    ORDER BY viewer_count DESC, total_seconds DESC
    LIMIT ?
  `).all(from, to, LEADERBOARD_SIZE) as { anime_id: number; viewer_count: number; anime_title: string | null; cover_image: string | null }[])
    .map(r => ({ animeId: r.anime_id, animeTitle: r.anime_title ?? `#${r.anime_id}`, coverImage: r.cover_image ?? '', viewerCount: r.viewer_count }));

  const next = { day: today, watchers, anime };
  statsMemo.__weeklyStats = next;
  return next;
}

export function getWeeklyTopWatchers(limit = 10): TopWatcher[] {
  return weeklyStats().watchers.slice(0, limit);
}

export function getWeeklyTopAnime(limit = 20): TopAnime[] {
  return weeklyStats().anime.slice(0, limit);
}

/** The window the leaderboard covers, e.g. ["2026-11-07", "2026-11-13"]. */
export function weeklyStatsRange(): [string, string] {
  return [siteDay(-7), siteDay(-1)];
}

/**
 * Add seconds actually played. Capped by wall-clock time since this user's
 * last report (2× for sped-up playback), so two tabs playing at once — or a
 * forged request — can't count more time than has really passed.
 */
export function addWatchTime(userId: number, animeId: number, seconds: number): void {
  if (!Number.isFinite(seconds) || seconds <= 0) return;
  const now = Date.now();
  const lastAt = (statsMemo.__watchTimeLastAt ??= new Map());
  const prev = lastAt.get(userId);
  const allowance = prev === undefined ? MAX_REPORT_S : ((now - prev) / 1000) * 2 + 5;
  const add = Math.floor(Math.min(seconds, allowance, MAX_REPORT_S));
  lastAt.set(userId, now);
  if (add <= 0) return;
  const day = siteDay();
  const db = getDb();
  db.prepare(`
    INSERT INTO watch_time (user_id, day, anime_id, seconds) VALUES (?, ?, ?, ?)
    ON CONFLICT(user_id, day, anime_id) DO UPDATE SET seconds = seconds + excluded.seconds
  `).run(userId, day, animeId, add);
  // Rewind: when in the day people watch.
  db.prepare(`
    INSERT INTO watch_hours (user_id, year, hour, seconds) VALUES (?, ?, ?, ?)
    ON CONFLICT(user_id, year, hour) DO UPDATE SET seconds = seconds + excluded.seconds
  `).run(userId, Number(day.slice(0, 4)), siteHour(), add);
}

/** Rewind: the last episode of a series was finished here. Once per anime per year. */
export function recordCompletion(userId: number, animeId: number): void {
  getDb().prepare('INSERT OR IGNORE INTO completions (user_id, anime_id, year, completed_at) VALUES (?, ?, ?, ?)')
    .run(userId, animeId, Number(siteDay().slice(0, 4)), Date.now());
}

/** Forget the cached weekly leaderboard (e.g. after a rename), so names update now. */
export function resetWeeklyStatsCache(): void {
  statsMemo.__weeklyStats = undefined;
}
