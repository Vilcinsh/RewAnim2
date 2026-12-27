'use client';

import { useRef, useState, useEffect, useLayoutEffect, useCallback, useImperativeHandle } from 'react';
import { formatClockTime } from '@/lib/party-format';
import Hls from 'hls.js';
import Image from 'next/image';
import { strings } from '@/lib/strings';

export type TimeRange = { start: number; end: number };

type Settings = {
  autoSkipIntro: boolean;
  autoSkipOutro: boolean;
  autoNextEp: boolean;
  speed: number;
};

/** The slice of a <video> a watch party reads and drives. MegaPlay's iframe adapter implements it too. */
export type SyncTarget = {
  currentTime: number;
  readonly duration: number;
  readonly paused: boolean;
  readonly seeking: boolean;
  readonly readyState: number;
  readonly ended: boolean;
  playbackRate: number;
  pause(): void;
  /** Can't change speed, only jump — so sync needs a looser tolerance. */
  readonly coarse?: boolean;
};

/** What a watch party needs to drive the player from outside. */
export type PlayerHandle = {
  readonly video: SyncTarget | null;
  /** play(), falling back to muted if the browser blocks sound. Resolves false if still blocked.
   *  `gesture`: called from a real click. */
  play: (gesture?: boolean) => Promise<boolean>;
};

function isPageFullscreen() {
  return typeof document !== 'undefined' && document.fullscreenElement === document.documentElement;
}

export type UserControl = { playing: boolean; position: number };

type SubtitleSource = {
  src: string;
  label: string;
  lang: string;
};

type Props = {
  streamUrl: string | null;
  streamType?: 'hls' | 'mp4';
  intro?: TimeRange | null;
  outro?: TimeRange | null;
  subtitles?: SubtitleSource[];
  onNextEpisode?: () => void;
  hasNextEpisode?: boolean;
  /** What "next episode" is, for the Netflix-style card near the end. */
  nextEpisode?: { label: string; title: string | null; image: string | null };
  onProgress?: (currentTime: number, duration: number) => void;
  /** Seconds of video actually played since the last call (seeks don't count). */
  onPlayed?: (seconds: number) => void;
  /** The stream's length (s), once its metadata is in. */
  onDuration?: (seconds: number) => void;
  /** Asked each time a stream loads: where to start it (seconds), or null for the beginning. */
  getStartAt?: () => number | null;
  /** Identifies what's playing (e.g. anime + episode); handed back with the position on leave. */
  positionKey?: string;
  /** A stream is being replaced or the player unmounts: here's where it was. */
  onPositionLeave?: (key: string, time: number, duration: number) => void;
  initialSettings?: Partial<Settings>;
  onSettingsChange?: (s: Settings) => void;
  onFatalError?: () => void;
  playerRef?: React.Ref<PlayerHandle>;
  /** Watch party: playback is driven from outside, no autoplay or speed control. */
  partyMode?: boolean;
  /** Watch party guest: play/pause/seek belong to the host. */
  locked?: boolean;
  /** Fired after the viewer plays, pauses or seeks (host side of a party). */
  onUserControl?: (c: UserControl) => void;
  /** A locked viewer tried to play/pause — a real click, so playback may be unblocked. */
  onLockedInteract?: () => void;
  /** Rendered inside the player (so it stays visible in fullscreen). */
  overlay?: React.ReactNode | ((ui: { controlsVisible: boolean }) => React.ReactNode);
};

const W = strings.watch;
const MAX_NETWORK_RETRIES = 2;
const MAX_MEDIA_RETRIES = 2;

type SubtitleOption = {
  id: number;
  label: string;
  lang?: string;
};

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];

function fmt(s: number): string {
  if (!isFinite(s) || s < 0) return '0:00';
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  if (h > 0) return `${h}:${m.toString().padStart(2, '0')}:${sec.toString().padStart(2, '0')}`;
  return `${m}:${sec.toString().padStart(2, '0')}`;
}

function cleanCueText(text: string): string {
  return text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?[^>]+(>|$)/g, '')
    .replace(/\{\\.*?\}/g, '')
    .trim();
}

function Toggle({ checked, onChange }: { checked: boolean; onChange: () => void }) {
  return (
    <button
      type="button"
      onClick={onChange}
      className={`relative w-10 h-5 rounded-full transition-colors shrink-0 ${checked ? 'bg-[var(--primary)]' : 'bg-white/20'}`}
    >
      <span className={`absolute top-0.5 left-0.5 w-4 h-4 bg-white rounded-full shadow transition-transform ${checked ? 'translate-x-5' : ''}`} />
    </button>
  );
}

