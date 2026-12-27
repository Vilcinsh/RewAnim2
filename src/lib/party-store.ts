// SQLite backup of watch-party rooms (lib/party.ts keeps the live ones in
// memory). Lets a room — its episode, source, position and chat — survive a
// server restart or deploy, and keeps an invite link working for a day.
// Rows go 24 h after the room's last activity.

import getDb from './db';

export const PARTY_TTL_MS = 24 * 60 * 60 * 1000;

export type StoredParty = {
  id: string;
  hostId: string;
  animeId: number;
  ep: number;
  sourceJson: string;
  position: number;
  chatJson: string;
};

type Row = {
  id: string; host_id: string; anime_id: number; ep: number; source_json: string;
  position: number; chat_json: string; updated_at: number;
};

export function saveParty(p: StoredParty): void {
  const now = Date.now();
  getDb().prepare(`
    INSERT INTO watch_parties (id, host_id, anime_id, ep, source_json, position, chat_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      host_id = excluded.host_id, anime_id = excluded.anime_id, ep = excluded.ep,
      source_json = excluded.source_json, position = excluded.position,
      chat_json = excluded.chat_json, updated_at = excluded.updated_at
  `).run(p.id, p.hostId, p.animeId, p.ep, p.sourceJson, p.position, p.chatJson, now, now);
}

/** A stored room still within its 24 h, or null. */
export function loadParty(id: string): StoredParty | null {
  const row = getDb().prepare('SELECT * FROM watch_parties WHERE id = ? AND updated_at > ?')
    .get(id, Date.now() - PARTY_TTL_MS) as Row | undefined;
  if (!row) return null;
  return {
    id: row.id, hostId: row.host_id, animeId: row.anime_id, ep: row.ep,
    sourceJson: row.source_json, position: row.position, chatJson: row.chat_json,
  };
}

export function deleteParty(id: string): void {
  getDb().prepare('DELETE FROM watch_parties WHERE id = ?').run(id);
}

/** Drops rooms idle for over 24 h. Returns how many went. */
export function purgeParties(): number {
  return getDb().prepare('DELETE FROM watch_parties WHERE updated_at <= ?').run(Date.now() - PARTY_TTL_MS).changes;
}
