import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';

const DATA_DIR = path.join(process.cwd(), 'data');
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const DB_PATH = path.join(DATA_DIR, 'ani.db');

let db: Database.Database;

function getDb(): Database.Database {
  if (!db) {
    db = new Database(DB_PATH);
    db.pragma('journal_mode = WAL');
    initSchema(db);
  }
  return db;
}

function initSchema(db: Database.Database) {
  const hadWatchTime = !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'watch_time'`).get();
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS user_preferences (
      user_id INTEGER PRIMARY KEY,
      language TEXT NOT NULL DEFAULT 'ru',
      auto_skip INTEGER NOT NULL DEFAULT 1,
      auto_play INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS watch_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      anime_id INTEGER NOT NULL,
      anime_title TEXT NOT NULL,
      cover_image TEXT NOT NULL DEFAULT '',
      episode INTEGER NOT NULL DEFAULT 1,
      watched_seconds INTEGER NOT NULL DEFAULT 0,
      duration_seconds INTEGER NOT NULL DEFAULT 0,
      genres_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(user_id, anime_id, episode)
    );

    CREATE TABLE IF NOT EXISTS watchlist (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      anime_id INTEGER NOT NULL,
      anime_title TEXT NOT NULL,
      cover_image TEXT NOT NULL DEFAULT '',
      added_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(user_id, anime_id)
    );

    -- Time actually spent playing, per user / day (Europe/Riga) / anime.
    -- Unlike watch_history (one row per episode holding the playhead), this
    -- only ever grows: skipping ahead adds nothing, rewatching adds again.
    CREATE TABLE IF NOT EXISTS watch_time (
      user_id INTEGER NOT NULL,
      day TEXT NOT NULL,
      anime_id INTEGER NOT NULL,
      seconds INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, day, anime_id)
    );
    CREATE INDEX IF NOT EXISTS watch_time_day ON watch_time(day);

    -- Watch parties, so a room survives a server restart / deploy. Rooms live
    -- in memory (lib/party.ts); this is their backup, removed 24 h after the
    -- room's last activity (times in ms).
    CREATE TABLE IF NOT EXISTS watch_parties (
      id TEXT PRIMARY KEY,
      host_id TEXT NOT NULL,
      anime_id INTEGER NOT NULL,
      ep INTEGER NOT NULL,
      source_json TEXT NOT NULL,
      position REAL NOT NULL DEFAULT 0,
      chat_json TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS watch_parties_updated ON watch_parties(updated_at);

    -- Source health for the admin page: one row per probe / playback result,
    -- kept 7 days (time in ms).
    CREATE TABLE IF NOT EXISTS source_checks (
      source TEXT NOT NULL,
      kind TEXT NOT NULL,
      ok INTEGER NOT NULL,
      ms INTEGER,
      at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS source_checks_at ON source_checks(at);

    -- ── Rewind (yearly recap) data ─────────────────────────────────────
    -- Seconds watched per hour of the day (Europe/Riga) — "night owl".
    CREATE TABLE IF NOT EXISTS watch_hours (
      user_id INTEGER NOT NULL,
      year INTEGER NOT NULL,
      hour INTEGER NOT NULL,
      seconds INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, year, hour)
    );
    -- One row per person per watch party: time spent in it, who else was
    -- there, which anime. Kept (unlike watch_parties) for the recap.
    CREATE TABLE IF NOT EXISTS party_log (
      party_id TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      seconds INTEGER NOT NULL DEFAULT 0,
      companions_json TEXT NOT NULL DEFAULT '[]',
      anime_json TEXT NOT NULL DEFAULT '[]',
      first_at INTEGER NOT NULL,
      last_at INTEGER NOT NULL,
      PRIMARY KEY (party_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS reaction_counts (
      user_id INTEGER NOT NULL,
      year INTEGER NOT NULL,
      emoji TEXT NOT NULL,
      n INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, year, emoji)
    );
    -- Finished the last episode of a series here.
    CREATE TABLE IF NOT EXISTS completions (
      user_id INTEGER NOT NULL,
      anime_id INTEGER NOT NULL,
      year INTEGER NOT NULL,
      completed_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, anime_id, year)
    );

    -- Linked MyAnimeList accounts. Tokens are stored encrypted (lib/mal.ts).
    CREATE TABLE IF NOT EXISTS mal_accounts (
      user_id INTEGER PRIMARY KEY,
      mal_user_id INTEGER NOT NULL,
      mal_name TEXT NOT NULL,
      access_token TEXT NOT NULL,
      refresh_token TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      auto_sync INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
  `);

  // Display name set by an admin (login stays `username`).
  const userCols = db.prepare('PRAGMA table_info(users)').all() as { name: string }[];
  if (!userCols.some(c => c.name === 'nickname')) db.exec('ALTER TABLE users ADD COLUMN nickname TEXT');

  // First run with the new table: seed it from the old per-episode history
  // (best available guess) so the leaderboard doesn't start from zero.
  if (!hadWatchTime) {
    db.exec(`
      INSERT INTO watch_time (user_id, day, anime_id, seconds)
      SELECT user_id, date(updated_at), anime_id,
        SUM(CASE WHEN duration_seconds > 0 AND watched_seconds > duration_seconds THEN duration_seconds ELSE watched_seconds END)
      FROM watch_history
      WHERE watched_seconds > 0
      GROUP BY user_id, date(updated_at), anime_id
    `);
  }
}

export default getDb;