export default function VideoPlayer({
  streamUrl,
  streamType = 'hls',
  intro,
  outro,
  subtitles = [],
  onNextEpisode,
  hasNextEpisode,
  nextEpisode,
  onProgress,
  onPlayed,
  getStartAt,
  onDuration,
  positionKey = '',
  onPositionLeave,
  initialSettings,
  onSettingsChange,
  onFatalError,
  playerRef,
  partyMode = false,
  locked = false,
  onUserControl,
  onLockedInteract,
  overlay,
}: Props) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const nextEpTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const cueCleanupRef = useRef<(() => void) | null>(null);
  const networkRetriesRef = useRef(0);
  const mediaRetriesRef = useRef(0);
  const onFatalErrorRef = useRef(onFatalError);

  const settingsRef = useRef<Settings>({
    autoSkipIntro: true,
    autoSkipOutro: true,
    autoNextEp: true,
    speed: 1,
    ...initialSettings,
  });

  const onProgressRef = useRef(onProgress);
  const onSettingsChangeRef = useRef(onSettingsChange);
  const introRef = useRef(intro);
  const outroRef = useRef(outro);
  const selectedSubtitleRef = useRef<number>(subtitles.length > 0 ? 0 : -1);

  const progressBarRef = useRef<HTMLDivElement>(null);
  const isDragging = useRef(false);
  const durationRef = useRef(0);

  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [showControls, setShowControls] = useState(true);
  const [showSettings, setShowSettings] = useState(false);
  const [settings, setSettings] = useState<Settings>({
    autoSkipIntro: true,
    autoSkipOutro: true,
    autoNextEp: true,
    speed: 1,
    ...initialSettings,
  });
  const [nextEpCount, setNextEpCount] = useState<number | null>(null);
  // "Fullscreen" = the whole page is fullscreen and this player covers it.
  // Fullscreening just the player would end the moment the next episode's
  // page replaces this one; this way the new player opens straight into it.
  const [fs, setFs] = useState(isPageFullscreen);
  const [nextDismissed, setNextDismissed] = useState(false);
  /** Test panel: show the "up next" card regardless of position. */
  const [forceNext, setForceNext] = useState(false);
  const onNextEpisodeKeyRef = useRef<(() => void) | null>(null);
  const [hlsError, setHlsError] = useState(false);
  const [dragPct, setDragPct] = useState<number | null>(null);
  const [hoverPct, setHoverPct] = useState<number | null>(null);
  const [activeCueText, setActiveCueText] = useState<string | null>(null);
  const [qualityLevels, setQualityLevels] = useState<{ height: number; index: number }[]>([]);
  const [selectedQuality, setSelectedQuality] = useState<number>(-1);
  const [subtitleOptions, setSubtitleOptions] = useState<SubtitleOption[]>(
    subtitles.map((sub, index) => ({ id: index, label: sub.label, lang: sub.lang }))
  );
  const [selectedSubtitle, setSelectedSubtitle] = useState<number>(subtitles.length > 0 ? 0 : -1);

  useEffect(() => { onProgressRef.current = onProgress; }, [onProgress]);
  const onPlayedRef = useRef(onPlayed);
  useEffect(() => { onPlayedRef.current = onPlayed; }, [onPlayed]);
  const lastPlayheadRef = useRef<number | null>(null);
  const getStartAtRef = useRef(getStartAt);
  useEffect(() => { getStartAtRef.current = getStartAt; }, [getStartAt]);
  const positionKeyRef = useRef(positionKey);
  useEffect(() => { positionKeyRef.current = positionKey; }, [positionKey]);
  const onPositionLeaveRef = useRef(onPositionLeave);
  useEffect(() => { onPositionLeaveRef.current = onPositionLeave; }, [onPositionLeave]);
  /** Start position still to apply once the (native) stream's metadata is in. */
  const pendingStartRef = useRef<number | null>(null);
  const [resumedAt, setResumedAt] = useState<number | null>(null);
  useEffect(() => {
    if (resumedAt === null) return;
    const id = setTimeout(() => setResumedAt(null), 6000);
    return () => clearTimeout(id);
  }, [resumedAt]);
  useEffect(() => { onSettingsChangeRef.current = onSettingsChange; }, [onSettingsChange]);
  useEffect(() => { onFatalErrorRef.current = onFatalError; }, [onFatalError]);
  const onUserControlRef = useRef(onUserControl);
  const onLockedInteractRef = useRef(onLockedInteract);
  const lockedRef = useRef(locked);
  const partyModeRef = useRef(partyMode);
  useEffect(() => { onUserControlRef.current = onUserControl; }, [onUserControl]);
  useEffect(() => { onLockedInteractRef.current = onLockedInteract; }, [onLockedInteract]);
  useEffect(() => { lockedRef.current = locked; }, [locked]);
  useEffect(() => { partyModeRef.current = partyMode; }, [partyMode]);

  const report = useCallback((playing: boolean, position: number) => {
    onUserControlRef.current?.({ playing, position });
  }, []);
  useEffect(() => { introRef.current = intro; }, [intro]);
  useEffect(() => { outroRef.current = outro; }, [outro]);
  useEffect(() => { durationRef.current = duration; }, [duration]);

  // Preferences load async after mount (WatchClient fetches them after
  // render). Merge them in during render when their content changes —
  // React's "adjust state on prop change" pattern, no extra effect pass.
  const initialSettingsKey = JSON.stringify(initialSettings ?? {});
  const [appliedSettingsKey, setAppliedSettingsKey] = useState(initialSettingsKey);
  if (initialSettingsKey !== appliedSettingsKey) {
    setAppliedSettingsKey(initialSettingsKey);
    if (initialSettings && Object.keys(initialSettings).length > 0) {
      setSettings(s => ({ ...s, ...initialSettings }));
    }
  }

  useEffect(() => {
    settingsRef.current = settings;
    onSettingsChangeRef.current?.(settings);
  }, [settings]);

  useEffect(() => {
    selectedSubtitleRef.current = selectedSubtitle;
  }, [selectedSubtitle]);

  const clearHideTimer = useCallback(() => {
    if (hideTimer.current) {
      clearTimeout(hideTimer.current);
      hideTimer.current = null;
    }
  }, []);

  const clearNextEpTimer = useCallback(() => {
    if (nextEpTimer.current) {
      clearInterval(nextEpTimer.current);
      nextEpTimer.current = null;
    }
  }, []);

  const getSubtitleTracks = useCallback(() => {
    const v = videoRef.current;
    if (!v) return [];
    return Array.from(v.textTracks).filter(
      track => track.kind === 'subtitles' || track.kind === 'captions'
    );
  }, []);

  const refreshActiveCueText = useCallback(() => {
    const selected = selectedSubtitleRef.current;

    if (selected < 0) {
      setActiveCueText(null);
      return;
    }

    const tracks = getSubtitleTracks();
    const activeTrack = tracks[selected];

    if (!activeTrack || !activeTrack.activeCues?.length) {
      setActiveCueText(null);
      return;
    }

    const text = Array.from(activeTrack.activeCues)
      .map(cue => cleanCueText((cue as VTTCue).text || ''))
      .filter(Boolean)
      .join('\n');

    setActiveCueText(text || null);
  }, [getSubtitleTracks]);

  const bindSubtitleCueChange = useCallback(() => {
    cueCleanupRef.current?.();
    cueCleanupRef.current = null;

    const selected = selectedSubtitleRef.current;
    const tracks = getSubtitleTracks();

    tracks.forEach((track, index) => {
      track.mode = selected >= 0 && index === selected ? 'hidden' : 'disabled';
    });

    if (selected < 0 || !tracks[selected]) {
      setActiveCueText(null);
      return;
    }

    const activeTrack = tracks[selected];
    const onCueChange = () => refreshActiveCueText();

    activeTrack.addEventListener('cuechange', onCueChange);
    cueCleanupRef.current = () => {
      activeTrack.removeEventListener('cuechange', onCueChange);
    };

    refreshActiveCueText();
  }, [getSubtitleTracks, refreshActiveCueText]);

  const refreshSubtitleOptionsFromVideo = useCallback(() => {
    const tracks = getSubtitleTracks();

    if (!tracks.length) {
      if (subtitles.length > 0) {
        setSubtitleOptions(subtitles.map((sub, index) => ({ id: index, label: sub.label, lang: sub.lang })));
      }
      return;
    }

    setSubtitleOptions(
      tracks.map((track, index) => ({
        id: index,
        label: track.label || track.language || `Subtitles ${index + 1}`,
        lang: track.language || undefined,
      }))
    );
  }, [getSubtitleTracks, subtitles]);

  const activateSubtitleTrack = useCallback((trackIndex = selectedSubtitleRef.current) => {
    const hls = hlsRef.current;
    const tracks = getSubtitleTracks();

    selectedSubtitleRef.current = trackIndex;

    if (hls && hls.subtitleTracks.length > 0) {
      hls.subtitleTrack = trackIndex;
    }

    tracks.forEach((track, index) => {
      track.mode = trackIndex >= 0 && index === trackIndex ? 'hidden' : 'disabled';
    });

    if (trackIndex < 0) {
      setActiveCueText(null);
    }

    bindSubtitleCueChange();
  }, [bindSubtitleCueChange, getSubtitleTracks]);

  const showCtrl = useCallback(() => {
    setShowControls(true);
    clearHideTimer();
  }, [clearHideTimer]);

  const scheduleHide = useCallback(() => {
    clearHideTimer();
    hideTimer.current = setTimeout(() => setShowControls(false), 3000);
  }, [clearHideTimer]);

  // Browsers commonly block unmuted autoplay. Retrying muted almost always
  // succeeds — without this, playback silently stays paused with a full
  // buffer and looks like it's "stuck" on the first segment forever.
  const playSafe = useCallback(async (v: HTMLVideoElement): Promise<boolean> => {
    try {
      await v.play();
      return true;
    } catch {
      v.muted = true;
      setMuted(true);
      try {
        await v.play();
        return true;
      } catch (err) {
        console.warn('Autoplay blocked even muted:', err);
        return false;
      }
    }
  }, []);

  // In a watch party the room decides when to start, not the stream loading.
  const attemptPlay = useCallback((v: HTMLVideoElement) => {
    if (partyModeRef.current) return;
    void playSafe(v);
  }, [playSafe]);

  useImperativeHandle(playerRef, () => ({
    get video() { return videoRef.current; },
    play: () => (videoRef.current ? playSafe(videoRef.current) : Promise.resolve(false)),
  }), [playSafe]);

  const togglePlay = useCallback(() => {
    if (lockedRef.current) {
      onLockedInteractRef.current?.();
      return;
    }
    const v = videoRef.current;
    if (!v || !streamUrl) return;

    if (v.paused) {
      v.play().catch(err => console.warn('Video play failed:', err));
      report(true, v.currentTime);
    } else {
      v.pause();
      report(false, v.currentTime);
    }
  }, [streamUrl, report]);

  /** Every viewer-initiated jump goes through here so a party host can broadcast it. */
  const seekTo = useCallback((t: number) => {
    const v = videoRef.current;
    if (!v || lockedRef.current) return;
    v.currentTime = Math.max(0, Math.min(v.duration || 0, t));
    report(!v.paused, v.currentTime);
  }, [report]);

  const seek = useCallback((delta: number) => {
    const v = videoRef.current;
    if (!v) return;
    seekTo(v.currentTime + delta);
  }, [seekTo]);

  const setVol = useCallback((val: number) => {
    setVolume(val);
    setMuted(val === 0);

    if (videoRef.current) {
      videoRef.current.volume = val;
      videoRef.current.muted = val === 0;
    }
  }, []);

  const toggleMute = useCallback(() => {
    const next = !muted;
    setMuted(next);

    if (videoRef.current) {
      videoRef.current.muted = next;
    }
  }, [muted]);

  const toggleFs = useCallback(() => {
    if (!document.fullscreenElement) {
      const root = document.documentElement;
      // Page-level fullscreen where possible; else (iOS…) the player itself.
      // (`in` check: TS types it as always present, iOS Safari lacks it.)
      const target = 'requestFullscreen' in root ? root : containerRef.current;
      target?.requestFullscreen().catch(err => console.warn('Fullscreen failed:', err));
    } else {
      document.exitFullscreen().catch(err => console.warn('Exit fullscreen failed:', err));
    }
  }, []);

  const cancelNextEp = useCallback(() => {
    clearNextEpTimer();
    setNextEpCount(null);
  }, [clearNextEpTimer]);

  // Admin test panel (TestPanel.tsx) pokes the player through this event.
  useEffect(() => {
    function onTest(e: Event) {
      const action = (e as CustomEvent<string>).detail;
      const v = videoRef.current;
      if (action === 'resume') setResumedAt(v && v.currentTime >= 30 ? v.currentTime : 754);
      else if (action === 'next') setForceNext(true);
      else if (action === 'fs') toggleFs();
      else if (v && Number.isFinite(v.duration)) {
        if (action === 'end') seekTo(Math.max(0, v.duration - 20));
        if (action === 'outro') seekTo(Math.max(0, (outroRef.current?.start ?? v.duration - 90) - 3));
      }
    }
    window.addEventListener('rew:test', onTest);
    return () => window.removeEventListener('rew:test', onTest);
  }, [toggleFs, seekTo]);

  // Shift+N → next episode (the keydown handler reads this ref).
  useEffect(() => {
    onNextEpisodeKeyRef.current = !locked && hasNextEpisode && onNextEpisode
      ? () => { cancelNextEp(); onNextEpisode(); }
      : null;
  }, [locked, hasNextEpisode, onNextEpisode, cancelNextEp]);

  const startNextEpCountdown = useCallback(() => {
    clearNextEpTimer();
    setNextEpCount(5);

    nextEpTimer.current = setInterval(() => {
      setNextEpCount(prev => {
        if (prev === null || prev <= 1) {
          clearNextEpTimer();

          if (settingsRef.current.autoNextEp) {
            onNextEpisode?.();
          }

          return null;
        }

        return prev - 1;
      });
    }, 1000);
  }, [clearNextEpTimer, onNextEpisode]);

  // New external subtitle list: offer it and turn the first one on. Keyed
  // by content, not array identity, so a parent re-render doesn't wipe the
  // track list hls.js discovered in the meantime.
  const subtitlesKey = JSON.stringify(subtitles);
  const [appliedSubtitlesKey, setAppliedSubtitlesKey] = useState(subtitlesKey);
  if (subtitlesKey !== appliedSubtitlesKey) {
    setAppliedSubtitlesKey(subtitlesKey);
    if (subtitles.length) {
      setSubtitleOptions(subtitles.map((sub, index) => ({ id: index, label: sub.label, lang: sub.lang })));
      if (selectedSubtitle < 0) setSelectedSubtitle(0);
    }
  }

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;

    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }

    cueCleanupRef.current?.();
    cueCleanupRef.current = null;

    v.pause();
    v.removeAttribute('src');
    v.load();

    setPlaying(false);
    setCurrentTime(0);
    setDuration(0);
    setBuffered(0);
    setHlsError(false);
    setActiveCueText(null);
    setSubtitleOptions(subtitles.map((sub, index) => ({ id: index, label: sub.label, lang: sub.lang })));
    networkRetriesRef.current = 0;
    mediaRetriesRef.current = 0;
    lastPlayheadRef.current = null;
    setResumedAt(null);
    setNextDismissed(false);
    setForceNext(false);

    if (!streamUrl) return;

    // Resume point: the saved spot for this episode, or where the previous
    // source/voice was when it got switched.
    const startAt = getStartAtRef.current?.() ?? null;
    pendingStartRef.current = startAt;
    // Pinned now: by the time this stream is torn down the page may already
    // show another episode, and its position must not be filed under that.
    const loadedKey = positionKeyRef.current;
    if (startAt !== null && startAt >= 30) setResumedAt(startAt);

    if (streamType === 'mp4') {
      // Direct file — native <video> playback uses the browser's built-in
      // decoder instead of MediaSource Extensions, which is far more
      // permissive about codecs than hls.js's strict addSourceBuffer check.
      v.src = streamUrl;
      v.playbackRate = settingsRef.current.speed;
      v.volume = volume;
      v.muted = muted;

      attemptPlay(v);

      setTimeout(() => {
        refreshSubtitleOptionsFromVideo();
        activateSubtitleTrack(selectedSubtitleRef.current);
      }, 500);
    } else if (Hls.isSupported()) {
      pendingStartRef.current = null; // hls.js starts there itself
      const hls = new Hls({
        startPosition: startAt ?? -1,
        enableWorker: true,
        backBufferLength: 60,
        maxBufferLength: 30,
        maxBufferHole: 2,
        manifestLoadingTimeOut: 20000,
        manifestLoadingMaxRetry: 3,
        fragLoadingTimeOut: 20000,
        fragLoadingMaxRetry: 4,
      });

      hls.on(Hls.Events.MANIFEST_PARSED, (_e, data) => {
        v.playbackRate = settingsRef.current.speed;
        v.volume = volume;
        v.muted = muted;

        const levels = data.levels.map((l, i) => ({ height: l.height, index: i }));
        setQualityLevels(levels);
        setSelectedQuality(-1);
        hls.currentLevel = -1;

        setTimeout(() => {
          refreshSubtitleOptionsFromVideo();
          activateSubtitleTrack(selectedSubtitleRef.current);
        }, 300);

        attemptPlay(v);
      });

      hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, (_e, data) => {
        const tracks = data.subtitleTracks || [];

        if (!tracks.length) {
          refreshSubtitleOptionsFromVideo();
          return;
        }

        setSubtitleOptions(
          tracks.map((track, index) => ({
            id: index,
            label: track.name || track.lang || `Subtitles ${index + 1}`,
            lang: track.lang,
          }))
        );

        const nextTrack = selectedSubtitleRef.current >= 0 ? selectedSubtitleRef.current : 0;

        selectedSubtitleRef.current = nextTrack;
        setSelectedSubtitle(nextTrack);
        hls.subtitleTrack = nextTrack;

        setTimeout(() => {
          activateSubtitleTrack(nextTrack);
        }, 300);
      });

      hls.on(Hls.Events.SUBTITLE_TRACK_SWITCH, (_e, data) => {
        if (data.id < 0 && hls.subtitleTracks.length === 0) return;
        selectedSubtitleRef.current = data.id;
        setSelectedSubtitle(data.id);

        setTimeout(() => {
          activateSubtitleTrack(data.id);
        }, 200);
      });

      hls.on(Hls.Events.SUBTITLE_FRAG_PROCESSED, () => {
        setTimeout(() => {
          bindSubtitleCueChange();
          refreshActiveCueText();
        }, 100);
      });

      hls.on(Hls.Events.ERROR, (_e, data) => {
        if (!data.fatal) return;

        if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          console.warn('HLS media error:', data.details, data.reason ?? data.error);
          mediaRetriesRef.current += 1;
          if (mediaRetriesRef.current <= MAX_MEDIA_RETRIES) {
            hls.recoverMediaError();
            return;
          }
        }

        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          networkRetriesRef.current += 1;
          if (networkRetriesRef.current <= MAX_NETWORK_RETRIES) {
            hls.startLoad();
            return;
          }
        }

        setHlsError(true);
        hls.destroy();
        onFatalErrorRef.current?.();
      });

      hls.loadSource(streamUrl);
      hls.attachMedia(v);
      hlsRef.current = hls;
    } else if (v.canPlayType('application/vnd.apple.mpegurl')) {
      v.src = streamUrl;
      v.playbackRate = settingsRef.current.speed;
      v.volume = volume;
      v.muted = muted;

      attemptPlay(v);

      setTimeout(() => {
        refreshSubtitleOptionsFromVideo();
        activateSubtitleTrack(selectedSubtitleRef.current);
      }, 500);
    } else {
      setHlsError(true);
    }

    return () => {
      // Hand the exact position over before this stream goes away, so a
      // source/voice/language switch can carry on from it.
      if (v.currentTime > 0 && v.duration > 0) onPositionLeaveRef.current?.(loadedKey, v.currentTime, v.duration);

      cueCleanupRef.current?.();
      cueCleanupRef.current = null;

      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
    };
  // streamUrl reload must not depend on volume/muted/settings; those are applied separately.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [streamUrl]);

  useEffect(() => {
    activateSubtitleTrack(selectedSubtitle);
  }, [selectedSubtitle, activateSubtitleTrack]);

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;

    const onAddTrack = () => {
      setTimeout(() => {
        refreshSubtitleOptionsFromVideo();
        activateSubtitleTrack(selectedSubtitleRef.current);
      }, 100);
    };

    v.textTracks.addEventListener('addtrack', onAddTrack);

    return () => {
      v.textTracks.removeEventListener('addtrack', onAddTrack);
    };
  }, [activateSubtitleTrack, refreshSubtitleOptionsFromVideo]);

  useEffect(() => {
    const iv = setInterval(() => {
      const v = videoRef.current;
      if (!v || v.paused || !v.duration) return;
      onProgressRef.current?.(v.currentTime, v.duration);
    }, 15000);

    return () => clearInterval(iv);
  }, []);

  useEffect(() => {
    function getPct(clientX: number): number {
      const bar = progressBarRef.current;
      if (!bar) return 0;

      const rect = bar.getBoundingClientRect();
      return Math.max(0, Math.min(100, ((clientX - rect.left) / rect.width) * 100));
    }

    function onMouseMove(e: MouseEvent) {
      if (!isDragging.current) return;
      setDragPct(getPct(e.clientX));
    }

    function onMouseUp(e: MouseEvent) {
      if (!isDragging.current) return;

      isDragging.current = false;
      const pct = getPct(e.clientX);
      setDragPct(null);

      if (durationRef.current > 0) {
        seekTo((pct / 100) * durationRef.current);
      }
    }

    function onTouchMove(e: TouchEvent) {
      if (!isDragging.current || !e.touches[0]) return;

      e.preventDefault();
      setDragPct(getPct(e.touches[0].clientX));
    }

    function onTouchEnd(e: TouchEvent) {
      if (!isDragging.current || !e.changedTouches[0]) return;

      isDragging.current = false;
      const pct = getPct(e.changedTouches[0].clientX);
      setDragPct(null);

      if (durationRef.current > 0) {
        seekTo((pct / 100) * durationRef.current);
      }
    }

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    window.addEventListener('touchmove', onTouchMove, { passive: false });
    window.addEventListener('touchend', onTouchEnd);

    return () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      window.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('touchend', onTouchEnd);
    };
  }, [seekTo]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;

      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;

      if (e.key === ' ') {
        e.preventDefault();
        togglePlay();
      }

      if (e.key === 'ArrowRight') {
        e.preventDefault();
        seek(10);
      }

      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        seek(-10);
      }

      if (e.key === 'N' && e.shiftKey && onNextEpisodeKeyRef.current) {
        e.preventDefault();
        onNextEpisodeKeyRef.current();
      }

      if (e.key === 'f' || e.key === 'F') {
        toggleFs();
      }

      if (e.key === 'm' || e.key === 'M') {
        toggleMute();
      }
    }

    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [seek, toggleFs, toggleMute, togglePlay]);

  // Hide the rest of the page while we cover it (see globals.css). Layout
  // effect so a page swap (next episode) never shows a frame of the site.
  useLayoutEffect(() => {
    if (!fs) return;
    const root = document.documentElement;
    root.classList.add('player-fs');
    return () => root.classList.remove('player-fs');
  }, [fs]);

  // Layout effect: when Next hides this page (Activity) the cleanup runs
  // before paint, so a hidden player never keeps covering the screen.
  useLayoutEffect(() => {
    const sync = () => setFs(isPageFullscreen() || document.fullscreenElement === containerRef.current);
    sync(); // re-sync when the page is shown again
    document.addEventListener('fullscreenchange', sync);
    return () => {
      document.removeEventListener('fullscreenchange', sync);
      setFs(false);
    };
  }, []);

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.playbackRate = settings.speed;
    }
  }, [settings.speed]);

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.volume = volume;
      videoRef.current.muted = muted;
    }
  }, [volume, muted]);

  useEffect(() => {
    return () => {
      clearHideTimer();
      clearNextEpTimer();

      cueCleanupRef.current?.();
      cueCleanupRef.current = null;

      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
    };
  }, [clearHideTimer, clearNextEpTimer]);

  const progress = duration > 0 ? (currentTime / duration) * 100 : 0;
  const buffPct = duration > 0 ? (buffered / duration) * 100 : 0;
  const displayPct = dragPct ?? progress;
  const tooltipPct = dragPct ?? hoverPct;
  const inIntro = !!intro && currentTime >= intro.start && currentTime < intro.end;
  const inOutro = !!outro && currentTime >= outro.start && currentTime < outro.end;
  const ctrlVisible = showControls || !playing || dragPct !== null;
  const canGoNext = !!onNextEpisode && !!hasNextEpisode && !locked;
  // "Credits": from the outro on if AniSkip knows it, else the last minute.
  const inCredits = outro ? currentTime >= outro.start : duration > 0 && duration - currentTime <= 60;
  const showNextCard = canGoNext && !hlsError && (forceNext || (!!streamUrl && (nextEpCount !== null || (inCredits && !nextDismissed))));
  const autoCountdown = nextEpCount !== null && settings.autoNextEp;
  function goNext() {
    cancelNextEp();
    onNextEpisode?.();
  }

  function onBarMouseDown(e: React.MouseEvent<HTMLDivElement>) {
    e.preventDefault();
    if (locked) return;

    const bar = progressBarRef.current;
    if (!bar) return;

    const rect = bar.getBoundingClientRect();
    const pct = Math.max(0, Math.min(100, ((e.clientX - rect.left) / rect.width) * 100));

    isDragging.current = true;
    setDragPct(pct);
  }

  function onBarTouchStart(e: React.TouchEvent<HTMLDivElement>) {
    if (locked) return;
    const bar = progressBarRef.current;
    if (!bar || !e.touches[0]) return;

    const rect = bar.getBoundingClientRect();
    const pct = Math.max(0, Math.min(100, ((e.touches[0].clientX - rect.left) / rect.width) * 100));

    isDragging.current = true;
    setDragPct(pct);
  }

  function onBarMouseMove(e: React.MouseEvent<HTMLDivElement>) {
    if (isDragging.current) return;

    const bar = progressBarRef.current;
    if (!bar) return;

    const rect = bar.getBoundingClientRect();
    setHoverPct(Math.max(0, Math.min(100, ((e.clientX - rect.left) / rect.width) * 100)));
  }

  function onTimeUpdate() {
    const v = videoRef.current;
    if (!v) return;

    const t = v.currentTime;

    // Watch-time stats: count only ordinary forward playback between two
    // updates (they come ~4×/s), so a seek or a jump doesn't add anything.
    const prevT = lastPlayheadRef.current;
    lastPlayheadRef.current = t;
    if (prevT !== null && !v.paused && !v.seeking) {
      const d = t - prevT;
      if (d > 0 && d < 1.5) onPlayedRef.current?.(d);
    }

    if (!isDragging.current) {
      setCurrentTime(t);
    }

    if (v.buffered.length > 0) {
      setBuffered(v.buffered.end(v.buffered.length - 1));
    }

    const s = settingsRef.current;
    const i = introRef.current;
    const o = outroRef.current;

    // A party guest follows the host's skips instead of making its own.
    if (!locked && s.autoSkipIntro && i && t >= i.start && t < i.end) {
      seekTo(i.end);
    }

    if (!locked && s.autoSkipOutro && o && t >= o.start && t < o.end) {
      seekTo(o.end);
    }

    // Fallback for browsers/HLS cases where cuechange is unreliable.
    refreshActiveCueText();
  }

  function handlePlayerAreaClick(e: React.MouseEvent<HTMLDivElement>) {
    const target = e.target as HTMLElement;

    if (
      target.closest('button') ||
      target.closest('input') ||
      target.closest('select') ||
      target.closest('option') ||
      target.closest('[data-control-area]') ||
      target.closest('[data-no-video-toggle]')
    ) {
      return;
    }

    togglePlay();
  }

  return (
    <div
      ref={containerRef}
      onClick={handlePlayerAreaClick}
      data-player-fs={fs || undefined}
      className={`bg-black overflow-hidden select-none ${fs
        ? 'fixed inset-0 z-[2147483000] h-[100dvh] w-screen'
        : 'relative w-full aspect-video rounded-xl border border-[var(--border)]'}`}
      onMouseMove={() => {
        showCtrl();
        if (playing) scheduleHide();
      }}
      // Taps/clicks count as activity too (e.g. spamming reactions without moving the mouse).
      onPointerDown={() => {
        showCtrl();
        if (playing) scheduleHide();
      }}
      onMouseLeave={() => {
        if (playing) setShowControls(false);
        setHoverPct(null);
      }}
    >
      <video
        ref={videoRef}
        className="w-full h-full cursor-pointer"
        crossOrigin="anonymous"
        playsInline
        onPlay={() => {
          setPlaying(true);
          scheduleHide();
        }}
        onPause={() => {
          setPlaying(false);
          showCtrl();

          const v = videoRef.current;
          if (v && v.duration) {
            onProgressRef.current?.(v.currentTime, v.duration);
          }
        }}
        onTimeUpdate={onTimeUpdate}
        onLoadedMetadata={() => {
          const v = videoRef.current!;
          setDuration(v.duration);
          if (Number.isFinite(v.duration)) onDuration?.(v.duration);
          const start = pendingStartRef.current;
          pendingStartRef.current = null;
          if (start !== null && Number.isFinite(v.duration) && start < v.duration - 10) v.currentTime = start;
          v.volume = volume;
          v.muted = muted;
          v.playbackRate = settingsRef.current.speed;

          setTimeout(() => {
            refreshSubtitleOptionsFromVideo();
            activateSubtitleTrack(selectedSubtitleRef.current);
          }, 300);
        }}
        onLoadedData={() => {
          setTimeout(() => {
            refreshSubtitleOptionsFromVideo();
            activateSubtitleTrack(selectedSubtitleRef.current);
          }, 300);
        }}
        onEnded={() => {
          setPlaying(false);
          showCtrl();

          const v = videoRef.current;
          if (v && v.duration) {
            onProgressRef.current?.(v.duration, v.duration);
          }

          if (hasNextEpisode && !locked) {
            startNextEpCountdown();
          }
        }}
        onError={() => {
          // Only relevant for native (mp4) playback — hls.js handles its
          // own errors via Hls.Events.ERROR and doesn't reach the <video>
          // element's native error event for stream-level failures.
          if (streamType !== 'mp4') return;
          console.warn('Native video error:', videoRef.current?.error);
          setHlsError(true);
          onFatalErrorRef.current?.();
        }}
      >
        {subtitles.map((sub, index) => (
          <track
            key={`${sub.src}-${index}`}
            src={sub.src}
            kind="subtitles"
            srcLang={sub.lang}
            label={sub.label}
            default={index === 0}
          />
        ))}
      </video>

      {/* Subtitle overlay */}
      {activeCueText && selectedSubtitle >= 0 && (
        <div className={`absolute left-0 right-0 flex justify-center pointer-events-none px-10 z-10 transition-all duration-150 ${ctrlVisible ? 'bottom-20' : 'bottom-4'}`}>
          <p
            className="text-white text-center text-[28px] sm:text-[26px] font-medium leading-snug max-w-[90%]"
            style={{
              textShadow: '0 1px 4px #000, 0 0 12px rgba(0,0,0,0.9)',
              whiteSpace: 'pre-line',
              background: '#0000004c'
            }}
          >
            {activeCueText}
          </p>
        </div>
      )}

      {/* Big center play button — visible whenever playback isn't running,
          in case even muted autoplay got blocked by the browser */}
      {streamUrl && !playing && !hlsError && !locked && (
        <button
          onClick={togglePlay}
          aria-label="Play"
          className="absolute inset-0 z-10 flex items-center justify-center"
        >
          <span className="w-16 h-16 rounded-full bg-black/60 border border-white/20 flex items-center justify-center transition-all hover:bg-black/75 hover:scale-105">
            <svg className="w-7 h-7 text-white ml-1" fill="currentColor" viewBox="0 0 24 24">
              <path d="M8 5v14l11-7z" />
            </svg>
          </span>
        </button>
      )}

      {/* Placeholder kad nav stream */}
      {!streamUrl && !hlsError && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 pointer-events-none">
          <svg className="w-16 h-16 text-white/10" fill="currentColor" viewBox="0 0 24 24">
            <path d="M8 5v14l11-7z" />
          </svg>
          <p className="text-white/20 text-sm">Izvēlies translāciju zemāk</p>
        </div>
      )}

      {/* HLS kļūda */}
      {hlsError && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 pointer-events-none">
          <svg className="w-10 h-10 text-[var(--primary)]/50" fill="currentColor" viewBox="0 0 24 24">
            <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z" />
          </svg>
          <p className="text-white/40 text-sm">Nevar ielādēt video</p>
        </div>
      )}

      {/* Skip intro */}
      {inIntro && !settings.autoSkipIntro && !locked && (
        <button
          onClick={() => {
            if (introRef.current) seekTo(introRef.current.end);
          }}
          className="absolute top-4 right-4 z-20 flex items-center gap-2 bg-black/75 border border-white/20 backdrop-blur-sm text-white text-sm font-medium px-4 py-2 rounded-lg hover:bg-[var(--primary)] hover:border-[var(--primary)] transition-all"
        >
          Izlaist intro
          <svg className="w-4 h-4" fill="currentColor" viewBox="0 0 24 24">
            <path d="M6 18l8.5-6L6 6v12zm2-8.14L11.03 12 8 14.14V9.86zM16 6h2v12h-2z" />
          </svg>
        </button>
      )}

      {/* Skip outro */}
      {inOutro && !settings.autoSkipOutro && !locked && (
        <button
          onClick={() => {
            if (outroRef.current) seekTo(outroRef.current.end);
          }}
          className="absolute top-4 right-4 z-20 flex items-center gap-2 bg-black/75 border border-white/20 backdrop-blur-sm text-white text-sm font-medium px-4 py-2 rounded-lg hover:bg-[var(--primary)] hover:border-[var(--primary)] transition-all"
        >
          Izlaist outro
          <svg className="w-4 h-4" fill="currentColor" viewBox="0 0 24 24">
            <path d="M6 18l8.5-6L6 6v12zm2-8.14L11.03 12 8 14.14V9.86zM16 6h2v12h-2z" />
          </svg>
        </button>
      )}

      {/* Nākamā epizode */}
      {resumedAt !== null && (
        <div data-no-video-toggle className="absolute left-1/2 top-4 z-20 flex -translate-x-1/2 items-center gap-3 rounded-full border border-white/15 bg-black/75 py-1.5 pl-4 pr-1.5 text-[13px] text-white backdrop-blur-sm">
          <span>Resumed at {formatClockTime(resumedAt)}</span>
          <button type="button"
            onClick={() => { seekTo(0); setResumedAt(null); }}
            className="rounded-full bg-white/15 px-3 py-1 font-semibold transition-colors hover:bg-[var(--primary)]">
            Start over
          </button>
        </div>
      )}

      {typeof overlay === 'function' ? overlay({ controlsVisible: ctrlVisible }) : overlay}

      {showNextCard && (
        // Netflix-style "up next": during the outro / last minute, and with
        // the countdown once the episode ends. Inside the player, so it's
        // there in fullscreen — and the next episode opens in fullscreen too.
        <div data-no-video-toggle
          className={`absolute right-4 z-20 flex w-[min(360px,calc(100%-32px))] gap-3 rounded-xl border border-white/15 bg-black/85 p-2.5 text-white backdrop-blur-sm transition-[bottom] duration-300 ${ctrlVisible ? 'bottom-24' : 'bottom-6'}`}>
          {nextEpisode?.image && (
            <div className="relative aspect-video w-28 shrink-0 overflow-hidden rounded-md bg-white/10">
              <Image src={nextEpisode.image} alt="" fill unoptimized sizes="112px" className="object-cover" />
            </div>
          )}
          <div className="flex min-w-0 flex-1 flex-col justify-between gap-2">
            <div className="min-w-0">
              <p className="m-0 text-[11px] font-bold uppercase tracking-wider text-white/60">
                {autoCountdown ? W.nextIn(nextEpCount!) : W.nextEpisode}
              </p>
              <p className="m-0 truncate text-sm font-semibold">
                {nextEpisode ? `${nextEpisode.label}${nextEpisode.title ? ` · ${nextEpisode.title}` : ''}` : W.nextEpisode}
              </p>
            </div>
            <div className="flex gap-2">
              <button type="button" onClick={goNext}
                className="relative flex h-8 items-center gap-1.5 overflow-hidden rounded-md bg-white px-3 text-[13px] font-bold text-black transition-colors hover:bg-white/85">
                {autoCountdown && (
                  <span aria-hidden="true" className="absolute inset-y-0 left-0 bg-black/15 transition-[width] duration-1000 ease-linear"
                    style={{ width: `${((5 - nextEpCount!) / 5) * 100}%` }} />
                )}
                <svg className="relative h-3.5 w-3.5" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z" /></svg>
                <span className="relative">{W.playNext}</span>
              </button>
              <button type="button" onClick={() => { cancelNextEp(); setNextDismissed(true); setForceNext(false); }}
                className="h-8 rounded-md bg-white/10 px-3 text-[13px] transition-colors hover:bg-white/20">
                {autoCountdown ? W.cancel : W.dismiss}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Controls */}
      <div
        className={`absolute inset-0 flex flex-col justify-end transition-opacity duration-300 ${ctrlVisible ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}
      >
        <div
          data-control-area
          className="bg-gradient-to-t from-black/90 via-black/40 to-transparent px-4 pb-4 pt-16"
        >

          {/* Progress bar */}
          <div
            ref={progressBarRef}
            className={`relative flex items-center h-4 mb-2.5 ${locked ? 'cursor-default pointer-events-none' : 'cursor-pointer'} group/bar ${dragPct !== null ? '[&_[data-bar]]:h-1.5 [&_[data-thumb]]:opacity-100 [&_[data-thumb]]:scale-100' : ''}`}
            onMouseDown={onBarMouseDown}
            onMouseMove={onBarMouseMove}
            onMouseLeave={() => setHoverPct(null)}
            onTouchStart={onBarTouchStart}
          >
            {/* Tooltip */}
            {tooltipPct !== null && duration > 0 && (
              <div
                className="absolute -top-7 -translate-x-1/2 bg-black/90 text-white text-xs font-medium px-2 py-0.5 rounded pointer-events-none whitespace-nowrap z-10"
                style={{ left: `${tooltipPct}%` }}
              >
                {fmt((tooltipPct / 100) * duration)}
              </div>
            )}

            {/* Track */}
            <div
              data-bar
              className="absolute inset-x-0 top-1/2 -translate-y-1/2 h-1 group-hover/bar:h-1.5 bg-white/20 rounded-full transition-[height] overflow-visible"
            >
              {/* Buffered */}
              <div className="absolute inset-y-0 left-0 bg-white/25 rounded-full pointer-events-none" style={{ width: `${buffPct}%` }} />

              {/* Intro marker */}
              {intro && duration > 0 && (
                <div
                  className="absolute inset-y-0 bg-yellow-400/50 pointer-events-none rounded-full"
                  style={{
                    left: `${(intro.start / duration) * 100}%`,
                    width: `${((intro.end - intro.start) / duration) * 100}%`,
                  }}
                />
              )}

              {/* Outro marker */}
              {outro && duration > 0 && (
                <div
                  className="absolute inset-y-0 bg-sky-400/50 pointer-events-none rounded-full"
                  style={{
                    left: `${(outro.start / duration) * 100}%`,
                    width: `${((outro.end - outro.start) / duration) * 100}%`,
                  }}
                />
              )}

              {/* Progress fill */}
              <div className="absolute inset-y-0 left-0 bg-[var(--primary)] rounded-full pointer-events-none" style={{ width: `${displayPct}%` }} />
            </div>

            {/* Thumb */}
            <div
              data-thumb
              className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-4 h-4 bg-white rounded-full shadow-lg pointer-events-none opacity-0 scale-75 group-hover/bar:opacity-100 group-hover/bar:scale-100 transition-[opacity,transform] z-10"
              style={{ left: `${displayPct}%` }}
            />
          </div>

          {/* Buttons */}
          <div className="flex items-center gap-2">
            <button onClick={togglePlay} className="text-white hover:text-[var(--primary)] transition-colors shrink-0">
              {playing ? (
                <svg className="w-6 h-6" fill="currentColor" viewBox="0 0 24 24">
                  <path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z" />
                </svg>
              ) : (
                <svg className="w-6 h-6" fill="currentColor" viewBox="0 0 24 24">
                  <path d="M8 5v14l11-7z" />
                </svg>
              )}
            </button>

            {!locked && (
              <>
                <button onClick={() => seek(-10)} className="text-white/60 hover:text-white text-xs font-bold transition-colors">-10</button>
                <button onClick={() => seek(10)} className="text-white/60 hover:text-white text-xs font-bold transition-colors">+10</button>
              </>
            )}

            {canGoNext && (
              <button type="button" onClick={goNext}
                aria-label={nextEpisode ? `${W.nextEpisode}: ${nextEpisode.label}` : W.nextEpisode}
                title={`${nextEpisode ? `${W.nextEpisode}: ${nextEpisode.label}` : W.nextEpisode} (Shift+N)`}
                className="text-white/60 hover:text-white transition-colors shrink-0">
                <svg className="w-5 h-5" fill="currentColor" viewBox="0 0 24 24"><path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z" /></svg>
              </button>
            )}

            <div className="flex items-center gap-1.5 group/vol">
              <button onClick={toggleMute} className="text-white/60 hover:text-white transition-colors shrink-0">
                {muted || volume === 0 ? (
                  <svg className="w-5 h-5" fill="currentColor" viewBox="0 0 24 24">
                    <path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z" />
                  </svg>
                ) : (
                  <svg className="w-5 h-5" fill="currentColor" viewBox="0 0 24 24">
                    <path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02z" />
                  </svg>
                )}
              </button>

              <div className="w-0 overflow-hidden group-hover/vol:w-20 transition-all duration-200">
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={muted ? 0 : volume}
                  onChange={e => setVol(Number(e.target.value))}
                  className="w-20 h-1 accent-[var(--primary)] cursor-pointer block"
                />
              </div>
            </div>

            <span className="text-white/50 text-xs tabular-nums shrink-0">
              {fmt(currentTime)} / {fmt(duration)}
            </span>

            <div className="flex-1" />


            <div className="relative shrink-0">
              <button
                onClick={e => {
                  e.stopPropagation();
                  setShowSettings(s => !s);
                }}
                className={`transition-colors ${showSettings ? 'text-white' : 'text-white/60 hover:text-white'}`}
              >
                <svg className="w-5 h-5" fill="currentColor" viewBox="0 0 24 24">
                  <path d="M19.14,12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58c.18-.14.23-.41.12-.61l-1.92-3.32c-.12-.22-.37-.29-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94L14.4,2.81C14.36,2.57,14.16,2.4,13.92,2.4H10.08c-.24,0-.43.17-.47.41L9.25,5.35C8.66,5.59,8.12,5.92,7.63,6.29L5.24,5.33c-.22-.08-.47,0-.59.22L2.74,8.87c-.12.21-.08.47.12.61l2.03,1.58C4.84,11.36,4.8,11.69,4.8,12s.02.64.07.94L2.84,14.52c-.18.14-.23.41-.12.61l1.92,3.32c.12.22.37.29.59.22l2.39-.96c.5.38,1.03.7,1.62.94l.36,2.54c.05.24.24.41.48.41h3.84c.24,0,.44-.17.47-.41l.36-2.54c.59-.24,1.13-.56,1.62-.94l2.39.96c.22.08.47,0,.59-.22l1.92-3.32c.12-.22.07-.47-.12-.61L19.14,12.94zM12,15.6c-1.98,0-3.6-1.62-3.6-3.6s1.62-3.6,3.6-3.6 3.6,1.62 3.6,3.6S13.98,15.6,12,15.6z" />
                </svg>
              </button>

              {showSettings && (
                <div
                  className="absolute bottom-9 right-0 bg-[var(--surface)] border border-[var(--border)] rounded-xl p-4 w-60 shadow-2xl z-30"
                  onClick={e => e.stopPropagation()}
                >
                  <p className="text-xs text-[var(--foreground)]/40 uppercase tracking-widest mb-2 font-semibold">Iestatījumi</p>

                  {([
                    ['autoSkipIntro', 'Auto intro izlaišana'],
                    ['autoSkipOutro', 'Auto outro izlaišana'],
                    ['autoNextEp', 'Auto nākamā epizode'],
                  ] as [keyof Omit<Settings, 'speed'>, string][]).map(([key, label]) => (
                    <div key={key} className="flex items-center justify-between py-2 border-b border-[var(--border)] last:border-0">
                      <span className="text-sm text-[var(--foreground)]/70">{label}</span>
                      <Toggle checked={settings[key]} onChange={() => setSettings(s => ({ ...s, [key]: !s[key] }))} />
                    </div>
                  ))}

                  {qualityLevels.length > 0 && (
                    <div className="pt-2 border-b border-[var(--border)] pb-3">
                      <p className="text-xs text-[var(--foreground)]/40 mb-2">Kvalitāte</p>
                      <div className="flex gap-1 flex-wrap">
                        <button
                          onClick={() => { setSelectedQuality(-1); if (hlsRef.current) hlsRef.current.currentLevel = -1; }}
                          className={`px-2 py-1 rounded text-xs font-medium transition-colors ${selectedQuality === -1 ? 'bg-[var(--primary)] text-white' : 'bg-[var(--surface-2)] text-[var(--foreground)]/60 hover:text-[var(--foreground)]'}`}
                        >Auto</button>
                        {[...qualityLevels].reverse().map(q => (
                          <button
                            key={q.index}
                            onClick={() => { setSelectedQuality(q.index); if (hlsRef.current) hlsRef.current.currentLevel = q.index; }}
                            className={`px-2 py-1 rounded text-xs font-medium transition-colors ${selectedQuality === q.index ? 'bg-[var(--primary)] text-white' : 'bg-[var(--surface-2)] text-[var(--foreground)]/60 hover:text-[var(--foreground)]'}`}
                          >{q.height}p</button>
                        ))}
                      </div>
                    </div>
                  )}

                  {subtitleOptions.length > 0 && (
                    <div className="pt-2 border-b border-[var(--border)] pb-3">
                      <p className="text-xs text-[var(--foreground)]/40 mb-2">Subtitri</p>
                      <select
                        value={selectedSubtitle}
                        onChange={e => setSelectedSubtitle(Number(e.target.value))}
                        className="w-full bg-[var(--surface-2)] border border-[var(--border)] text-[var(--foreground)] text-xs rounded-md px-2 py-1.5 focus:outline-none cursor-pointer"
                      >
                        <option value={-1}>Izslēgti</option>
                        {subtitleOptions.map(option => (
                          <option key={`${option.id}-${option.label}`} value={option.id}>
                            {option.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  {!partyMode && <div className="pt-2">
                    <p className="text-xs text-[var(--foreground)]/40 mb-2">Ātrums</p>
                    <div className="flex gap-1 flex-wrap">
                      {SPEEDS.map(s => (
                        <button
                          key={s}
                          onClick={() => setSettings(st => ({ ...st, speed: s }))}
                          className={`px-2 py-1 rounded text-xs font-medium transition-colors ${settings.speed === s ? 'bg-[var(--primary)] text-white' : 'bg-[var(--surface-2)] text-[var(--foreground)]/60 hover:text-[var(--foreground)]'}`}
                        >
                          {s}x
                        </button>
                      ))}
                    </div>
                  </div>}
                </div>
              )}
            </div>

            <button onClick={toggleFs} className="text-white/60 hover:text-white transition-colors shrink-0">
              {fs ? (
                <svg className="w-5 h-5" fill="currentColor" viewBox="0 0 24 24">
                  <path d="M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z" />
                </svg>
              ) : (
                <svg className="w-5 h-5" fill="currentColor" viewBox="0 0 24 24">
                  <path d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z" />
                </svg>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
