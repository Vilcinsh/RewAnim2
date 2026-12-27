// Drives MegaPlay's embed player (a cross-origin iframe) through the
// postMessage bridge its own page ships (lib/handle-bridge.js):
//   → {cmd:'SEEK', value}  {cmd:'GET_TIME'}  {cmd:'PLAY_TOGGLE'}
//   ← {event:'CURRENT_TIME', time, duration}  {event:'time', …}  {event:'PLAYER_READY'}
// Nothing is decrypted or scraped — it's their public player, steered the
// way it lets a parent page steer it. Undocumented, so it may change; if it
// stops answering, WatchClient falls back to "not synced" mode.
//
// The bridge only has a play/pause *toggle* and reports no state, so this
// infers playing-vs-paused from whether the position moves, and exposes the
// same handful of fields usePartyFollower reads off a <video>.

import type { SyncTarget } from '@/components/player/VideoPlayer';

const POLL_MS = 250;
/** Position hasn't moved this long → not moving (paused or buffering). */
const STILL_MS = 700;
/** We pressed play and it never moved for this long → it's not playing (e.g. autoplay blocked). */
const GIVE_UP_MS = 3000;
/** It was playing and then stopped moving: that's buffering — keep saying so this long
 *  (the server stops waiting on anyone after 20 s anyway), then assume it was paused. */
const STALL_HOLD_MS = 15_000;
/** One toggle at a time — the next sample has to confirm the last one first. */
const TOGGLE_COOLDOWN_MS = 1000;
/** Give up waiting for the bridge's SEEK_DONE after this (e.g. player not ready yet). */
const SEEK_SETTLE_MS = 2000;
/** Play attempts without any movement before we ask for a real click. */
const MAX_BLIND_PLAYS = 2;

type Msg = { event?: string; type?: string; time?: number; currentTime?: number; duration?: number };

export class MegaplayBridge implements SyncTarget {
  readonly coarse = true;
  private time = 0;
  private at = 0;
  private dur = 0;
  private progressAt = 0;
  private playingGuess = false;
  private toggledAt = 0;
  private toggledTo: 'play' | 'pause' = 'pause';
  private blindPlays = 0;
  private seekTarget: number | null = null;
  private seekAt = 0;
  private ready = false;
  private iv: ReturnType<typeof setInterval>;
  private listeners = new Set<() => void>();

  private frame: HTMLIFrameElement;

  constructor(frame: HTMLIFrameElement) {
    this.frame = frame;
    window.addEventListener('message', this.onMessage);
    this.iv = setInterval(() => this.post({ cmd: 'GET_TIME' }), POLL_MS);
    this.post({ cmd: 'GET_TIME' });
  }

  destroy() {
    clearInterval(this.iv);
    window.removeEventListener('message', this.onMessage);
    this.listeners.clear();
  }

  /** Called on every position report (so callers can tell the bridge is alive). */
  subscribe(fn: () => void) {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  get hasSample() { return this.at > 0; }
  /** Playing right now, as far as can be told (for a host relaying to the room). */
  get playingNow() { return this.moving; }
  /** The position moved recently — i.e. it's actually playing right now. */
  get moving() { return this.at > 0 && Date.now() - this.progressAt < STILL_MS; }

  // ── SyncTarget ────────────────────────────────────────────────────────
  get currentTime() {
    return this.moving && this.playingGuess ? this.time + (Date.now() - this.at) / 1000 : this.time;
  }
  set currentTime(t: number) {
    const now = Date.now();
    this.post({ cmd: 'SEEK', value: Math.max(0, t) });
    this.seekTarget = t;
    this.seekAt = now;
    this.time = t;
    this.at = now;
    if (this.playingGuess) this.progressAt = now;
  }
  get duration() { return this.dur > 0 ? this.dur : NaN; }
  get paused() { this.settle(); return !this.playingGuess; }
  get seeking() { return this.seekTarget !== null && Date.now() - this.seekAt < SEEK_SETTLE_MS; }
  get readyState() {
    if (!this.ready) return 0;
    this.settle();
    return this.playingGuess && !this.moving ? 2 : 4;
  }
  get ended() { return this.dur > 0 && this.time >= this.dur - 0.5; }
  get playbackRate() { return 1; }
  set playbackRate(_r: number) { /* not supported by the bridge */ }

  pause() {
    this.settle();
    if (!this.playingGuess) return;
    this.playingGuess = false;
    // Only toggle when it's visibly playing; if it's stalled the toggle
    // could just as well start it.
    if (this.moving && !this.coolingDown()) this.toggle('pause');
  }

  /** `gesture`: called from a real click, so try again even if it looked blocked. */
  async play(gesture = false): Promise<boolean> {
    this.settle();
    if (gesture) this.blindPlays = 0;
    if (this.playingGuess || this.coolingDown()) return true;
    if (this.blindPlays >= MAX_BLIND_PLAYS) return false;
    this.blindPlays += 1;
    this.toggle('play');
    this.playingGuess = true;
    this.progressAt = Date.now();
    return true;
  }

  // ── internals ─────────────────────────────────────────────────────────
  private coolingDown() { return Date.now() - this.toggledAt < TOGGLE_COOLDOWN_MS; }

  private toggle(to: 'play' | 'pause') {
    this.toggledAt = Date.now();
    this.toggledTo = to;
    this.post({ cmd: 'PLAY_TOGGLE' });
  }

  private settle() {
    const limit = this.blindPlays > 0 ? GIVE_UP_MS : STALL_HOLD_MS;
    if (this.playingGuess && Date.now() - this.progressAt > limit) this.playingGuess = false;
  }

  private post(msg: object) {
    // '*' on purpose: the embed may redirect to another MegaPlay host, and
    // these are bare player commands with nothing private in them.
    try { this.frame.contentWindow?.postMessage(JSON.stringify(msg), '*'); } catch { /* frame gone */ }
  }

  private onMessage = (e: MessageEvent) => {
    if (e.source !== this.frame.contentWindow) return;
    let d: Msg | null = null;
    try { d = typeof e.data === 'string' ? JSON.parse(e.data) : e.data; } catch { return; }
    if (!d || typeof d !== 'object') return;
    if (d.event === 'PLAYER_READY') { this.ready = true; return; }
    // postMessage keeps order, so anything after SEEK_DONE is post-jump.
    if (d.event === 'SEEK_DONE') { this.seekTarget = null; return; }
    const t = d.event === 'CURRENT_TIME' || d.event === 'time' ? d.time
      : d.type === 'watching-log' ? d.currentTime : undefined;
    if (typeof t !== 'number' || !Number.isFinite(t)) return;
    this.sample(t, typeof d.duration === 'number' ? d.duration : 0);
  };

  private sample(t: number, dur: number) {
    const now = Date.now();
    if (dur > 0) this.dur = dur;
    this.ready = true;
    if (this.seekTarget !== null) {
      // Reports from before our jump landed would look like a jump back.
      if (now - this.seekAt < SEEK_SETTLE_MS) return;
      this.seekTarget = null;
    }
    const prevT = this.time;
    const prevAt = this.at;
    const moved = t - prevT;
    const elapsed = (now - prevAt) / 1000;
    if (prevAt && moved > 0.05 && moved < elapsed * 2 + 0.5) {
      this.progressAt = now;
      this.blindPlays = 0;
      // A report sent just before our pause landed still shows movement.
      if (!(this.toggledTo === 'pause' && this.coolingDown())) this.playingGuess = true;
    }
    this.time = t;
    this.at = now;
    for (const fn of this.listeners) fn();
  }
}
