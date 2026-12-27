'use client';

import { strings } from '@/lib/strings';
import { useRouter } from 'next/navigation';
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import VideoPlayer, { type PlayerHandle, type TimeRange, type UserControl } from './VideoPlayer';
import { useWatchParty } from '@/components/party/useWatchParty';
import { usePartyFollower } from '@/components/party/usePartyFollower';
import PartyOverlay from '@/components/party/PartyOverlay';
import PartyPanel from '@/components/party/PartyPanel';
import MalStatusPanel from '@/components/anime/MalStatusPanel';
import { MegaplayBridge } from '@/components/party/megaplayBridge';
import { VidriftBridge } from '@/components/party/vidriftBridge';
import { reportSource } from '@/lib/source-report';
import { NEVER_SHIELD, SHIELD_SANDBOX, setShield, shieldOn, useShieldPrefs } from '@/lib/embed-shield';
import type { PartySource } from '@/lib/party';

// 'iframe' is MegaPlay's own embed player, rendered directly rather than
// passed through VideoPlayer (which only knows hls/mp4 direct streams).
type StreamType = 'hls' | 'mp4' | 'iframe';
function parseStreamType(raw: unknown): StreamType {
  return raw === 'mp4' ? 'mp4' : raw === 'iframe' ? 'iframe' : 'hls';
}

type Translation = {
  id: number;
  title?: string;
  name?: string;
  type: 'voice' | 'subtitles' | string;
};

type SkipRange = TimeRange & { /** Length of the file AniSkip's times came from. */ len?: number };
type SkipTimes = {
  intro: SkipRange | null;
  outro: SkipRange | null;
};

/** Dub longer than the reference by at most this → treat the extra as a studio intro. */
const MAX_STUDIO_INTRO_S = 30;

// Some RU voice teams put their own studio intro in front of the episode, so
// everything after it is later by exactly that much — and the stream is
// longer by that much than the file AniSkip's times came from. Shift by the
// difference. Only when the stream is the longer one: if the reference file
// is longer, nobody knows where its extra time sits, so leave it alone.
function alignToStream(r: SkipRange | null, streamLen: number | null): TimeRange | null {
  if (!r) return null;
  if (!streamLen || !r.len) return { start: r.start, end: r.end };
  const extra = streamLen - r.len;
  if (extra <= 1 || extra > MAX_STUDIO_INTRO_S) return { start: r.start, end: r.end };
  return { start: r.start + extra, end: Math.min(streamLen, r.end + extra) };
}

type VideoSettings = {
  autoSkipIntro: boolean;
  autoSkipOutro: boolean;
  autoNextEp: boolean;
  speed: number;
};

type Props = {
  animeId: number;
  malId: number | null;
  currentEp: number;
  hasNextEpisode: boolean;
  animeTitle: string;
  coverImage: string;
  genres: string[];
  /** Rendered between the player and the source panel (title row, prev/next). */
  belowPlayer?: React.ReactNode;
  /** Watch party room id from `?party=`, if joining/hosting one. */
  partyId?: string | null;
  /** Saved position (seconds) to resume this episode from, if unfinished. */
  resumeAt?: number | null;
  /** The series' episode count (for MAL auto-sync: last one = completed). */
  totalEpisodes?: number | null;
  /** Episodes finished (85 %+) here — for the MAL / status block. */
  watchedHere?: number;
  /** The viewer has a linked MyAnimeList account → show its status block beside the servers. */
  malConnected?: boolean;
  /** Shown on the player's "next episode" card. */
  nextEpisode?: { label: string; title: string | null; image: string | null } | null;
};

const W = strings.watch;
const VOICES_SHOWN = 6;

const SPINNER = (
  <svg className="w-3 h-3 animate-spin" fill="none" viewBox="0 0 24 24">
    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"/>
    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8z"/>
  </svg>
);

const SPINNER_LG = (
  <svg className="w-8 h-8 animate-spin text-[var(--primary)]" fill="none" viewBox="0 0 24 24">
    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"/>
    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8z"/>
  </svg>
);

// Anivexa's full provider roster (see docs at lvrcdn2.rewcrew.lv/docs).
// Which of these actually get probed per sub/dub is decided dynamically
// from the anivaAvailability episode listing below, not statically here.
const ANIVA_PROVIDERS: { slug: string; label: string }[] = [
  { slug: 'reanime', label: 'Reanime' },
  { slug: 'senshi', label: 'Senshi' },
  { slug: 'kaa', label: 'KickAssAnime' },
  { slug: 'anidbapp', label: 'AniDBApp' },
  { slug: 'anikoto', label: 'Anikoto' },
  { slug: 'anibd', label: 'AniBD' },
  { slug: 'animedunya', label: 'AnimeDunya' },
  { slug: 'anineko', label: 'AniNeko' },
  { slug: 'animegg', label: 'AnimeGG' },
  { slug: 'mkissa', label: 'MKissa' },
  { slug: 'anizone', label: 'AniZone' },
  { slug: '2dhive', label: '2DHive' },
  { slug: 'animenosub', label: 'AnimeNoSub' },
];

type EnCombo =
  | { source: '4animo'; server: 'hd-1' | 'sd-1'; lang: 'dub' | 'sub'; label: string }
  | { source: 'miruro'; provider: 'kiwi' | 'ally' | 'bonk' | 'pewe'; lang: 'sub' | 'dub'; label: string }
  | { source: 'aniva'; provider: string; lang: 'sub' | 'dub'; label: string }
  | { source: 'megaplay'; lang: 'sub' | 'dub'; label: string }
  | { source: 'embed'; provider: string; lang: 'sub' | 'dub'; label: string };

function comboKey(c: EnCombo): string {
  if (c.source === '4animo') return `${c.server}-${c.lang}`;
  if (c.source === 'miruro') return `miruro-${c.provider}-${c.lang}`;
  if (c.source === 'megaplay') return `megaplay-${c.lang}`;
  if (c.source === 'embed') return `embed-${c.provider}-${c.lang}`;
  return `aniva-${c.provider}-${c.lang}`;
}

function comboUrl(c: EnCombo, animeId: number, ep: number): string {
  if (c.source === '4animo') return `/api/4animo?anilist_id=${animeId}&ep=${ep}&server=${c.server}&lang=${c.lang}`;
  if (c.source === 'miruro') return `/api/miruro?anilist_id=${animeId}&ep=${ep}&lang=${c.lang}&provider=${c.provider}`;
  if (c.source === 'megaplay') return `/api/megaplay?anilist_id=${animeId}&ep=${ep}&lang=${c.lang}`;
  if (c.source === 'embed') return `/api/embed?anilist_id=${animeId}&ep=${ep}&lang=${c.lang}&provider=${c.provider}`;
  return `/api/aniva?anilist_id=${animeId}&ep=${ep}&lang=${c.lang}&provider=${c.provider}`;
}

// 4animo dropped from the active list (unreliable/slow) — route still
// exists if we want it back later. "kiwi" (animepahe) ships HEVC, which
// Chrome/Firefox can't decode via MSE, so "ally" (allanime) is primary.
// "bonk" added as a fallback since ally's "Uni" HLS link has been observed
// dead-on-arrival (410 from origin) for some episodes while bonk still
// works — both probed in parallel, whichever resolves first wins. Same
// pair for dub — both providers carry dub tracks too. "pewe" (anidb.app)
// added sub-only — verified working for at least some episodes, but its
// dub path 404s straight from Miruro's own backend, not just "no dub for
// this show", so there's no evidence a dub combo would ever resolve.
const MIRURO_COMBOS: EnCombo[] = [
  { source: 'miruro', provider: 'ally', lang: 'sub', label: 'A1' },
  { source: 'miruro', provider: 'bonk', lang: 'sub', label: 'A2' },
  { source: 'miruro', provider: 'pewe', lang: 'sub', label: 'A3' },
  { source: 'miruro', provider: 'ally', lang: 'dub', label: 'A1' },
  { source: 'miruro', provider: 'bonk', lang: 'dub', label: 'A2' },
];

// MegaPlay's own embed player (see /api/megaplay) — used as an iframe, not
// a direct stream, since their source URLs are MegaCloud-encrypted and
// decrypting them ourselves isn't something we're doing (see that route's
// comment). Not every anime/episode is mapped to an AniList id on their
// end yet, so this is probed the same as everything else and just doesn't
// show up when it isn't.
const MEGAPLAY_COMBOS: EnCombo[] = [
  { source: 'megaplay', lang: 'sub', label: 'MP' },
  { source: 'megaplay', lang: 'dub', label: 'MP' },
];

