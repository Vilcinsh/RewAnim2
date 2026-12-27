// Drives VidRift's embed player through its documented postMessage API
// (vidrift.net/docs): the player reports exact state — paused, currentTime,
// duration — and takes play / pause / absolute seek commands. So unlike
// MegaPlay (megaplayBridge.ts), nothing here is guessed from movement.
//
// Implements the same slice of a <video> that usePartyFollower reads, so a
// watch party can drive it like our own player.

import type { SyncTarget } from '@/components/player/VideoPlayer';

/** Current host, and the older one that serves the same player and messages. */
const VIDRIFT_ORIGINS = new Set(['https://embed.vidrift.net', 'https://embed.vidrift.in']);

/** Ask for state until the player answers (it can't hear us before it loads). */
const HELLO_MS = 700;
/** One play command at a time — the next state report confirms it. */
const PLAY_COOLDOWN_MS = 1200;
/** A jump counts as landed when a report comes within this of the target, or after SEEK_SETTLE_MS. */
const SEEK_TOLERANCE_S = 2;
const SEEK_SETTLE_MS = 3000;

type Msg = {
  type?: string;
  currentTime?: number;
  duration?: number;
  paused?: boolean;
  command?: string;
  reason?: string;
  on?: boolean;
};

export class VidriftBridge implements SyncTarget {
  readonly coarse = true;
  private frame: HTMLIFrameElement;
  private time = 0;
  private at = 0;
  private dur = 0;
  private isPaused = true;
  private ready = false;
  private playSentAt = 0;
  /** The player wants a click inside it before it will start (browser autoplay rules). */
  private needsClick = false;
  private seekTarget: number | null = null;
  private seekAt = 0;
  private endedFlag = false;
  private hello: ReturnType<typeof setInterval>;
  private listeners = new Set<(m: Msg) => void>();

  constructor(frame: HTMLIFrameElement) {
    this.frame = frame;
    window.addEventListener('message', this.onMessage);
    this.hello = setInterval(() => this.post({ type: 'vidrift:get-state' }), HELLO_MS);
    this.post({ type: 'vidrift:get-state' });
  }

  destroy() {
    clearInterval(this.hello);
    window.removeEventListener('message', this.onMessage);
    this.listeners.clear();
  }

  /** Every message from the player (after the bridge has taken it in). */
  subscribe(fn: (m: Msg) => void) {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  /** Send any documented command (e.g. nextup-info, fullscreen-state). */
  send(msg: Record<string, unknown>) { this.post(msg); }

  get hasSample() { return this.ready; }
  /** Playing right now (for a host on this player relaying to the room). */
  get playingNow() { return this.ready && !this.isPaused; }
  get clickRequired() { return this.needsClick; }

  // ── SyncTarget ────────────────────────────────────────────────────────
  get currentTime() {
    return this.isPaused ? this.time : this.time + (Date.now() - this.at) / 1000;
  }
  set currentTime(t: number) {
    const now = Date.now();
    this.post({ type: 'vidrift:resume', currentTime: Math.max(0, t) });
    this.seekTarget = t;
    this.seekAt = now;
    this.time = t;
    this.at = now;
  }
  get duration() { return this.dur > 0 ? this.dur : NaN; }
  get paused() { return this.isPaused; }
  get seeking() { return this.seekTarget !== null && Date.now() - this.seekAt < SEEK_SETTLE_MS; }
  get readyState() { return this.ready ? 4 : 0; }
  get ended() { return this.endedFlag || (this.dur > 0 && this.currentTime >= this.dur - 0.5); }
  get playbackRate() { return 1; }
  set playbackRate(_r: number) { /* speed isn't synced */ }

  pause() {
    if (this.isPaused) return;
    this.post({ type: 'vidrift:pause' });
    this.isPaused = true; // optimistic; the next report confirms
    this.time = this.currentTime;
    this.at = Date.now();
  }

  /** Resolves false when the player insists on a click inside it first. */
  async play(gesture = false): Promise<boolean> {
    if (gesture) this.needsClick = false;
    if (this.needsClick) return false;
    if (!this.isPaused) return true;
    if (Date.now() - this.playSentAt < PLAY_COOLDOWN_MS) return true;
    this.playSentAt = Date.now();
    this.post({ type: 'vidrift:play' });
    return true;
  }

  // ── internals ─────────────────────────────────────────────────────────
  private post(msg: Record<string, unknown>) {
    // Addressed to whichever VidRift host the frame actually landed on (the
    // AniList URL redirects; there's a legacy host). '*' only before the
    // first reply — these are bare player commands, nothing private.
    try { this.frame.contentWindow?.postMessage(msg, this.origin ?? '*'); } catch { /* frame gone */ }
  }
  private origin: string | null = null;

  private setTime(t: unknown) {
    if (typeof t !== 'number' || !Number.isFinite(t)) return;
    if (this.seekTarget !== null) {
      // A report from before our jump landed would look like a jump back.
      if (Math.abs(t - this.seekTarget) > SEEK_TOLERANCE_S && Date.now() - this.seekAt < SEEK_SETTLE_MS) return;
      this.seekTarget = null;
    }
    this.time = t;
    this.at = Date.now();
  }

  private onMessage = (e: MessageEvent) => {
    if (e.source !== this.frame.contentWindow || !VIDRIFT_ORIGINS.has(e.origin)) return;
    this.origin = e.origin;
    const d = e.data as Msg | null;
    if (!d || typeof d !== 'object' || typeof d.type !== 'string' || !d.type.startsWith('vidrift:')) return;
    if (typeof d.duration === 'number' && d.duration > 0) this.dur = d.duration;
    switch (d.type) {
      case 'vidrift:state':
        this.ready = true;
        clearInterval(this.hello);
        if (typeof d.paused === 'boolean') this.isPaused = d.paused;
        this.setTime(d.currentTime);
        break;
      case 'vidrift:progress':
        this.ready = true;
        this.isPaused = false;
        this.setTime(d.currentTime);
        break;
      case 'vidrift:unpaused':
        this.isPaused = false;
        this.needsClick = false;
        this.endedFlag = false;
        this.setTime(d.currentTime);
        break;
      case 'vidrift:paused':
        this.isPaused = true;
        this.setTime(d.currentTime);
        break;
      case 'vidrift:ended':
        this.isPaused = true;
        this.endedFlag = true;
        break;
      case 'vidrift:command-error':
        if ((d.command === 'vidrift:play' || d.command === 'play') && d.reason === 'click-required') this.needsClick = true;
        break;
    }
    for (const fn of this.listeners) fn(d);
  };
}
