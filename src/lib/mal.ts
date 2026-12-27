// MyAnimeList: OAuth2 account linking and the user's own anime list
// (status / score / episodes), via MAL's official API v2.
//
// Needs an app registered at https://myanimelist.net/apiconfig (type "web")
// and MAL_CLIENT_ID + MAL_CLIENT_SECRET in the environment. Tokens are kept
// in mal_accounts encrypted with a key derived from AUTH_SECRET.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';
import getDb from './db';
import { fetchWithTimeout } from './fetch-timeout';

const OAUTH = 'https://myanimelist.net/v1/oauth2';
const API = 'https://api.myanimelist.net/v2';

export type MalStatus = 'watching' | 'completed' | 'on_hold' | 'dropped' | 'plan_to_watch';
export const MAL_STATUSES: MalStatus[] = ['watching', 'completed', 'on_hold', 'dropped', 'plan_to_watch'];

export function malConfigured(): boolean {
  return !!process.env.MAL_CLIENT_ID;
}

// ── token encryption ──────────────────────────────────────────────────────
function key() {
  return createHash('sha256').update(`${process.env.AUTH_SECRET ?? ''}:mal-tokens`).digest();
}
function seal(text: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key(), iv);
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}
function open(sealed: string): string | null {
  try {
    const buf = Buffer.from(sealed, 'base64');
    const d = createDecipheriv('aes-256-gcm', key(), buf.subarray(0, 12));
    d.setAuthTag(buf.subarray(12, 28));
    return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
  } catch { return null; }
}

// ── accounts ──────────────────────────────────────────────────────────────
type Row = {
  user_id: number; mal_user_id: number; mal_name: string; access_token: string;
  refresh_token: string; expires_at: number; auto_sync: number;
};

export type MalAccount = { malName: string; autoSync: boolean };

export function getMalAccount(userId: number): MalAccount | null {
  const row = getDb().prepare('SELECT mal_name, auto_sync FROM mal_accounts WHERE user_id = ?').get(userId) as
    Pick<Row, 'mal_name' | 'auto_sync'> | undefined;
  return row ? { malName: row.mal_name, autoSync: !!row.auto_sync } : null;
}

function saveTokens(userId: number, t: { access_token: string; refresh_token: string; expires_in: number }, me?: { id: number; name: string }) {
  const now = Date.now();
  const expiresAt = now + Math.max(60, t.expires_in) * 1000;
  if (me) {
    getDb().prepare(`
      INSERT INTO mal_accounts (user_id, mal_user_id, mal_name, access_token, refresh_token, expires_at, auto_sync, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 0, ?)
      ON CONFLICT(user_id) DO UPDATE SET mal_user_id = excluded.mal_user_id, mal_name = excluded.mal_name,
        access_token = excluded.access_token, refresh_token = excluded.refresh_token,
        expires_at = excluded.expires_at, updated_at = excluded.updated_at
    `).run(userId, me.id, me.name, seal(t.access_token), seal(t.refresh_token), expiresAt, now);
  } else {
    getDb().prepare('UPDATE mal_accounts SET access_token = ?, refresh_token = ?, expires_at = ?, updated_at = ? WHERE user_id = ?')
      .run(seal(t.access_token), seal(t.refresh_token), expiresAt, now, userId);
  }
}

export function disconnectMal(userId: number) {
  getDb().prepare('DELETE FROM mal_accounts WHERE user_id = ?').run(userId);
  listCache.delete(userId);
}

export function setMalAutoSync(userId: number, on: boolean) {
  getDb().prepare('UPDATE mal_accounts SET auto_sync = ?, updated_at = ? WHERE user_id = ?').run(on ? 1 : 0, Date.now(), userId);
}

// ── OAuth ─────────────────────────────────────────────────────────────────
/** MAL only supports the "plain" PKCE method: the challenge is the verifier itself. */
export function newPkce() {
  return { verifier: randomBytes(64).toString('base64url'), state: randomBytes(16).toString('base64url') };
}

export function authorizeUrl(state: string, verifier: string, redirectUri: string): string {
  const u = new URL(`${OAUTH}/authorize`);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', process.env.MAL_CLIENT_ID ?? '');
  u.searchParams.set('state', state);
  u.searchParams.set('code_challenge', verifier);
  u.searchParams.set('code_challenge_method', 'plain');
  u.searchParams.set('redirect_uri', redirectUri);
  return u.toString();
}