// More third-party embed players (see /api/embed): last-resort iframes —
// their own player and ads, no skip times, can't be synced in a party — so
// they're never auto-picked while any direct stream works. Vidnest knows
// anime by AniList id; the rest go by TMDB id + season/episode.
const EMBED_COMBOS: EnCombo[] = [
  // VidRift first: AniList-addressed, and the only embed a party can sync.
  { source: 'embed', provider: 'vidrift', lang: 'sub', label: 'VidRift' },
  { source: 'embed', provider: 'vidnest', lang: 'sub', label: 'VidNest' },
  { source: 'embed', provider: 'vidsrc', lang: 'sub', label: 'VidSrc' },
  { source: 'embed', provider: 'vidfast', lang: 'sub', label: 'VidFast' },
  { source: 'embed', provider: 'vidrift', lang: 'dub', label: 'VidRift' },
  { source: 'embed', provider: 'vidnest', lang: 'dub', label: 'VidNest' },
];
/** Iframe players we can drive (MegaPlay, VidRift) — preferred over the rest in a party. */
const isSyncableKey = (key: string) => key.startsWith('megaplay') || key.startsWith('embed-vidrift');

// Full superset used only to rank fallback order on a fatal stream error —
// actual combo availability (which aniva providers even show up) is decided
// per-anime/episode from Anivexa's own episode listing, not this list.
const EN_PREFERRED_ORDER = [
  'miruro-ally-sub', 'miruro-bonk-sub', 'miruro-pewe-sub', 'megaplay-sub',
  ...ANIVA_PROVIDERS.map(p => `aniva-${p.slug}-sub`),
  ...EMBED_COMBOS.filter(c => c.lang === 'sub').map(comboKey),
  'miruro-ally-dub', 'miruro-bonk-dub', 'megaplay-dub',
  ...ANIVA_PROVIDERS.map(p => `aniva-${p.slug}-dub`),
  ...EMBED_COMBOS.filter(c => c.lang === 'dub').map(comboKey),
];
const enOrder = (key: string) => {
  const i = EN_PREFERRED_ORDER.indexOf(key);
  return i < 0 ? Number.MAX_SAFE_INTEGER : i;
};

type AnivaAvailability = Record<string, { sub: number[]; dub: number[] }>;

// Remembers whichever EN combo the viewer actually ended up watching (auto-
// picked or manually chosen) so the next episode keeps using the same
// provider instead of whatever happens to answer fastest.
const PREFERRED_COMBO_STORAGE_KEY = 'aniva:preferredEnCombo';

function loadPreferredComboKey(): string | null {
  if (typeof window === 'undefined') return null;
  try { return localStorage.getItem(PREFERRED_COMBO_STORAGE_KEY); } catch { return null; }
}

function savePreferredComboKey(key: string) {
  if (typeof window === 'undefined') return;
  try { localStorage.setItem(PREFERRED_COMBO_STORAGE_KEY, key); } catch { /* ignore */ }
}

// RU voice team the viewer picked, remembered per anime, so every episode
// starts with the same team instead of whichever is listed first.
const voiceKey = (animeId: number) => `kodik:voice:${animeId}`;
function loadPreferredVoice(animeId: number): number | null {
  if (typeof window === 'undefined') return null;
  try { const v = localStorage.getItem(voiceKey(animeId)); return v ? Number(v) : null; } catch { return null; }
}
function savePreferredVoice(animeId: number, tid: number) {
  if (typeof window === 'undefined') return;
  try { localStorage.setItem(voiceKey(animeId), String(tid)); } catch { /* ignore */ }
}
/** How many teams to try before giving up when the preferred one lacks this episode. */
const VOICE_FALLBACK_TRIES = 6;

