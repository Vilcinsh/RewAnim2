// Watch party rooms — kept in this Node process's memory, not the DB.
//
// Nothing about the video itself goes through here: every viewer loads the
// stream from the same source on their own machine. A room only holds the
// shared "remote control" state (what's playing, where, paused or not) plus
// the chat, and fans changes out to everyone over Server-Sent Events.
//
// That means this only works with a single server process (`next start`),
// which is how the site runs. Rooms disappear on restart — fine for
// something that lives for one evening of watching.

import { randomBytes } from 'node:crypto';
import { PARTY_REACTIONS } from './party-shared';
import { countReaction, deleteParty, flushReactions, loadParty, logPartyPresence, purgeParties, saveParty } from './party-store';
import { siteDay } from './time';

export type PartySource =
  | { lang: 'ru'; tid: number | null }
  | { lang: 'en'; key: string | null };

export type PartyMember = {
  id: string;
  name: string;
  buffering: boolean;
  isHost: boolean;
  /** Seconds ahead (+) / behind (−) the room, as last reported; null = unknown. */
  drift: number | null;
};

export type PartyState = {
  id: string;
  hostId: string;
  animeId: number;
  ep: number;
  source: PartySource;
  /** What the host asked for. */
  intentPlaying: boolean;
  /** What actually happens — false while someone is buffering. */
  playing: boolean;
  /** Playback position (seconds) as of server time `at` (ms). */
  position: number;
  at: number;
  hostOnline: boolean;
  /** Server time the host dropped off; control passes on HOST_HANDOFF_MS later. */
  hostAwaySince: number | null;
  handoffMs: number;
  waitingFor: string[];
  members: PartyMember[];
};

export type ChatMessage = { id: string; userId: string; name: string; text: string; ts: number };

type Send = (event: string, data: unknown) => void;
type Subscriber = { send: Send; close: () => void };

type Member = {
  id: string;
  name: string;
  conns: number;
  buffering: boolean;
  bufferingSince: number;
  lastChat: number;
  /** Reaction token bucket — lets people spam a burst, not flood forever. */
  reactTokens: number;
  reactAt: number;
  /** First joined — who gets control next if the host disappears. */
  joinedAt: number;
  drift: number | null;
  /** Rewind: since when connected (null = not now), and which anime they were here for. */
  presentSince: number | null;
  animeSeen: Set<number>;
};

type Room = {
  id: string;
  hostId: string;
  animeId: number;
  ep: number;
  source: PartySource;
  intentPlaying: boolean;
  effectivePlaying: boolean;
  position: number;
  at: number;
  members: Map<string, Member>;
  subs: Set<Subscriber>;
  chat: ChatMessage[];
  emptySince: number | null;
  hostAwaySince: number | null;
};

/** Stop waiting for someone who has been buffering longer than this. */
const BUFFER_MAX_MS = 20_000;
/** Drop a room nobody has been connected to for this long. */
const EMPTY_ROOM_TTL_MS = 10 * 60_000;
const CHAT_HISTORY = 50;
const CHAT_MAX_LEN = 300;
const REACT_BURST = 12;
const REACT_PER_SEC = 6;
/** Host gone this long → the longest-present guest takes over. */
const HOST_HANDOFF_MS = 30_000;

// Survives dev-mode hot reloads, which re-evaluate this module.
const g = globalThis as unknown as {
  __partyRooms?: Map<string, Room>;
  __partyGc?: ReturnType<typeof setInterval>;
  __partyPurgedAt?: number;
  __partyReactFlushAt?: number;
};
/** How often expired rooms are swept out of the database. */
const PURGE_EVERY_MS = 10 * 60_000;
const onlineMembers = (r: Room) => [...r.members.values()].filter(m => m.conns > 0);
const rooms: Map<string, Room> = (g.__partyRooms ??= new Map());

function isBuffering(m: Member, now: number) {
  return m.conns > 0 && m.buffering && now - m.bufferingSince < BUFFER_MAX_MS;
}

function currentPosition(r: Room, now: number) {
  return r.effectivePlaying ? r.position + (now - r.at) / 1000 : r.position;
}

/** Freeze the moving position into (position, at) so it can be changed safely. */
function settle(r: Room, now: number) {
  r.position = currentPosition(r, now);
  r.at = now;
}

/** Recompute "is it actually playing" (host intent minus anyone buffering). */
function recompute(r: Room, now: number): boolean {
  const waiting = [...r.members.values()].some(m => isBuffering(m, now));
  const next = r.intentPlaying && !waiting;
  if (next === r.effectivePlaying) return false;
  settle(r, now);
  r.effectivePlaying = next;
  return true;
}

