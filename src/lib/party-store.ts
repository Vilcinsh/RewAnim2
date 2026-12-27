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

// ── Rewind data ───────────────────────────────────────────────────────────

/** Someone's stretch in a party: added to their row (time, companions, anime seen). */
export function logPartyPresence(partyId: string, userId: number, seconds: number, companions: number[], animeIds: number[]): void {
  if (!Number.isInteger(userId) || seconds < 1) return;
  const db = getDb();
  const now = Date.now();
  const row = db.prepare('SELECT companions_json, anime_json FROM party_log WHERE party_id = ? AND user_id = ?')
    .get(partyId, userId) as { companions_json: string; anime_json: string } | undefined;
  const merge = (json: string | undefined, more: number[]) => {
    let prev: number[] = [];
    try { prev = JSON.parse(json ?? '[]'); } catch { /* start over */ }
    return JSON.stringify([...new Set([...prev, ...more])].filter(n => Number.isInteger(n) && n !== userId));
  };
  db.prepare(`
    INSERT INTO party_log (party_id, user_id, seconds, companions_json, anime_json, first_at, last_at)
    VALUES (@party, @user, @s, @c, @a, @now, @now)
    ON CONFLICT(party_id, user_id) DO UPDATE SET seconds = seconds + @s, companions_json = @c, anime_json = @a, last_at = @now
  `).run({
    party: partyId, user: userId, s: Math.round(seconds), now,
    c: merge(row?.companions_json, companions),
    a: JSON.stringify([...new Set([...(JSON.parse(row?.anime_json ?? '[]') as number[]), ...animeIds])]),
  });
}

const reactionBuffer = new Map<string, number>();

/** Counted in memory (reactions come in bursts), written by flushReactions(). */
export function countReaction(userId: number, emoji: string): void {
  if (!Number.isInteger(userId)) return;
  const key = `${userId}\u0000${emoji}`;
  reactionBuffer.set(key, (reactionBuffer.get(key) ?? 0) + 1);
}

export function flushReactions(year: number): void {
  if (!reactionBuffer.size) return;
  const db = getDb();
  const upsert = db.prepare(`
    INSERT INTO reaction_counts (user_id, year, emoji, n) VALUES (?, ?, ?, ?)
    ON CONFLICT(user_id, year, emoji) DO UPDATE SET n = n + excluded.n
  `);
  const entries = [...reactionBuffer];
  reactionBuffer.clear();
  db.transaction(() => {
    for (const [key, n] of entries) {
      const [user, emoji] = key.split('\u0000');
      upsert.run(Number(user), year, emoji, n);
    }
  })();
}
