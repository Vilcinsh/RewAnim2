import getDb from './db';
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'crypto';

export type User = {
  id: number;
  username: string;
  /** Shown everywhere instead of `username` when set; login still uses `username`. */
  nickname: string | null;
  role: 'admin' | 'user';
  created_at: string;
};

/** What to show for a user. */
export function displayName(u: Pick<User, 'username' | 'nickname'>): string {
  return u.nickname || u.username;
}

// Passwords: scrypt with a per-user random salt, stored as
// "scrypt$N$r$p$<salt b64>$<hash b64>". Older rows hold sha256(password +
// AUTH_SECRET) — fast to brute-force if the DB ever leaked; they still log
// in, and are rehashed with scrypt on that first successful login.
const SCRYPT = { N: 16384, r: 8, p: 1 };
const KEYLEN = 32;
/** Checked against when the username doesn't exist, so timing doesn't reveal which ones do. */
const DUMMY_HASH = `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${Buffer.alloc(16).toString('base64')}$${Buffer.alloc(KEYLEN).toString('base64')}`;

function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, KEYLEN, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), hash.toString('base64')].join('$');
}

function legacyHash(password: string): string {
  return createHash('sha256').update(password + process.env.AUTH_SECRET).digest('hex');
}

/** Constant-time check; `rehash` = it matched an old-format hash. */
function verifyPassword(password: string, stored: string): { ok: boolean; rehash: boolean } {
  if (stored.startsWith('scrypt$')) {
    const [, n, r, p, saltB64, hashB64] = stored.split('$');
    const expected = Buffer.from(hashB64 ?? '', 'base64');
    if (!expected.length) return { ok: false, rehash: false };
    const got = scryptSync(password, Buffer.from(saltB64 ?? '', 'base64'), expected.length,
      { N: Number(n), r: Number(r), p: Number(p) });
    return { ok: timingSafeEqual(got, expected), rehash: false };
  }
  const a = Buffer.from(legacyHash(password));
  const b = Buffer.from(stored);
  const ok = a.length === b.length && timingSafeEqual(a, b);
  return { ok, rehash: ok };
}

export function findUserByCredentials(username: string, password: string): User | null {
  const db = getDb();
  const row = db.prepare(
    'SELECT id, username, nickname, role, created_at, password_hash FROM users WHERE username = ?'
  ).get(username) as (User & { password_hash: string }) | undefined;
  if (!row) {
    verifyPassword(password, DUMMY_HASH);
    return null;
  }
  const { ok, rehash } = verifyPassword(password, row.password_hash);
  if (!ok) return null;
  if (rehash) db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(password), row.id);
  return { id: row.id, username: row.username, nickname: row.nickname, role: row.role, created_at: row.created_at };
}

export function getAllUsers(): User[] {
  const db = getDb();
  return db.prepare('SELECT id, username, nickname, role, created_at FROM users ORDER BY created_at DESC').all() as User[];
}

export function createUser(username: string, password: string, role: 'admin' | 'user' = 'user'): User {
  const db = getDb();
  const hash = hashPassword(password);
  const result = db.prepare(
    'INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)'
  ).run(username, hash, role);
  return db.prepare('SELECT id, username, nickname, role, created_at FROM users WHERE id = ?').get(result.lastInsertRowid) as User;
}

export function deleteUser(id: number): void {
  const db = getDb();
  db.prepare('DELETE FROM users WHERE id = ?').run(id);
}

export function updateUserPassword(id: number, newPassword: string): void {
  const db = getDb();
  const hash = hashPassword(newPassword);
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, id);
}

export function userCount(): number {
  const db = getDb();
  const row = db.prepare('SELECT COUNT(*) as count FROM users').get() as { count: number };
  return row.count;
}

/** Current display name (nickname or username) — read fresh for every session. */
export function getDisplayName(id: number): string | null {
  const row = getDb().prepare('SELECT username, nickname FROM users WHERE id = ?').get(id) as Pick<User, 'username' | 'nickname'> | undefined;
  return row ? displayName(row) : null;
}

export const NICKNAME_MAX = 24;

/**
 * Admin: set or clear (null / "") a user's display name. Returns an error
 * message, or null on success. Names must be unique (ignoring case) against
 * everyone's nickname and username, so two people never look the same.
 */
export function setNickname(id: number, nickname: string | null): string | null {
  const db = getDb();
  const clean = (nickname ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
  if (clean && (clean.length > NICKNAME_MAX || /[\u0000-\u001f\u007f]/.test(clean))) return `Vārds: 1–${NICKNAME_MAX} rakstzīmes`;
  if (clean) {
    const taken = db.prepare(`
      SELECT 1 FROM users WHERE id != ? AND (lower(username) = lower(?) OR lower(COALESCE(nickname, '')) = lower(?))
    `).get(id, clean, clean);
    if (taken) return 'Šis vārds jau ir aizņemts';
  }
  const res = db.prepare('UPDATE users SET nickname = ? WHERE id = ?').run(clean || null, id);
  return res.changes ? null : 'Lietotājs nav atrasts';
}