function snapshot(r: Room, now: number): PartyState {
  const online = onlineMembers(r);
  return {
    id: r.id,
    hostId: r.hostId,
    animeId: r.animeId,
    ep: r.ep,
    source: r.source,
    intentPlaying: r.intentPlaying,
    playing: r.effectivePlaying,
    position: r.position,
    at: r.at,
    hostOnline: online.some(m => m.id === r.hostId),
    hostAwaySince: r.hostAwaySince ?? null,
    handoffMs: HOST_HANDOFF_MS,
    waitingFor: online.filter(m => isBuffering(m, now)).map(m => m.name),
    members: online
      .map(m => ({
        id: m.id, name: m.name, buffering: isBuffering(m, now), isHost: m.id === r.hostId,
        drift: m.drift ?? null,
      }))
      .sort((a, b) => Number(b.isHost) - Number(a.isHost) || a.name.localeCompare(b.name)),
  };
}

function emit(r: Room, event: string, data: unknown) {
  for (const s of r.subs) s.send(event, data);
}

function broadcastState(r: Room) {
  const now = Date.now();
  emit(r, 'state', { state: snapshot(r, now), now });
}

/** Hand control to `toId`, or to whoever has been here longest. */
function promote(r: Room, toId?: string): boolean {
  const next = toId
    ? r.members.get(toId)
    : onlineMembers(r).filter(m => m.id !== r.hostId).sort((a, b) => a.joinedAt - b.joinedAt)[0];
  if (!next || next.conns === 0 || next.id === r.hostId) return false;
  r.hostId = next.id;
  r.hostAwaySince = null;
  return true;
}

/** Back the room up (episode, source, settled position, chat) — see party-store.ts. */
function persist(r: Room) {
  try {
    saveParty({
      id: r.id, hostId: r.hostId, animeId: r.animeId, ep: r.ep,
      sourceJson: JSON.stringify(r.source),
      position: Math.max(0, currentPosition(r, Date.now())),
      chatJson: JSON.stringify(r.chat),
    });
  } catch (e) { console.warn('[party] save failed', e); }
}

/** Rewind: book the time this person has been here since `presentSince`. */
function logPresence(r: Room, m: Member, now: number) {
  if (m.presentSince == null) return;
  const seconds = (now - m.presentSince) / 1000;
  m.presentSince = null;
  const companions = [...r.members.keys()].filter(id => id !== m.id).map(Number);
  try { logPartyPresence(r.id, Number(m.id), seconds, companions, [...m.animeSeen]); } catch { /* recap data only */ }
}

/**
 * `forget`: the host ended it — gone for good. Otherwise the room only leaves
 * memory (nobody there for a while) and its backup keeps the link alive.
 */
function closeRoom(r: Room, forget = false) {
  const now = Date.now();
  for (const m of r.members.values()) logPresence(r, m, now);
  if (forget) { try { deleteParty(r.id); } catch { /* best effort */ } }
  else persist(r);
  rooms.delete(r.id);
  emit(r, 'closed', { now: Date.now() });
  for (const s of [...r.subs]) s.close();
  r.subs.clear();
}

// One timer for everything: lets a stuck buffering viewer time out (so the
// room resumes), passes control on from a vanished host, and cleans up
// abandoned rooms. Replaced on every module load, so a dev hot reload
// doesn't leave the old version of this code running.
if (g.__partyGc) clearInterval(g.__partyGc);
g.__partyGc = setInterval(() => {
  const now = Date.now();
  if (now - (g.__partyReactFlushAt ?? 0) > 10_000) {
    g.__partyReactFlushAt = now;
    try { flushReactions(Number(siteDay().slice(0, 4))); } catch { /* retried next time */ }
  }
  if (now - (g.__partyPurgedAt ?? 0) > PURGE_EVERY_MS) {
    g.__partyPurgedAt = now;
    try { purgeParties(); } catch { /* retried next time */ }
  }
  for (const r of rooms.values()) {
    if (r.emptySince && now - r.emptySince > EMPTY_ROOM_TTL_MS) { closeRoom(r); continue; }
    let changed = recompute(r, now);
    if (r.hostAwaySince && now - r.hostAwaySince > HOST_HANDOFF_MS && promote(r)) { changed = true; persist(r); }
    if (changed) broadcastState(r);
  }
}, 1000);
g.__partyGc.unref?.();