export default function WatchClient({ animeId, malId, currentEp, hasNextEpisode, animeTitle, coverImage, genres, belowPlayer, partyId = null, resumeAt = null, nextEpisode = null, totalEpisodes = null, watchedHere = 0, malConnected = false }: Props) {
  const [showAllVoices, setShowAllVoices] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const autoLoadSeq = useRef(0);
  const router = useRouter();

  // ── Watch party ──────────────────────────────────────────────────────────
  // partyMode: the URL says we're in a room. partyLive: the room still exists.
  // Guests ("locked") follow the host's episode, source and playhead; the
  // host's own player follows the room too, so waits apply to everyone.
  const party = useWatchParty(partyId);
  const partyMode = !!partyId;
  const partyLive = partyMode && party.status !== 'closed' && party.status !== 'missing';
  const isHost = partyLive && party.isHost;
  const locked = partyLive && !party.isHost;
  const isGuest = locked && !!party.state;
  const partyQS = partyLive ? `&party=${encodeURIComponent(partyId!)}` : '';
  const hostSource = isGuest ? party.state!.source : null;
  const hostTid = hostSource?.lang === 'ru' ? hostSource.tid : null;
  const hostKey = hostSource?.lang === 'en' ? hostSource.key : null;
  const playerRef = useRef<PlayerHandle | null>(null);
  const forcedTidRef = useRef<number | null>(null);
  const appliedTidRef = useRef<string | null>(null);
  const appliedKeyRef = useRef<string | null>(null);
  const navTargetRef = useRef<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  useEffect(() => { forcedTidRef.current = hostTid; }, [hostTid]);

  const [lang, setLang] = useState<'ru' | 'en'>('ru');
  const [prefsLoaded, setPrefsLoaded] = useState(false);
  const [initialVideoSettings, setInitialVideoSettings] = useState<Partial<VideoSettings>>({});

  // RU state
  const [translations, setTranslations] = useState<Translation[]>([]);
  const [selectedTid, setSelectedTid] = useState<number | null>(null);
  const [streamUrl, setStreamUrl] = useState<string | null>(null);
  // Keyed by episode so the previous episode's times never show on this one.
  const [skipData, setSkipData] = useState<SkipTimes & { key: string }>({ key: '', intro: null, outro: null });
  /** Length (whole seconds) of the stream playing now — sent to AniSkip, used to align. */
  const [streamLen, setStreamLen] = useState<number | null>(null);
  // Source health: the stream on screen really started (its metadata loaded).
  const playingSourceRef = useRef<string | null>(null);
  const reportedPlayRef = useRef<string | null>(null);
  const handleDuration = useCallback((d: number) => {
    const src = playingSourceRef.current;
    if (src && reportedPlayRef.current !== src) { reportedPlayRef.current = src; reportSource(src.split('|')[0], 'play', true); }
    const r = Math.round(d);
    setStreamLen(prev => (prev !== null && Math.abs(prev - r) < 1 ? prev : r));
  }, []);
  // What's on screen, as "<source>|<url>" (see handleDuration).
  useEffect(() => {
    const url = lang === 'ru' ? streamUrl : enStreamUrl;
    const name = lang === 'ru' ? 'kodik' : activeKey;
    playingSourceRef.current = url && name ? `${name}|${url}` : null;
  });

  const [loadingTranslations, setLoadingTranslations] = useState(false);
  const [loadingStream, setLoadingStream] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // EN state
  const [enProbing, setEnProbing] = useState(false);
  const [enAvailable, setEnAvailable] = useState<Set<string>>(new Set());
  const [enStreamUrl, setEnStreamUrl] = useState<string | null>(null);
  const [enStreamType, setEnStreamType] = useState<StreamType>('hls');
  const [enSubtitleUrl, setEnSubtitleUrl] = useState<string | null>(null);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [loadingEn, setLoadingEn] = useState(false);
  const [enError, setEnError] = useState<string | null>(null);
  const enCacheRef = useRef<Record<string, { streamUrl: string; subtitleUrl: string | null; streamType: StreamType }>>({});
  const enFailedRef = useRef<Set<string>>(new Set());
  const enAvailableRef = useRef<Set<string>>(new Set());
  const enProbedKeysRef = useRef<Set<string>>(new Set());
  const enWinnerPickedRef = useRef(false);
  const enExpectedPassesRef = useRef(1);
  const enCompletedPassesRef = useRef(0);
  const enFallbackRef = useRef<Awaited<ReturnType<typeof probeCombo>> | null>(null);
  const enDubResultsRef = useRef<Awaited<ReturnType<typeof probeCombo>>[]>([]);
  const enUnsyncedResultsRef = useRef<Awaited<ReturnType<typeof probeCombo>>[]>([]);
  const enEmbedResultsRef = useRef<Awaited<ReturnType<typeof probeCombo>>[]>([]);
  const partyModeRef = useRef(!!partyId);
  useEffect(() => { partyModeRef.current = !!partyId; }, [partyId]);
  const preferredComboKeyRef = useRef<string | null>(loadPreferredComboKey());
  const [anivaAvailability, setAnivaAvailability] = useState<AnivaAvailability | null>(null);

  // Progress tracking
  const lastSaveRef = useRef(0);
  const watchedFiredRef = useRef(false);
  const latestProgressRef = useRef<{ currentTime: number; duration: number } | null>(null);
  // Seconds actually played and not yet reported (rides along with progress saves).
  const playedRef = useRef(0);
  const handlePlayed = useCallback((s: number) => { playedRef.current += s; }, []);
  const takePlayed = useCallback(() => {
    const whole = Math.floor(playedRef.current);
    playedRef.current -= whole;
    return whole;
  }, []);

  // Load preferences on mount
  useEffect(() => {
    fetch('/api/user/preferences')
      .then(r => r.json())
      .then(prefs => {
        if (prefs.language) setLang(prefs.language);
        setInitialVideoSettings({
          autoSkipIntro: prefs.autoSkip ?? true,
          autoSkipOutro: prefs.autoSkip ?? true,
          autoNextEp: prefs.autoPlay ?? true,
        });
      })
      .catch(() => {})
      .finally(() => setPrefsLoaded(true));
  }, []);

  // Reset progress refs when episode changes
  useEffect(() => {
    watchedFiredRef.current = false;
    lastSaveRef.current = 0;
  }, [currentEp]);

  // Which aniva providers actually have sub/dub for which episode numbers —
  // fetched once per anime (not per episode, not per tab switch) so combo
  // availability and EN-tab probing can start immediately in the
  // background instead of waiting for the user to click the EN tab.
  useEffect(() => {
    let cancelled = false;
    fetch(`/api/aniva/episodes?anilist_id=${animeId}`)
      .then(r => r.json())
      .then(data => { if (!cancelled) setAnivaAvailability(data?.error ? {} : data); })
      .catch(() => { if (!cancelled) setAnivaAvailability({}); });
    return () => { cancelled = true; };
  }, [animeId]);

  // Combos actually worth probing for the current episode: Miruro's fixed
  // pair plus whichever aniva providers' episode listing says has this
  // episode number. Providers that report zero dub episodes (e.g.
  // AnimeDunya, which still answers a "dub" stream request with its JP sub
  // track relabeled) never get a dub combo generated in the first place.
  const enCombos = useMemo<EnCombo[]>(() => {
    // MegaPlay stays listed in a party too, but only as a last resort: it's
    // a foreign iframe we can't drive, so it can't be synced (see below).
    const combos: EnCombo[] = [...MIRURO_COMBOS, ...MEGAPLAY_COMBOS, ...EMBED_COMBOS];
    if (anivaAvailability) {
      for (const p of ANIVA_PROVIDERS) {
        const avail = anivaAvailability[p.slug];
        if (!avail) continue;
        if (avail.sub.includes(currentEp)) combos.push({ source: 'aniva', provider: p.slug, lang: 'sub', label: p.label });
        if (avail.dub.includes(currentEp)) combos.push({ source: 'aniva', provider: p.slug, lang: 'dub', label: p.label });
      }
    }
    return combos;
  }, [anivaAvailability, currentEp]);

  const enComboByKey = useMemo(() => new Map(enCombos.map(c => [comboKey(c), c])), [enCombos]);

  const buildProgressPayload = useCallback((currentTime: number, duration: number) => ({
    anime_id: animeId,
    anime_title: animeTitle,
    cover_image: coverImage,
    episode: currentEp,
    watched_seconds: Math.floor(currentTime),
    duration_seconds: Math.floor(duration),
    genres,
    mal_id: malId,
    total_episodes: totalEpisodes,
  }), [animeId, animeTitle, coverImage, currentEp, genres, malId, totalEpisodes]);

  // Exact playhead for this episode, so a source/voice/language switch (a new
  // stream, maybe a new player) continues from it instead of from 0:00.
  const positionRef = useRef<{ key: string; t: number; d: number } | null>(null);
  const episodeKey = `${animeId}:${currentEp}`;
  const getStartAt = useCallback((): number | null => {
    if (partyId) return null; // in a party the room decides where we are
    const p = positionRef.current?.key === episodeKey ? positionRef.current : null;
    if (p) return p.t >= 5 && !(p.d > 0 && p.t / p.d >= 0.9) ? p.t : null;
    // From the saved progress: back up a few seconds for context.
    return resumeAt !== null ? Math.max(0, resumeAt - 3) : null;
  }, [partyId, episodeKey, resumeAt]);
  const getStartAtRef = useRef(getStartAt);
  useEffect(() => { getStartAtRef.current = getStartAt; }, [getStartAt]);

  // Save progress callback
  const handlePositionLeave = useCallback((key: string, t: number, d: number) => {
    positionRef.current = { key, t, d };
  }, []);

  const handleProgress = useCallback((currentTime: number, duration: number) => {
    if (!duration || duration < 10) return;
    latestProgressRef.current = { currentTime, duration };
    const ratio = currentTime / duration;
    const now = Date.now();
    if (ratio >= 0.85 && !watchedFiredRef.current) {
      watchedFiredRef.current = true;
      window.dispatchEvent(new CustomEvent('episode-watched', {
        detail: { animeId, episode: currentEp },
      }));
    }
    if (now - lastSaveRef.current < 28000 && ratio < 0.95) return;
    lastSaveRef.current = now;
    fetch('/api/user/progress', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...buildProgressPayload(currentTime, duration), played_seconds: takePlayed() }),
    }).catch(() => {});
  }, [animeId, currentEp, buildProgressPayload, takePlayed]);

  // The periodic save above only fires every ~28s, so switching episodes,
  // navigating away in-app, or closing/backgrounding the tab mid-playback
  // could silently drop up to 28s of progress. Flush the latest known
  // position immediately on all of those. sendBeacon (not fetch) for the
  // tab-hide/unload cases since the browser can cancel an in-flight fetch
  // once the page starts unloading, but is guaranteed to send a beacon.
  useEffect(() => {
    function flush() {
      const p = latestProgressRef.current;
      if (!p) return;
      const payload = { ...buildProgressPayload(p.currentTime, p.duration), played_seconds: takePlayed() };
      const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
      if (!navigator.sendBeacon('/api/user/progress', blob)) {
        fetch('/api/user/progress', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          keepalive: true,
        }).catch(() => {});
      }
    }

    function onVisibilityChange() {
      if (document.visibilityState === 'hidden') flush();
    }

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', flush);

    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', flush);
      flush();
    };
  }, [buildProgressPayload, takePlayed]);

  // Save language preference when it changes
  const langRef = useRef(lang);
  useEffect(() => {
    if (!prefsLoaded) return;
    if (lang === langRef.current) return;
    langRef.current = lang;
    if (isGuest) return; // following the host, not a choice of ours
    fetch('/api/user/preferences', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ language: lang }),
    }).catch(() => {});
  }, [lang, prefsLoaded, isGuest]);

  // Save video settings when they change
  const handleSettingsChange = useCallback((s: VideoSettings) => {
    if (!prefsLoaded) return;
    fetch('/api/user/preferences', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        autoSkip: s.autoSkipIntro || s.autoSkipOutro,
        autoPlay: s.autoNextEp,
      }),
    }).catch(() => {});
  }, [prefsLoaded]);

  async function probeCombo(combo: EnCombo, animeId: number, currentEp: number) {
    const started = performance.now();
    try {
      const res = await fetch(comboUrl(combo, animeId, currentEp));
      const data = await res.json();
      reportSource(comboKey(combo), 'probe', !!data.streamUrl, performance.now() - started);
      return {
        key: comboKey(combo),
        streamUrl: data.streamUrl as string | null,
        subtitleUrl: data.subtitleUrl as string | null,
        streamType: parseStreamType(data.streamType),
      };
    } catch {
      reportSource(comboKey(combo), 'probe', false, performance.now() - started);
      return { key: comboKey(combo), streamUrl: null, subtitleUrl: null, streamType: 'hls' as const };
    }
  }

  // Race every combo in parallel — whichever resolves first with a working
  // stream wins and starts playing immediately. The rest keep resolving in
  // the background just to populate fallback buttons. Dub never wins that
  // race though — sub is the expected default for the EN tab, so a dub
  // result only becomes the initial pick if no sub combo comes back at all.
  //
  // The one exception: if we remember a provider the viewer was actually
  // watching before (see PREFERRED_COMBO_STORAGE_KEY), nothing else is
  // allowed to auto-win while that preference is still unresolved — instead
  // candidates queue up as a fallback, and only get committed once we're
  // sure the preferred provider isn't coming through this episode. Otherwise
  // switching episodes would randomly bounce between providers depending on
  // whichever happens to answer fastest.
  //
  // Probing happens in two passes — Miruro immediately, aniva's roster once
  // its episode listing arrives (`reset` tells this call whether it's
  // starting a fresh episode or merging into an already-running probe). A
  // preference can live in either pass, so "is the preferred provider ever
  // coming" can't be answered until BOTH passes have finished — tracked via
  // enExpectedPassesRef/enCompletedPassesRef so the fallback in one pass
  // never fires before the other pass got its shot at the real preference.
  const probeEnStreams = useCallback(async (combos: EnCombo[], reset: boolean) => {
    if (reset) {
      setEnProbing(true);
      setEnStreamUrl(null);
      setActiveKey(null);
      setEnAvailable(new Set());
      setEnError(null);
      enCacheRef.current = {};
      enFailedRef.current = new Set();
      enAvailableRef.current = new Set();
      enProbedKeysRef.current = new Set();
      enWinnerPickedRef.current = false;
      enExpectedPassesRef.current = 2;
      enCompletedPassesRef.current = 0;
      enFallbackRef.current = null;
      enDubResultsRef.current = [];
      enUnsyncedResultsRef.current = [];
      enEmbedResultsRef.current = [];
    }

    function commitWinner(result: Awaited<ReturnType<typeof probeCombo>>) {
      enWinnerPickedRef.current = true;
      setActiveKey(result.key);
      setEnStreamUrl(result.streamUrl);
      setEnStreamType(result.streamType);
      setEnSubtitleUrl(result.subtitleUrl);
      setEnProbing(false);
      // A last-resort embed isn't a preference — next episode should try the
      // direct streams again. (Picking one by hand still remembers it.)
      if (result.key.startsWith('embed')) return;
      preferredComboKeyRef.current = result.key;
      savePreferredComboKey(result.key);
    }

    function recordAvailable(result: Awaited<ReturnType<typeof probeCombo>>) {
      enAvailableRef.current.add(result.key);
      enCacheRef.current[result.key] = { streamUrl: result.streamUrl as string, subtitleUrl: result.subtitleUrl, streamType: result.streamType };
      setEnAvailable(new Set(enAvailableRef.current));
    }

    // Called once this pass has fully settled. Only actually decides
    // anything once every expected pass has reported in.
    function finishPass() {
      enCompletedPassesRef.current += 1;
      if (enWinnerPickedRef.current) return;
      if (enCompletedPassesRef.current < enExpectedPassesRef.current) return;
      if (enFallbackRef.current) { commitWinner(enFallbackRef.current); return; }
      // Nothing direct in sub: an embed's sub beats a direct dub (sub is the
      // tab's default); then direct dub, embed dub, and party-unsyncables.
      const embeds = [...enEmbedResultsRef.current].sort((a, b) => enOrder(a.key) - enOrder(b.key));
      const embedSub = embeds.find(r => r.key.endsWith('-sub'));
      if (embedSub) { commitWinner(embedSub); return; }
      if (enDubResultsRef.current[0]) { commitWinner(enDubResultsRef.current[0]); return; }
      if (embeds[0]) { commitWinner(embeds[0]); return; }
      const unsynced = [...enUnsyncedResultsRef.current].sort((a, b) =>
        Number(!isSyncableKey(a.key)) - Number(!isSyncableKey(b.key)) || enOrder(a.key) - enOrder(b.key));
      if (unsynced[0]) { commitWinner(unsynced[0]); return; }
      setEnError(W.errNoSource);
      setEnProbing(false);
    }

    const toProbe = combos.filter(c => !enProbedKeysRef.current.has(comboKey(c)));
    if (!toProbe.length) { finishPass(); return; }
    toProbe.forEach(c => enProbedKeysRef.current.add(comboKey(c)));

    // In a party a remembered iframe preference doesn't count — it can't sync.
    const inParty = partyModeRef.current;
    const rememberedKey = preferredComboKeyRef.current;
    const preferredKey = inParty && (rememberedKey?.startsWith('megaplay') || rememberedKey?.startsWith('embed')) ? null : rememberedKey;
    const preferredCombo = preferredKey ? toProbe.find(c => comboKey(c) === preferredKey) : undefined;
    const others = preferredCombo ? toProbe.filter(c => c !== preferredCombo) : toProbe;

    const preferredPromise = preferredCombo
      ? probeCombo(preferredCombo, animeId, currentEp).then(result => {
          if (!result.streamUrl) return result;
          recordAvailable(result);
          if (!enWinnerPickedRef.current) commitWinner(result);
          return result;
        })
      : null;

    await Promise.all(
      others.map(async combo => {
        const result = await probeCombo(combo, animeId, currentEp);
        if (!result.streamUrl) return;
        recordAvailable(result);

        // Embeds never win the race (see EMBED_COMBOS); in a party, iframes
        // queue behind everything that can be synced.
        if (inParty && (combo.source === 'megaplay' || combo.source === 'embed')) {
          enUnsyncedResultsRef.current.push(result);
          return;
        }
        if (combo.source === 'embed') {
          enEmbedResultsRef.current.push(result);
          return;
        }

        if (combo.lang === 'dub') {
          enDubResultsRef.current.push(result);
          return;
        }

        // No remembered preference anywhere in play — plain fastest-wins.
        if (!preferredKey && !enWinnerPickedRef.current) {
          commitWinner(result);
          return;
        }

        if (!enFallbackRef.current) enFallbackRef.current = result;
      })
    );

    if (preferredPromise) await preferredPromise;

    finishPass();
  }, [animeId, currentEp]);

  // Miruro's fixed pair and MegaPlay both need no upstream episode-list
  // lookup, so probe them immediately on every episode/anime change — no
  // reason to make them wait on aniva's episode listing (which can take a
  // few seconds on a cold cache) before showing anything.
  // A guest's "preferred" provider is whatever the host is using.
  useEffect(() => {
    if (hostKey) preferredComboKeyRef.current = hostKey;
  }, [hostKey]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- starts network probes; resets their loading state first
    probeEnStreams([...MIRURO_COMBOS, ...MEGAPLAY_COMBOS, ...EMBED_COMBOS], true);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [animeId, currentEp]);

  // Once aniva's episode listing is in (immediately from cache on repeat
  // visits, ~a few seconds on a cold one), merge its combos into whatever
  // Miruro already resolved instead of restarting the whole probe. Always
  // called (even with zero aniva combos this episode) so the pass-counter
  // in probeEnStreams reliably reaches its expected count and can finalize.
  useEffect(() => {
    if (!anivaAvailability) return;
    const anivaCombos = enCombos.filter(c => c.source === 'aniva');
    // eslint-disable-next-line react-hooks/set-state-in-effect -- starts network probes for the aniva roster
    probeEnStreams(anivaCombos, false);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anivaAvailability, currentEp]);

  // Select an EN stream (use cache if available). A manual pick is the
  // clearest signal of intent there is, so it becomes the remembered
  // provider immediately — next episode starts from this one.
  const selectEnStream = useCallback(async (combo: EnCombo) => {
    const key = comboKey(combo);
    if (activeKey === key) return;
    setActiveKey(key);
    preferredComboKeyRef.current = key;
    savePreferredComboKey(key);
    const cached = enCacheRef.current[key];
    if (cached) { setEnStreamUrl(cached.streamUrl); setEnStreamType(cached.streamType); setEnSubtitleUrl(cached.subtitleUrl); return; }
    const prevKey = activeKey;
    setLoadingEn(true);
    setEnStreamUrl(null);
    setEnSubtitleUrl(null);
    let ok = false;
    try {
      const res = await fetch(comboUrl(combo, animeId, currentEp));
      const data = await res.json();
      if (data.streamUrl) {
        ok = true;
        const streamType = parseStreamType(data.streamType);
        enCacheRef.current[key] = { streamUrl: data.streamUrl, subtitleUrl: data.subtitleUrl ?? null, streamType };
        setEnStreamUrl(data.streamUrl);
        setEnStreamType(streamType);
        setEnSubtitleUrl(data.subtitleUrl ?? null);
      }
    } catch { /* handled below */ } finally {
      setLoadingEn(false);
    }
    // That source has nothing for us — go back to what was playing rather
    // than leave an empty player.
    const prev = !ok && prevKey ? enCacheRef.current[prevKey] : undefined;
    if (prev) {
      setActiveKey(prevKey);
      setEnStreamUrl(prev.streamUrl);
      setEnStreamType(prev.streamType);
      setEnSubtitleUrl(prev.subtitleUrl);
    }
  }, [activeKey, animeId, currentEp]);

  // Stream failed to load after retries (dead server/CDN) — try the next
  // available combo automatically instead of leaving a dead player up.
  // Scoped to the current combo's lang so a failed dub never silently
  // falls back to a sub stream (or vice versa). Deliberately doesn't touch
  // the remembered preference — this is a one-off resilience fallback, not
  // a provider switch the viewer chose, so the next episode still gives
  // the preferred provider another chance instead of drifting away from it
  // over a single bad request.
  const handleEnFatalError = useCallback(() => {
    if (!activeKey) return;
    reportSource(activeKey, 'play', false);
    const activeLang = enComboByKey.get(activeKey)?.lang;
    enFailedRef.current.add(activeKey);

    const nextKey = EN_PREFERRED_ORDER.find(k =>
      enComboByKey.get(k)?.lang === activeLang && enAvailable.has(k) && !enFailedRef.current.has(k)
    );
    const nextCombo = nextKey ? enComboByKey.get(nextKey) : undefined;

    if (!nextCombo || !nextKey) {
      setActiveKey(null);
      setEnStreamUrl(null);
      setEnSubtitleUrl(null);
      setEnError(W.errAllFailed);
      return;
    }

    setActiveKey(nextKey);

    const cached = enCacheRef.current[nextKey];
    if (cached) {
      setEnStreamUrl(cached.streamUrl);
      setEnStreamType(cached.streamType);
      setEnSubtitleUrl(cached.subtitleUrl);
      return;
    }

    setLoadingEn(true);
    setEnStreamUrl(null);
    setEnSubtitleUrl(null);
    fetch(comboUrl(nextCombo, animeId, currentEp))
      .then(r => r.json())
      .then(data => {
        if (data.streamUrl) {
          const streamType = parseStreamType(data.streamType);
          enCacheRef.current[nextKey] = { streamUrl: data.streamUrl, subtitleUrl: data.subtitleUrl ?? null, streamType };
          setEnStreamUrl(data.streamUrl);
          setEnStreamType(streamType);
          setEnSubtitleUrl(data.subtitleUrl ?? null);
        }
      })
      .catch(() => {})
      .finally(() => setLoadingEn(false));
  }, [activeKey, animeId, currentEp, enAvailable, enComboByKey]);

  // Picks the remembered team for this anime (else the first voice track) and,
  // if it doesn't have this episode, walks the other teams in list order —
  // voices before subtitles — telling the viewer which one it switched to.
  // The remembered choice itself is left alone so the next episode tries it again.
  async function autoLoadStream(list: Translation[]) {
    if (!malId) return;
    const seq = ++autoLoadSeq.current;
    const savedTid = forcedTidRef.current ?? loadPreferredVoice(animeId);
    const preferred = list.find(t => t.id === savedTid) ?? list.find(t => t.type === 'voice') ?? list[0];
    const order = [preferred, ...list.filter(t => t.type === 'voice'), ...list.filter(t => t.type !== 'voice')]
      .filter((t, i, arr) => arr.findIndex(x => x.id === t.id) === i)
      .slice(0, VOICE_FALLBACK_TRIES);

    setLoadingStream(true);
    setStreamUrl(null);
    setError(null);
    for (const t of order) {
      setSelectedTid(t.id);
      let url: string | null = null;
      const started = performance.now();
      try {
        const res = await fetch(`/api/kodik?action=stream&mal_id=${malId}&ep=${currentEp}&tid=${t.id}`);
        const data = await res.json();
        url = data.streamUrl ?? null;
      } catch { /* try the next team */ }
      reportSource('kodik', 'probe', !!url, performance.now() - started);
      if (seq !== autoLoadSeq.current) return; // episode/lang changed meanwhile
      if (url) {
        setStreamUrl(url);
        setLoadingStream(false);
        if (t.id !== preferred.id && savedTid != null) {
          setNotice(W.voiceFallback(translationLabel(preferred), translationLabel(t), currentEp));
        }
        return;
      }
    }
    setError(W.errNoStream);
    setLoadingStream(false);
  }

  function pickTranslation(t: Translation) {
    autoLoadSeq.current++; // cancel any running auto-pick
    savePreferredVoice(animeId, t.id);
    setNotice(null);
    loadStream(t.id);
  }

  // RU: load translations on malId/lang change
  useEffect(() => {
    if (!malId || lang !== 'ru') return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetch on anime/language change; resets loading state first
    setLoadingTranslations(true);
    setTranslations([]);
    setSelectedTid(null);
    setStreamUrl(null);
    setError(null);
    fetch(`/api/kodik?action=translations&mal_id=${malId}`)
      .then(r => r.json())
      .then(data => {
        const list: Translation[] = data.translations ?? [];
        setTranslations(list);
        if (list.length) autoLoadStream(list);
      })
      .catch(() => setError(W.errTranslations))
      .finally(() => setLoadingTranslations(false));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [malId, lang]);

  // AniSkip — asked again once the stream's real length is known (and when
  // a voice/source switch changes it), so it picks the closest-length times.
  useEffect(() => {
    if (!malId) return;
    let cancelled = false;
    const key = `${malId}:${currentEp}`;
    fetch(`/api/aniskip?mal_id=${malId}&ep=${currentEp}${streamLen ? `&len=${streamLen}` : ''}`)
      .then(r => r.json())
      .then((data: SkipTimes) => { if (!cancelled) setSkipData({ key, intro: data.intro ?? null, outro: data.outro ?? null }); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [malId, currentEp, streamLen]);
  const skipKey = `${malId}:${currentEp}`;
  const skipTimes = useMemo(() => skipData.key === skipKey
    ? { intro: alignToStream(skipData.intro, streamLen), outro: alignToStream(skipData.outro, streamLen) }
    : { intro: null, outro: null }, [skipData, skipKey, streamLen]);

  // RU: reload stream when episode changes (preferred team first, then fallbacks)
  useEffect(() => {
    if (lang !== 'ru') return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetches the new episode's stream
    if (translations.length && malId) autoLoadStream(translations);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentEp]);

  const loadStream = useCallback(async (tid: number) => {
    if (!malId) return;
    setSelectedTid(tid);
    setLoadingStream(true);
    setStreamUrl(null);
    setError(null);
    try {
      const res = await fetch(`/api/kodik?action=stream&mal_id=${malId}&ep=${currentEp}&tid=${tid}`);
      const data = await res.json();
      if (data.streamUrl) setStreamUrl(data.streamUrl);
      else setError(W.errNoStream);
    } catch {
      setError(W.errStream);
    } finally {
      setLoadingStream(false);
    }
  }, [malId, currentEp]);

  useEffect(() => {
    if (!notice) return;
    const id = setTimeout(() => setNotice(null), 6000);
    return () => clearTimeout(id);
  }, [notice]);

  // MegaPlay's embed is a foreign iframe, so our VideoPlayer's onProgress never
  // runs for it. Its player reports position to the parent via postMessage
  // ("time" / "watching-log" / "complete", per megaplay.buzz/api) — feed those
  // into the same save path so Continue Watching and history work for it too.
  const megaplayRef = useRef<HTMLIFrameElement>(null); // any EN iframe player, MegaPlay or embed
  const isIframe = lang === 'en' && enStreamType === 'iframe' && !!enStreamUrl;
  const isMegaplay = isIframe && !!activeKey?.startsWith('megaplay');
  const isVidrift = isIframe && !!activeKey?.startsWith('embed-vidrift');
  /** An iframe player we can drive through its postMessage API. */
  const isBridged = isMegaplay || isVidrift;
  /** An iframe player we can't drive — plays unsynced in a party. */
  const isEmbed = isIframe && !isBridged;
  // Popup/redirect shield for the iframe player (see lib/embed-shield.ts).
  const shieldPrefs = useShieldPrefs();
  const iframeSource = !isIframe || !activeKey ? null
    : isMegaplay ? 'megaplay' : activeKey.replace(/^embed-/, '').replace(/-(sub|dub)$/, '');
  const shielded = !!iframeSource && shieldOn(shieldPrefs, iframeSource);
  const autoNextRef = useRef(true);
  useEffect(() => { autoNextRef.current = initialVideoSettings.autoNextEp ?? true; }, [initialVideoSettings]);
  // Embeds (vidsrc-family players) report as {type:'PLAYER_EVENT', data:{event,
  // currentTime, duration}} and {type:'MEDIA_NOT_FOUND'} — the latter moves on
  // to the next source like a dead stream would.
  const embedFatalRef = useRef(handleEnFatalError);
  useEffect(() => { embedFatalRef.current = handleEnFatalError; }, [handleEnFatalError]);
  useEffect(() => {
    if (!isIframe) return;
    let completed = false;
    let mpLast: { pos: number; wall: number } | null = null;
    function onMessage(e: MessageEvent) {
      if (!megaplayRef.current || e.source !== megaplayRef.current.contentWindow) return;
      let data: { event?: string; type?: string; time?: number; duration?: number; currentTime?: number; data?: { event?: string; currentTime?: number; duration?: number } } | null = null;
      try { data = typeof e.data === 'string' ? JSON.parse(e.data) : e.data; } catch { return; }
      if (!data || typeof data !== 'object') return;
      if (data.type === 'MEDIA_NOT_FOUND' || data.type === 'vidrift:wont-play') { embedFatalRef.current(); return; }
      // VidRift → the same shape as MegaPlay's.
      if (data.type === 'vidrift:progress' && typeof data.currentTime === 'number' && typeof data.duration === 'number') {
        data = { event: 'time', time: data.currentTime, duration: data.duration };
      } else if (data.type === 'vidrift:ended') {
        data = { event: 'complete' };
      }
      if (data.type === 'PLAYER_EVENT' && data.data && typeof data.data === 'object') {
        // Same shape as MegaPlay's from here on.
        const ev = data.data;
        data = ev.event === 'ended' ? { event: 'complete' }
          : typeof ev.currentTime === 'number' && typeof ev.duration === 'number' ? { event: 'time', time: ev.currentTime, duration: ev.duration }
          : null;
        if (!data) return;
      }
      // Watch-time stats: forward movement no faster than ~2× the wall clock
      // between two reports is playback; anything else was a seek.
      const pos = data.event === 'time' ? data.time : data.type === 'watching-log' ? data.currentTime : undefined;
      if (typeof pos === 'number' && Number.isFinite(pos)) {
        const wall = Date.now();
        if (typeof data.duration === 'number') positionRef.current = { key: `${animeId}:${currentEp}`, t: pos, d: data.duration };
        if (mpLast) {
          const d = pos - mpLast.pos;
          if (d > 0 && d <= ((wall - mpLast.wall) / 1000) * 2 + 0.5) handlePlayed(d);
        }
        mpLast = { pos, wall };
      }
      if (data.event === 'time' && typeof data.time === 'number' && typeof data.duration === 'number') {
        handleProgress(data.time, data.duration);
      } else if (data.type === 'watching-log' && typeof data.currentTime === 'number' && typeof data.duration === 'number') {
        handleProgress(data.currentTime, data.duration);
      } else if (data.event === 'complete' && !completed) {
        completed = true;
        const p = latestProgressRef.current;
        if (p) handleProgress(p.duration, p.duration);
        if (autoNextRef.current && hasNextEpisode) router.push(`/watch/${animeId}?ep=${currentEp + 1}`);
      }
    }
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [isIframe, handleProgress, handlePlayed, hasNextEpisode, router, animeId, currentEp]);

  useEffect(() => { goNextRef.current = onNextEpisode; });
  function onNextEpisode() {
    router.push(`/watch/${animeId}?ep=${currentEp + 1}${partyQS}`);
  }

  // ── Watch party wiring ──────────────────────────────────────────────────
  const { send: partySend, control: partyControl } = party;
  // Buffering flips can come fast (seek → loaded within a few hundred ms).
  // Separate POSTs may arrive out of order and leave the room waiting on a
  // viewer who is long done, so send them one at a time, latest value wins.
  const bufWantRef = useRef(false);
  const bufSentRef = useRef(false);
  const bufBusyRef = useRef(false);
  const reportBuffering = useCallback((value: boolean) => {
    bufWantRef.current = value;
    if (bufBusyRef.current) return;
    bufBusyRef.current = true;
    void (async () => {
      while (bufSentRef.current !== bufWantRef.current) {
        const v = bufWantRef.current;
        if (!(await partySend({ type: 'buffering', value: v }))) break;
        bufSentRef.current = v;
      }
      bufBusyRef.current = false;
    })();
  }, [partySend]);
  // A fresh connection (join, reconnect) starts as "not buffering" on the server.
  const partyStatus = party.status;
  useEffect(() => {
    if (partyStatus !== 'live') return;
    bufSentRef.current = false;
    if (bufWantRef.current) reportBuffering(true);
  }, [partyStatus, reportBuffering]);

  // Drift for the member list: sent at most once a second, and only when it
  // visibly changed — the tick runs four times a second.
  const driftSentRef = useRef<{ v: number | null; at: number }>({ v: null, at: 0 });
  const reportDrift = useCallback((d: number | null) => {
    const last = driftSentRef.current;
    const now = Date.now();
    const changed = (d === null) !== (last.v === null) || (d !== null && last.v !== null && Math.abs(d - last.v) >= 0.2);
    if (!changed || (d !== null && last.v !== null && now - last.at < 1000)) return;
    driftSentRef.current = { v: d, at: now };
    void partySend({ type: 'sync', drift: d === null ? null : Math.round(d * 10) / 10 });
  }, [partySend]);

  const { needsGesture, resume } = usePartyFollower({
    // A host on MegaPlay drives the room from that player instead (see below).
    // No follower on an embed (nothing to drive) — it would just report "buffering".
    enabled: partyLive && party.status !== 'connecting' && !!party.state && !(isBridged && isHost) && !isEmbed,
    playerRef,
    stateRef: party.stateRef,
    offsetRef: party.offsetRef,
    stateVersion: party.state,
    onBuffering: reportBuffering,
    onDrift: reportDrift,
  });

  const handleUserControl = useCallback((c: UserControl) => {
    if (isHost) partyControl(c.playing, c.position);
  }, [isHost, partyControl]);

  // Host: tell the room what's on screen (episode + source).
  const currentSource: PartySource = lang === 'ru' ? { lang: 'ru', tid: selectedTid } : { lang: 'en', key: activeKey };
  const sourceSig = JSON.stringify(currentSource);
  useEffect(() => {
    if (!isHost || party.status !== 'live') return;
    void partySend({ type: 'media', animeId, ep: currentEp, source: JSON.parse(sourceSig) });
  }, [isHost, party.status, partySend, animeId, currentEp, sourceSig]);

  // Guest: follow the host to the same anime/episode.
  const roomAnime = isGuest ? party.state!.animeId : null;
  const roomEp = isGuest ? party.state!.ep : null;
  useEffect(() => {
    if (roomAnime == null || roomEp == null) return;
    if (roomAnime === animeId && roomEp === currentEp) { navTargetRef.current = null; return; }
    const target = `/watch/${roomAnime}?ep=${roomEp}&party=${encodeURIComponent(partyId!)}`;
    if (navTargetRef.current === target) return;
    navTargetRef.current = target;
    router.replace(target, { scroll: false });
  }, [roomAnime, roomEp, animeId, currentEp, partyId, router]);

  // Guest: same language as the host.
  const hostLang = hostSource?.lang ?? null;
  useEffect(() => {
    if (!hostLang || !prefsLoaded || hostLang === lang) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- following the host
    setLang(hostLang);
    setStreamUrl(null);
    setSelectedTid(null);
  }, [hostLang, prefsLoaded, lang]);

  // Guest: same RU voice team. Applied once per (team, episode) so a team
  // that doesn't work for us doesn't get retried in a loop.
  useEffect(() => {
    if (!isGuest || lang !== 'ru' || hostTid == null || !translations.some(t => t.id === hostTid)) return;
    const tag = `${hostTid}:${currentEp}`;
    if (appliedTidRef.current === tag) return;
    appliedTidRef.current = tag;
    if (selectedTid === hostTid) return;
    autoLoadSeq.current++;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- following the host
    setNotice(null);
    loadStream(hostTid);
  }, [isGuest, lang, hostTid, translations, currentEp, selectedTid, loadStream]);

  // Guest: same EN provider (once the probe has settled — during probing
  // the host's key is already the preferred one, see above).
  // Tried once straight away, and once more if our own probe later finds
  // that source working — a different provider means a different encode,
  // so timestamps wouldn't line up even when both play fine.
  const hostKeyAvailable = !!hostKey && enAvailable.has(hostKey);
  useEffect(() => {
    if (!isGuest || lang !== 'en' || !hostKey || enProbing || activeKey === hostKey) return;
    const combo = enComboByKey.get(hostKey);
    if (!combo) return;
    const tag = `${hostKey}:${currentEp}:${hostKeyAvailable ? 'found' : 'blind'}`;
    if (appliedKeyRef.current === tag) return;
    appliedKeyRef.current = tag;
    selectEnStream(combo);
  }, [isGuest, lang, hostKey, hostKeyAvailable, enProbing, activeKey, currentEp, enComboByKey, selectEnStream]);

  const sourceMismatch = isGuest && (
    lang === 'en'
      ? !!hostKey && !!activeKey && activeKey !== hostKey && !enProbing && !loadingEn
      : hostTid != null && selectedTid != null && selectedTid !== hostTid && !loadingStream
  );

  // MegaPlay's iframe, driven through its own postMessage bridge (see
  // megaplayBridge.ts). Guests' sync loop drives it like a <video>; the
  // host's own clicks in it are read back and relayed to the room.
  const mpBridgeRef = useRef<MegaplayBridge | VidriftBridge | null>(null);
  const activeKeyRef = useRef(activeKey);
  useEffect(() => { activeKeyRef.current = activeKey; }, [activeKey]);
  // What VidRift should show as "up next", and what to do when it's clicked —
  // refs, so the bridge doesn't restart when they change.
  const nextInfoRef = useRef<{ allowed: boolean; ep: number; title: string | null; image: string | null }>({ allowed: false, ep: 0, title: null, image: null });
  const goNextRef = useRef<() => void>(() => {});
  /** VidRift tells us when its controls show/hide — the party emoji button follows. */
  const [vidriftUi, setVidriftUi] = useState(true);
  const mpBoxRef = useRef<HTMLDivElement>(null);
  const [mpAliveFor, setMpAliveFor] = useState<string | null>(null);
  const [mpDeadFor, setMpDeadFor] = useState<string | null>(null);
  useEffect(() => {
    const frame = megaplayRef.current;
    if (!isBridged || !frame || !enStreamUrl) return;
    const url = enStreamUrl;
    const b = isVidrift ? new VidriftBridge(frame) : new MegaplayBridge(frame);
    // VidRift extras: its fullscreen button asks us (fs=parent) so the party
    // overlay comes along; "up next" is ours to decide.
    let offVidrift = () => {};
    if (b instanceof VidriftBridge) {
      let toldNext = false;
      const syncFs = () => b.send({ type: 'vidrift:fullscreen-state', on: !!mpBoxRef.current && document.fullscreenElement === mpBoxRef.current });
      document.addEventListener('fullscreenchange', syncFs);
      const off = b.subscribe(m => {
        if (!toldNext && b.hasSample) {
          toldNext = true;
          const n = nextInfoRef.current;
          b.send({ type: 'vidrift:nextup-info', next: n.allowed ? { season: 1, episode: n.ep, name: n.title ?? undefined, still: n.image ?? undefined } : null });
        }
        if (m.type === 'vidrift:fullscreen') {
          const box = mpBoxRef.current;
          if (m.on && box && document.fullscreenElement !== box) void box.requestFullscreen().catch(() => {});
          else if (!m.on && document.fullscreenElement) void document.exitFullscreen().catch(() => {});
        }
        if (m.type === 'vidrift:nextup-play' && nextInfoRef.current.allowed) goNextRef.current();
        if (m.type === 'vidrift:ui-visible') setVidriftUi(true);
        if (m.type === 'vidrift:ui-hidden') setVidriftUi(false);
      });
      offVidrift = () => { off(); document.removeEventListener('fullscreenchange', syncFs); };
    }
    mpBridgeRef.current = b;
    const handle: PlayerHandle = { get video() { return b; }, play: g => b.play(g) };
    playerRef.current = handle;
    const unsub = b.subscribe(() => setMpAliveFor(url));
    const playKey = activeKeyRef.current;
    const unsubOk = b.subscribe(() => { unsubOk(); if (playKey) reportSource(playKey, 'play', true); });
    // Resume on MP too: jump once its player has answered.
    const startAt = getStartAtRef.current();
    const unsubStart = startAt === null ? () => {} : b.subscribe(() => {
      unsubStart();
      b.currentTime = startAt;
    });
    const dead = setTimeout(() => { if (!b.hasSample) setMpDeadFor(url); }, 8000);
    return () => {
      offVidrift();
      unsub();
      unsubOk();
      unsubStart();
      clearTimeout(dead);
      b.destroy();
      if (mpBridgeRef.current === b) mpBridgeRef.current = null;
      // VideoPlayer may already have claimed the ref again.
      if (playerRef.current === handle) playerRef.current = null;
    };
  }, [isBridged, isVidrift, enStreamUrl]);
  const mpUnsynced = isBridged && mpDeadFor === enStreamUrl && mpAliveFor !== enStreamUrl;
  useEffect(() => {
    nextInfoRef.current = {
      allowed: hasNextEpisode && !locked,
      ep: currentEp + 1,
      title: nextEpisode?.title ?? null,
      image: nextEpisode?.image ?? null,
    };
  });

  // Host on MegaPlay: play/pause/seek happen in their player, so watch the
  // position and tell the room whenever it starts, stops or jumps (plus a
  // refresh every 5 s so the room's clock doesn't drift from the real one).
  // While the room waits for a buffering guest, the host's player is held
  // too — that pause isn't the host's choice, so it isn't relayed.
  const partyStateRef = party.stateRef;
  useEffect(() => {
    if (!isBridged || !isHost) return;
    let last: { t: number; at: number; playing: boolean } | null = null;
    let held = false;
    let graceUntil = 0;
    const iv = setInterval(() => {
      const b = mpBridgeRef.current;
      if (!b?.hasSample) return;
      const now = Date.now();
      const s = partyStateRef.current;
      if (s && s.intentPlaying && s.waitingFor.length > 0) {
        held = true;
        if (!b.paused) b.pause(); // also undoes the host pressing play meanwhile
        return;
      }
      if (held) {
        held = false;
        void b.play();
        // It takes a moment to visibly move again — don't relay that as a pause.
        graceUntil = now + 2000;
        last = { t: b.currentTime, at: now, playing: true };
        return;
      }
      if (now < graceUntil && !b.playingNow) return;
      const t = b.currentTime;
      const playing = b.playingNow;
      const expected = last ? (last.playing ? last.t + (now - last.at) / 1000 : last.t) : 0;
      if (!last || last.playing !== playing || Math.abs(t - expected) > 1 || (playing && now - last.at > 5000)) {
        partyControl(playing, t);
        last = { t, at: now, playing };
      }
    }, 250);
    return () => clearInterval(iv);
  }, [isBridged, isHost, partyControl, partyStateRef]);

  function toggleMpFullscreen() {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    else void mpBoxRef.current?.requestFullscreen().catch(() => {});
  }

  async function startParty() {
    setStarting(true);
    setStartError(null);
    const v = playerRef.current?.video;
    try {
      const res = await fetch('/api/party', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          animeId, ep: currentEp, source: currentSource,
          position: v?.currentTime ?? 0, playing: v ? !v.paused : false,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.id) throw new Error();
      router.replace(`/watch/${animeId}?ep=${currentEp}&party=${encodeURIComponent(data.id)}`, { scroll: false });
    } catch {
      setStartError(strings.party.startFailed);
    } finally {
      setStarting(false);
    }
  }

  function leaveParty() {
    router.replace(`/watch/${animeId}?ep=${currentEp}`, { scroll: false });
  }

  // Host leaving (not ending): hand control to whoever's been here longest.
  async function leaveAsHost() {
    await partySend({ type: 'transfer' });
    leaveParty();
  }

  async function endParty() {
    await partySend({ type: 'end' });
    leaveParty();
  }

  const inviteUrl = typeof window !== 'undefined' && partyId
    ? `${window.location.origin}/watch/${animeId}?ep=${currentEp}&party=${encodeURIComponent(partyId)}`
    : '';

  const partyProps = partyLive ? {
    playerRef,
    partyMode: true,
    locked,
    onUserControl: handleUserControl,
    onLockedInteract: resume,
    overlay: ({ controlsVisible }: { controlsVisible: boolean }) => (
      <PartyOverlay party={party} needsGesture={needsGesture} onResume={resume}
        controlsVisible={controlsVisible} sourceMismatch={sourceMismatch} />
    ),
  } : { playerRef };

  const voiceTrans = translations.filter(t => t.type === 'voice');
  const subTrans = translations.filter(t => t.type !== 'voice');
  function translationLabel(t: Translation) {
    return t.title ?? t.name ?? W.translation(t.id);
  }

  const enSubtitles = useMemo(
    () => (enSubtitleUrl ? [{ src: enSubtitleUrl, label: 'English', lang: 'en' }] : []),
    [enSubtitleUrl],
  );

  const dubCombos = enCombos.filter(c => c.lang === 'dub');
  const subCombos = enCombos.filter(c => c.lang === 'sub');
  const hasDub = dubCombos.some(c => enAvailable.has(comboKey(c)));
  const hasSub = subCombos.some(c => enAvailable.has(comboKey(c)));

  const chip = (selected: boolean) => `flex h-9 items-center gap-1.5 rounded-chip border px-3 text-[13px] transition-colors pointer-coarse:h-11 disabled:cursor-not-allowed disabled:opacity-50 ${
    selected ? 'border-accent bg-accent-soft text-fg' : 'border-line-strong bg-surface-3 text-fg hover:border-line-hover'
  }`;
  const label = 'text-xs font-bold tracking-[1px] text-muted';
  const shownVoices = showAllVoices ? voiceTrans : voiceTrans.slice(0, VOICES_SHOWN);

  function translationButton(t: Translation, cc: boolean) {
    const selected = selectedTid === t.id;
    return (
      <button key={t.id} type="button" onClick={() => pickTranslation(t)} disabled={loadingStream} aria-pressed={selected} className={chip(selected)}>
        {selected && loadingStream ? SPINNER : cc ? <span className="text-[11px] text-muted">CC</span> : null}
        {translationLabel(t)}
      </button>
    );
  }

  function comboButton(combo: EnCombo) {
    const key = comboKey(combo);
    if (!enAvailable.has(key)) return null;
    const active = activeKey === key;
    return (
      <button key={key} type="button" onClick={() => selectEnStream(combo)} disabled={loadingEn} aria-pressed={active} className={chip(active)}>
        {active && loadingEn ? SPINNER : null}
        {combo.label}
      </button>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      {/* Player */}
      <div className="overflow-hidden rounded-panel">
      {lang === 'en' ? (
        <div ref={mpBoxRef} className="mp-box relative">
          {(enProbing || (loadingEn && !enStreamUrl)) && (
            <div className="absolute inset-0 z-10 flex items-center justify-center bg-black">
              {SPINNER_LG}
            </div>
          )}
          {enStreamType === 'iframe' && enStreamUrl ? (
            // MegaPlay's own embed player — self-contained (its own controls,
            // subtitles, skip). Progress comes back via postMessage (see the
            // listener above); onFatalError/skip-times don't apply here.
            // In a party their own fullscreen is off: it would cover our
            // overlay — the overlay brings a fullscreen button instead.
            <>
              <iframe
                ref={megaplayRef}
                // Re-created when the shield is flipped: sandbox can't change on a live frame.
                key={`${enStreamUrl}:${shielded}`}
                sandbox={shielded ? SHIELD_SANDBOX : undefined}
                src={enStreamUrl}
                allow={partyLive ? 'autoplay; encrypted-media; picture-in-picture' : 'autoplay; fullscreen; encrypted-media; picture-in-picture'}
                allowFullScreen={!partyLive}
                className="relative w-full aspect-video bg-black overflow-hidden rounded-panel border border-line"
              />
              {partyLive && (
                <PartyOverlay party={party} needsGesture={needsGesture} onResume={resume}
                  controlsVisible={isVidrift ? vidriftUi : 'hover'}
                  unsynced={mpUnsynced || isEmbed} sourceMismatch={sourceMismatch}
                  onToggleFullscreen={isMegaplay ? toggleMpFullscreen : undefined} gestureInFrame={isVidrift} />
              )}
            </>
          ) : (
            <VideoPlayer
              streamUrl={enStreamUrl}
              streamType={enStreamType === 'iframe' ? 'hls' : enStreamType}
              subtitles={enSubtitles}
              intro={skipTimes.intro}
              outro={skipTimes.outro}
              onNextEpisode={onNextEpisode}
              hasNextEpisode={hasNextEpisode}
              nextEpisode={nextEpisode ?? undefined}
              onProgress={handleProgress}
              onPlayed={handlePlayed}
              getStartAt={getStartAt}
              onDuration={handleDuration}
              positionKey={episodeKey}
              onPositionLeave={handlePositionLeave}
              initialSettings={initialVideoSettings}
              onSettingsChange={handleSettingsChange}
              onFatalError={handleEnFatalError}
              {...partyProps}
            />
          )}
        </div>
      ) : (
        <VideoPlayer
          streamUrl={streamUrl}
          onFatalError={() => reportSource('kodik', 'play', false)}
          intro={skipTimes.intro}
          outro={skipTimes.outro}
          onNextEpisode={onNextEpisode}
          hasNextEpisode={hasNextEpisode}
          nextEpisode={nextEpisode ?? undefined}
          onProgress={handleProgress}
          onPlayed={handlePlayed}
          getStartAt={getStartAt}
          onDuration={handleDuration}
          positionKey={episodeKey}
          onPositionLeave={handlePositionLeave}
          initialSettings={initialVideoSettings}
          onSettingsChange={handleSettingsChange}
          {...partyProps}
        />
      )}
      </div>

      {belowPlayer}

      <PartyPanel partyId={partyId} party={party} inviteUrl={inviteUrl} starting={starting} startError={startError}
        onStart={startParty} onLeave={isHost ? leaveAsHost : leaveParty} onEnd={endParty} />

      {/* Servers on the left, MAL status on the right (stacked on narrow screens), same height. */}
      <div className="flex flex-wrap items-stretch gap-4">
        {/* Source panel — a party guest sees what the host picked but can't change it */}
        <section inert={locked}
          className={`flex min-w-0 flex-[999_1_460px] flex-col gap-4 rounded-panel border border-line bg-surface p-[18px] ${locked ? 'opacity-60' : ''}`}>
          <div className="flex flex-wrap items-center gap-5">
            <div className="flex items-center gap-2.5">
              <span className={label}>{W.audio.toUpperCase()}</span>
              <div role="group" aria-label={W.audio} className="flex gap-1 rounded-btn border border-line bg-bg p-1">
                {(['ru', 'en'] as const).map(l => (
                  <button key={l} type="button" aria-pressed={lang === l}
                    onClick={() => {
                      setLang(l);
                      setStreamUrl(null);
                      setSelectedTid(null);
                    }}
                    className={`h-9 rounded-[7px] px-3.5 text-[13px] transition-colors pointer-coarse:h-11 ${
                      lang === l ? 'bg-accent font-bold text-white' : 'text-fg-2 hover:text-fg'
                    }`}>
                    {l === 'ru' ? W.russian : W.english}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {notice && (
            <p role="status" className="m-0 flex items-center justify-between gap-3 rounded-chip border border-line-hover bg-surface-3 px-4 py-2 text-sm text-fg-2">
              {notice}
              <button type="button" onClick={() => setNotice(null)} aria-label={W.dismiss} className="-mr-2 flex h-8 w-8 shrink-0 items-center justify-center text-muted hover:text-fg">×</button>
            </p>
          )}

          {error && (
            <p role="alert" className="m-0 rounded-chip border border-accent-line bg-accent-soft px-4 py-2 text-sm text-accent-fg">{error}</p>
          )}

          {lang === 'ru' && (
            <>
              {!malId && <p className="m-0 text-sm text-muted">{W.noMalId}</p>}
              {malId && loadingTranslations && (
                <div className="flex items-center gap-2 text-sm text-muted">{SPINNER}{W.loadingTranslations}</div>
              )}
              {!loadingTranslations && voiceTrans.length > 0 && (
                <div className="flex flex-col gap-2.5">
                  <span className={label}>{W.voice(voiceTrans.length)}</span>
                  <div className="flex flex-wrap gap-2">
                    {shownVoices.map(t => translationButton(t, false))}
                    {voiceTrans.length > VOICES_SHOWN && (
                      <button type="button" onClick={() => setShowAllVoices(v => !v)} aria-expanded={showAllVoices}
                        className="h-9 rounded-chip border border-dashed border-line-hover px-3 text-[13px] text-fg-2 hover:text-fg pointer-coarse:h-11">
                        {showAllVoices ? W.less : W.more(voiceTrans.length - VOICES_SHOWN)}
                      </button>
                    )}
                  </div>
                </div>
              )}
              {!loadingTranslations && subTrans.length > 0 && (
                <div className="flex flex-col gap-2.5">
                  <span className={label}>{W.subs(subTrans.length)}</span>
                  <div className="flex flex-wrap gap-2">{subTrans.map(t => translationButton(t, true))}</div>
                </div>
              )}
              {!loadingTranslations && malId && translations.length === 0 && !error && (
                <p className="m-0 text-sm text-muted">{W.noTranslations}</p>
              )}
            </>
          )}

          {lang === 'en' && (
            <>
              {enError && !enProbing && (
                <p role="alert" className="m-0 rounded-chip border border-accent-line bg-accent-soft px-4 py-2 text-sm text-accent-fg">{enError}</p>
              )}
              {enProbing ? (
                <div className="flex items-center gap-2 py-1 text-sm text-muted">{SPINNER}{W.checkingSources}</div>
              ) : (
                <>
                  {hasDub && (
                    <div className="flex flex-col gap-2.5">
                      <span className={label}>{W.dub}</span>
                      <div className="flex flex-wrap gap-2">{dubCombos.map(comboButton)}</div>
                    </div>
                  )}
                  {hasSub && (
                    <div className="flex flex-col gap-2.5">
                      <span className={label}>{W.sub}</span>
                      <div className="flex flex-wrap gap-2">{subCombos.map(comboButton)}</div>
                    </div>
                  )}
                  {iframeSource && !NEVER_SHIELD.has(iframeSource) && (
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-line pt-3 text-xs text-muted">
                      <button type="button" role="switch" aria-checked={shielded}
                        onClick={() => setShield(iframeSource, !shielded)}
                        className={`flex h-8 items-center gap-1.5 rounded-chip border px-2.5 font-semibold transition-colors pointer-coarse:h-11 ${
                          shielded ? 'border-success/40 bg-success/10 text-success' : 'border-line-strong bg-surface-3 text-fg-2 hover:text-fg'
                        }`}>
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                          <path d="M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6l8-3z" />{shielded && <path d="M8.5 12l2.5 2.5 4.5-5" />}
                        </svg>
                        {shielded ? W.shieldOn : W.shieldOff}
                      </button>
                      <span>{shielded ? W.shieldHintOn : W.shieldHintOff}</span>
                    </div>
                  )}
                </>
              )}
            </>
          )}

          {(skipTimes.intro || skipTimes.outro) && (
            <div className="flex flex-wrap items-center gap-3 border-t border-line pt-3 text-xs text-muted">
              <span>{W.skip}:</span>
              {skipTimes.intro && <span className="text-star">● {W.intro(skipTimes.intro.start, skipTimes.intro.end)}</span>}
              {skipTimes.outro && <span className="text-planned">● {W.outro(skipTimes.outro.start, skipTimes.outro.end)}</span>}
            </div>
          )}
        </section>
        {malConnected && (
          <div className="flex min-w-0 flex-[1_1_300px] flex-col">
            <MalStatusPanel animeId={animeId} malId={malId} totalEpisodes={totalEpisodes} watchedHere={watchedHere} className="flex-1" />
          </div>
        )}
      </div>
    </div>
  );
}