async function tokenRequest(fields: Record<string, string>) {
  const body = new URLSearchParams({
    client_id: process.env.MAL_CLIENT_ID ?? '',
    ...(process.env.MAL_CLIENT_SECRET ? { client_secret: process.env.MAL_CLIENT_SECRET } : {}),
    ...fields,
  });
  const res = await fetchWithTimeout(`${OAUTH}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  }, 10000);
  if (!res.ok) throw new Error(`MAL token ${res.status}`);
  return await res.json() as { access_token: string; refresh_token: string; expires_in: number };
}

/** Finishes linking: code → tokens → who the MAL user is → saved. Returns their MAL name. */
export async function completeMalLink(userId: number, code: string, verifier: string, redirectUri: string): Promise<string> {
  const t = await tokenRequest({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri });
  const res = await fetchWithTimeout(`${API}/users/@me`, { headers: { Authorization: `Bearer ${t.access_token}` } }, 10000);
  if (!res.ok) throw new Error(`MAL @me ${res.status}`);
  const me = await res.json() as { id: number; name: string };
  saveTokens(userId, t, me);
  return me.name;
}

/** A valid access token, refreshed when it has under a day left; null if not linked / revoked. */
async function accessToken(userId: number, forceRefresh = false): Promise<string | null> {
  const row = getDb().prepare('SELECT * FROM mal_accounts WHERE user_id = ?').get(userId) as Row | undefined;
  if (!row) return null;
  const token = open(row.access_token);
  if (token && !forceRefresh && row.expires_at - Date.now() > 24 * 60 * 60 * 1000) return token;
  const refresh = open(row.refresh_token);
  if (!refresh) return null;
  try {
    const t = await tokenRequest({ grant_type: 'refresh_token', refresh_token: refresh });
    saveTokens(userId, t);
    return t.access_token;
  } catch {
    return forceRefresh ? null : token; // keep using a not-yet-expired token if refresh hiccups
  }
}

async function malFetch(userId: number, path: string, init: RequestInit = {}): Promise<Response | null> {
  let token = await accessToken(userId);
  if (!token) return null;
  const go = (t: string) => fetchWithTimeout(`${API}${path}`, { ...init, headers: { ...init.headers, Authorization: `Bearer ${t}` } }, 10000);
  let res = await go(token);
  if (res.status === 401) {
    token = await accessToken(userId, true);
    if (!token) return res;
    res = await go(token);
  }
  return res;
}

// ── the user's list ───────────────────────────────────────────────────────
export type MyListStatus = { status: MalStatus | null; score: number; episodes: number; totalEpisodes: number | null };

export async function getMyAnimeStatus(userId: number, malId: number): Promise<MyListStatus | null> {
  const res = await malFetch(userId, `/anime/${malId}?fields=my_list_status,num_episodes`);
  if (!res?.ok) return null;
  const d = await res.json() as { num_episodes?: number; my_list_status?: { status?: MalStatus; score?: number; num_episodes_watched?: number } };
  return {
    status: d.my_list_status?.status ?? null,
    score: d.my_list_status?.score ?? 0,
    episodes: d.my_list_status?.num_episodes_watched ?? 0,
    totalEpisodes: d.num_episodes || null,
  };
}

/** Set any of status / score (0 = none) / episodes watched. null status removes the entry. */
export async function updateMyAnimeStatus(userId: number, malId: number, change: { status?: MalStatus | null; score?: number; episodes?: number }): Promise<boolean> {
  listCache.delete(userId);
  if (change.status === null) {
    const res = await malFetch(userId, `/anime/${malId}/my_list_status`, { method: 'DELETE' });
    return !!res && (res.ok || res.status === 404);
  }
  const body = new URLSearchParams();
  if (change.status) body.set('status', change.status);
  if (change.score != null) body.set('score', String(Math.max(0, Math.min(10, Math.round(change.score)))));
  if (change.episodes != null) body.set('num_watched_episodes', String(Math.max(0, Math.round(change.episodes))));
  const res = await malFetch(userId, `/anime/${malId}/my_list_status`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  return !!res?.ok;
}

const LIST_TTL_MS = 10 * 60 * 1000;
const listCache = new Map<number, { at: number; list: Map<number, MalStatus> }>();

/** MAL id → status for the user's whole list (cached 10 min). Empty if not linked. */
export async function getMyList(userId: number): Promise<Map<number, MalStatus>> {
  const hit = listCache.get(userId);
  if (hit && Date.now() - hit.at < LIST_TTL_MS) return hit.list;
  const list = new Map<number, MalStatus>();
  let path: string | null = '/users/@me/animelist?fields=list_status&limit=1000&nsfw=true';
  for (let page = 0; path && page < 10; page++) {
    const res = await malFetch(userId, path);
    if (!res?.ok) break;
    const d = await res.json() as { data?: { node: { id: number }; list_status?: { status?: MalStatus } }[]; paging?: { next?: string } };
    for (const item of d.data ?? []) if (item.list_status?.status) list.set(item.node.id, item.list_status.status);
    path = d.paging?.next ? d.paging.next.replace(API, '') : null;
  }
  listCache.set(userId, { at: Date.now(), list });
  return list;
}

// ── auto-sync from watching here ──────────────────────────────────────────
const synced = new Set<string>();

/**
 * An episode was (85 %+) watched here: if the user turned on auto-sync, move
 * MAL forward — never backward — and mark it completed on the last episode.
 */
export async function syncWatchedEpisode(userId: number, malId: number, episode: number, totalEpisodes: number | null) {
  const tag = `${userId}:${malId}:${episode}`;
  if (synced.has(tag)) return;
  const acc = getMalAccount(userId);
  if (!acc?.autoSync) return;
  synced.add(tag);
  try {
    const cur = await getMyAnimeStatus(userId, malId);
    if (!cur || cur.episodes >= episode || cur.status === 'completed') return;
    const total = cur.totalEpisodes ?? totalEpisodes;
    const done = !!total && episode >= total;
    await updateMyAnimeStatus(userId, malId, { status: done ? 'completed' : 'watching', episodes: episode });
  } catch {
    synced.delete(tag); // try again on a later save
  }
}