/** Rooms someone is actually in right now, busiest first (home page row). */
export function listRooms() {
  const now = Date.now();
  const out = [];
  for (const r of rooms.values()) {
    const online = [...r.members.values()].filter(m => m.conns > 0);
    if (!online.length) continue;
    out.push({
      id: r.id,
      animeId: r.animeId,
      ep: r.ep,
      lang: r.source.lang,
      hostName: r.members.get(r.hostId)?.name ?? '?',
      hostOnline: online.some(m => m.id === r.hostId),
      watching: online.length,
      playing: r.effectivePlaying,
      position: Math.max(0, currentPosition(r, now)),
    });
  }
  return out.sort((a, b) => Number(b.hostOnline) - Number(a.hostOnline) || b.watching - a.watching);
}

/**
 * A live room, or one brought back from its backup (after a restart, or when
 * an invite link is opened after everyone had left). A revived room starts
 * paused where it was; the host takes over again when they join — or, if
 * they don't, the usual hand-off passes control on.
 */
export function getRoom(id: string) {
  const live = rooms.get(id);
  if (live) return live;
  let stored;
  try { stored = loadParty(id); } catch { stored = null; }
  if (!stored) return null;
  let source: PartySource;
  let chat: ChatMessage[];
  try {
    source = JSON.parse(stored.sourceJson);
    chat = JSON.parse(stored.chatJson);
    if (!isSource(source) || !Array.isArray(chat)) return null;
  } catch { return null; }
  const now = Date.now();
  const r: Room = {
    id: stored.id,
    hostId: stored.hostId,
    animeId: stored.animeId,
    ep: stored.ep,
    source,
    intentPlaying: false,
    effectivePlaying: false,
    position: stored.position,
    at: now,
    members: new Map(),
    subs: new Set(),
    chat: chat.slice(-CHAT_HISTORY),
    emptySince: now,
    hostAwaySince: now,
  };
  rooms.set(r.id, r);
  return r;
}

export function createRoom(opts: {
  hostId: string; animeId: number; ep: number; source: PartySource; position: number; playing: boolean;
}): string {
  let id: string;
  do { id = randomBytes(6).toString('base64url'); } while (rooms.has(id) || loadParty(id));
  const now = Date.now();
  rooms.set(id, {
    id,
    hostId: opts.hostId,
    animeId: opts.animeId,
    ep: opts.ep,
    source: opts.source,
    intentPlaying: opts.playing,
    effectivePlaying: opts.playing,
    position: Math.max(0, opts.position),
    at: now,
    members: new Map(),
    subs: new Set(),
    chat: [],
    emptySince: now,
    hostAwaySince: null,
  });
  persist(rooms.get(id)!);
  return id;
}

/** Registers an SSE connection; returns the function to call when it drops. */
export function joinRoom(r: Room, user: { id: string; name: string }, sub: Subscriber): () => void {
  const now = Date.now();
  let m = r.members.get(user.id);
  if (!m) {
    m = {
      id: user.id, name: user.name, conns: 0, buffering: false, bufferingSince: 0, lastChat: 0,
      reactTokens: REACT_BURST, reactAt: now, joinedAt: now, drift: null,
      presentSince: null, animeSeen: new Set(),
    };
    r.members.set(user.id, m);
  }
  m.conns += 1;
  m.presentSince ??= now;
  m.animeSeen.add(r.animeId);
  r.subs.add(sub);
  r.emptySince = null;
  if (user.id === r.hostId) r.hostAwaySince = null;

  sub.send('init', { state: snapshot(r, now), chat: r.chat, you: user.id, now });
  broadcastState(r);

  let left = false;
  return () => {
    if (left) return;
    left = true;
    r.subs.delete(sub);
    m.conns = Math.max(0, m.conns - 1);
    if (m.conns === 0) {
      m.buffering = false;
      m.drift = null;
      logPresence(r, m, Date.now());
      if (m.id === r.hostId) r.hostAwaySince = Date.now();
    }
    if (r.subs.size === 0) r.emptySince = Date.now();
    if (!rooms.has(r.id)) return;
    recompute(r, Date.now());
    broadcastState(r);
  };
}

export type PartyAction =
  | { type: 'control'; playing: boolean; position: number; at?: number }
  | { type: 'transfer'; to?: string }
  | { type: 'sync'; drift: number | null }
  | { type: 'media'; animeId: number; ep: number; source: PartySource }
  | { type: 'buffering'; value: boolean }
  | { type: 'chat'; text: string }
  | { type: 'react'; emoji: string }
  | { type: 'end' };

export type ActionResult = { ok: true } | { ok: false; status: number; error: string };

function isSource(s: unknown): s is PartySource {
  if (!s || typeof s !== 'object') return false;
  const o = s as Record<string, unknown>;
  if (o.lang === 'ru') return o.tid === null || typeof o.tid === 'number';
  if (o.lang === 'en') return o.key === null || typeof o.key === 'string';
  return false;
}

export function applyAction(r: Room, userId: string, a: PartyAction): ActionResult {
  const now = Date.now();
  const m = r.members.get(userId);
  if (!m) return { ok: false, status: 403, error: 'Not in this party' };
  const isHost = userId === r.hostId;
  const hostOnly = (): ActionResult => ({ ok: false, status: 403, error: 'Only the host can do that' });

  switch (a.type) {
    case 'control': {
      if (!isHost) return hostOnly();
      if (typeof a.playing !== 'boolean' || !Number.isFinite(a.position)) break;
      settle(r, now);
      // The host was already playing while this request travelled — count
      // that time (sanity-capped) so guests don't start behind.
      const inFlight = a.playing && typeof a.at === 'number' && Number.isFinite(a.at)
        ? Math.min(2, Math.max(0, (now - a.at) / 1000)) : 0;
      r.position = Math.max(0, a.position + inFlight);
      r.intentPlaying = a.playing;
      recompute(r, now);
      broadcastState(r);
      persist(r);
      return { ok: true };
    }
    case 'media': {
      if (!isHost) return hostOnly();
      if (!Number.isInteger(a.animeId) || !Number.isInteger(a.ep) || a.ep < 1 || !isSource(a.source)) break;
      const sameSource = JSON.stringify(a.source) === JSON.stringify(r.source);
      if (a.animeId === r.animeId && a.ep === r.ep && sameSource) return { ok: true };
      if (a.animeId !== r.animeId || a.ep !== r.ep) {
        // New episode: everyone starts from the top together.
        r.animeId = a.animeId;
        for (const x of r.members.values()) if (x.conns > 0) x.animeSeen.add(a.animeId);
        r.ep = a.ep;
        r.position = 0;
        r.at = now;
        r.intentPlaying = true;
        r.effectivePlaying = false;
        recompute(r, now);
      }
      r.source = a.source;
      broadcastState(r);
      persist(r);
      return { ok: true };
    }
    case 'buffering': {
      const value = !!a.value;
      if (m.buffering === value) return { ok: true };
      m.buffering = value;
      if (value) m.bufferingSince = now;
      recompute(r, now);
      broadcastState(r);
      return { ok: true };
    }
    case 'chat': {
      const text = typeof a.text === 'string' ? a.text.trim().slice(0, CHAT_MAX_LEN) : '';
      if (!text) break;
      if (now - m.lastChat < 400) return { ok: false, status: 429, error: 'Slow down' };
      m.lastChat = now;
      const msg: ChatMessage = { id: randomBytes(6).toString('base64url'), userId, name: m.name, text, ts: now };
      r.chat.push(msg);
      if (r.chat.length > CHAT_HISTORY) r.chat.splice(0, r.chat.length - CHAT_HISTORY);
      emit(r, 'chat', msg);
      persist(r);
      return { ok: true };
    }
    case 'react': {
      if (!(PARTY_REACTIONS as readonly string[]).includes(a.emoji)) break;
      m.reactTokens = Math.min(REACT_BURST, m.reactTokens + ((now - m.reactAt) / 1000) * REACT_PER_SEC);
      m.reactAt = now;
      if (m.reactTokens < 1) return { ok: true }; // over the limit: dropped quietly
      m.reactTokens -= 1;
      countReaction(Number(userId), a.emoji);
      emit(r, 'react', { id: randomBytes(4).toString('hex'), emoji: a.emoji, name: m.name, userId });
      return { ok: true };
    }
    case 'transfer': {
      if (!isHost) return hostOnly();
      if (a.to !== undefined && typeof a.to !== 'string') break;
      if (!promote(r, a.to)) return { ok: false, status: 409, error: 'Nobody to hand over to' };
      broadcastState(r);
      persist(r);
      return { ok: true };
    }
    case 'sync': {
      const d = a.drift === null ? null : Number(a.drift);
      if (d !== null && !Number.isFinite(d)) break;
      const next = d === null ? null : Math.round(Math.max(-600, Math.min(600, d)) * 10) / 10;
      const prev = m.drift ?? null;
      m.drift = next;
      // Only worth a broadcast when it visibly changes.
      if ((prev === null) !== (next === null) || (prev !== null && next !== null && Math.abs(prev - next) >= 0.2)) broadcastState(r);
      return { ok: true };
    }
    case 'end': {
      if (!isHost) return hostOnly();
      closeRoom(r, true);
      return { ok: true };
    }
  }
  return { ok: false, status: 400, error: 'Bad request' };
}

export { isSource };
