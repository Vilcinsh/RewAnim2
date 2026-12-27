'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { strings } from '@/lib/strings';
import type { Rewind } from '@/lib/rewind';

const R = strings.rewind;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const PERSONAS: Record<string, string> = {
  Action: 'Adrenaline junkie ⚡', Adventure: 'Explorer 🧭', Comedy: 'Professional laugher 😂',
  Drama: 'Feels collector 😭', Fantasy: 'Isekai traveller 🗡️', Romance: 'Hopeless romantic 💘',
  'Slice of Life': 'Cozy enjoyer ☕', 'Sci-Fi': 'Future seeker 🚀', Horror: 'Fearless 👻',
  Mystery: 'Detective 🔍', Sports: 'Team player 🏆', Psychological: 'Mind bender 🧠',
  Supernatural: 'Spirit seeker 🔮', Mecha: 'Pilot 🤖', Music: 'Idol fan 🎤', Ecchi: 'Fan service enjoyer 😳',
  Thriller: 'Edge-of-seat watcher 😰', 'Mahou Shoujo': 'Magical girl ✨',
};
const persona = (genre: string | undefined) => (genre && PERSONAS[genre]) || 'Anime enjoyer 🍿';

const h1 = (s: number) => (s / 3600 >= 10 ? Math.round(s / 3600).toString() : (s / 3600).toFixed(1));
const fmtDay = (d: string) => {
  const [, m, day] = d.split('-').map(Number);
  return `${day} ${MONTHS_LONG[m - 1]}`;
};

/** Counts up to `to` when shown (straight to it with reduced motion). */
function CountUp({ to, decimals = 0 }: { to: number; decimals?: number }) {
  const [v, setV] = useState(0);
  useEffect(() => {
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let raf = 0;
    const start = performance.now();
    const tick = (now: number) => {
      const p = reduce ? 1 : Math.min(1, (now - start) / 1400);
      setV(to * (1 - Math.pow(1 - p, 3)));
      if (p < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [to]);
  return <>{v.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}</>;
}

function Bars({ values, labels, highlight }: { values: number[]; labels: string[]; highlight?: number }) {
  const max = Math.max(...values, 1);
  return (
    <div className="flex h-36 w-full items-end gap-1" aria-hidden="true">
      {values.map((v, i) => (
        <div key={i} className="flex min-w-0 flex-1 flex-col items-center gap-1">
          <div className={`rewind-bar w-full rounded-t-[3px] ${i === highlight ? 'bg-white' : 'bg-white/35'}`}
            style={{ height: `${Math.max(3, (v / max) * 100)}%`, animationDelay: `${i * 35}ms` }} />
          {labels[i] && <span className="text-[10px] text-white/60">{labels[i]}</span>}
        </div>
      ))}
    </div>
  );
}

type Slide = { key: string; bg: string; body: React.ReactNode };

export default function RewindStory({ data }: { data: Rewind }) {
  const slides = useMemo<Slide[]>(() => buildSlides(data), [data]);
  const [i, setI] = useState(0);
  const go = useCallback((d: number) => setI(x => Math.max(0, Math.min(slides.length - 1, x + d))), [slides.length]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'ArrowRight' || e.key === ' ') { e.preventDefault(); go(1); }
      if (e.key === 'ArrowLeft') { e.preventDefault(); go(-1); }
    }
    window.addEventListener('keydown', onKey);
    const root = document.documentElement;
    root.style.overflow = 'hidden';
    return () => { window.removeEventListener('keydown', onKey); root.style.overflow = ''; };
  }, [go]);

  // Swipe on touch screens.
  const touchX = useRef<number | null>(null);

  const slide = slides[i];
  return (
    <div className="fixed inset-0 z-[90] flex items-center justify-center overflow-hidden text-white transition-[background] duration-700"
      style={{ background: slide.bg }}
      onTouchStart={e => { touchX.current = e.touches[0]?.clientX ?? null; }}
      onTouchEnd={e => {
        const x0 = touchX.current; touchX.current = null;
        const x1 = e.changedTouches[0]?.clientX;
        if (x0 != null && x1 != null && Math.abs(x1 - x0) > 50) go(x1 < x0 ? 1 : -1);
      }}>
      {/* Progress */}
      <div className="absolute inset-x-0 flex gap-1 px-4" style={{ top: 'calc(env(safe-area-inset-top, 0px) + 12px)' }}>
        {slides.map((s, n) => (
          <span key={s.key} className="h-1 flex-1 overflow-hidden rounded-full bg-white/25">
            <span className={`block h-full rounded-full bg-white transition-[width] duration-500 ${n <= i ? 'w-full' : 'w-0'}`} />
          </span>
        ))}
      </div>
      <Link href="/dashboard" aria-label={R.close}
        className="absolute right-3 z-10 flex h-11 w-11 items-center justify-center rounded-full text-2xl text-white/80 hover:bg-white/10 hover:text-white"
        style={{ top: 'calc(env(safe-area-inset-top, 0px) + 22px)' }}>×</Link>

      {/* Tap zones: left = back, right = next */}
      <button type="button" aria-label={R.prev} onClick={() => go(-1)} disabled={i === 0}
        className="absolute inset-y-0 left-0 z-[1] w-1/3 cursor-w-resize disabled:cursor-default" />
      <button type="button" aria-label={R.next} onClick={() => go(1)} disabled={i === slides.length - 1}
        className="absolute inset-y-0 right-0 z-[1] w-2/3 cursor-e-resize disabled:cursor-default" />

      <div key={slide.key} className="rewind-in pointer-events-none relative z-[2] flex w-full max-w-[460px] flex-col items-start gap-4 px-7 [&_a]:pointer-events-auto">
        {slide.body}
      </div>

      {i === 0 && <p className="absolute bottom-6 m-0 text-xs text-white/60" style={{ marginBottom: 'env(safe-area-inset-bottom, 0px)' }}>{R.tapHint}</p>}
    </div>
  );
}

function buildSlides(d: Rewind): Slide[] {
  const k = (t: string) => <p className="m-0 text-sm font-bold uppercase tracking-[2px] text-white/70">{t}</p>;
  const big = 'm-0 text-[clamp(56px,16vw,104px)] font-black leading-[0.9] tracking-[-2px]';
  const line = 'm-0 text-lg leading-snug text-white/90';
  const slides: Slide[] = [];

  slides.push({
    key: 'intro', bg: 'radial-gradient(120% 90% at 20% 10%, #e50914 0%, #5b0a3c 45%, #120b1f 100%)',
    body: <>
      {k(R.introKicker(d.year))}
      <h1 className="m-0 text-[clamp(40px,11vw,64px)] font-black leading-[1] tracking-[-1px]">{R.introTitle(d.username)}</h1>
      <p className={line}>{d.totalSeconds > 0 ? R.introSub : R.empty(d.year)}</p>
    </>,
  });
  if (d.totalSeconds <= 0) return slides;

  const hours = d.totalSeconds / 3600;
  slides.push({
    key: 'hours', bg: 'linear-gradient(160deg, #1e3a8a 0%, #7c3aed 55%, #db2777 100%)',
    body: <>
      {k(R.hoursKicker)}
      <p className={big}><CountUp to={hours} decimals={hours < 10 ? 1 : 0} /></p>
      <p className="m-0 text-2xl font-bold">{R.hoursUnit}</p>
      <p className={line}>{hours >= 24 ? R.hoursDays((hours / 24).toFixed(1)) : R.hoursFilms(Math.max(1, Math.round(hours / 2)))}</p>
      <p className={line}>{R.activeDays(d.activeDays)}</p>
    </>,
  });

  slides.push({
    key: 'numbers', bg: 'linear-gradient(200deg, #0f766e 0%, #155e75 50%, #0b1220 100%)',
    body: <>
      {k(R.numbersKicker)}
      {[
        [d.animeCount, R.numAnime],
        [d.episodesFinished, R.numEpisodes],
        ...(d.seriesCompleted > 0 ? [[d.seriesCompleted, R.numSeries] as const] : []),
      ].map(([n, label]) => (
        <div key={label} className="flex items-baseline gap-3">
          <span className="text-[clamp(44px,12vw,72px)] font-black leading-none"><CountUp to={n as number} /></span>
          <span className="text-xl font-semibold text-white/85">{label}</span>
        </div>
      ))}
    </>,
  });

  const [top, ...rest] = d.topAnime;
  if (top) {
    slides.push({
      key: 'top', bg: 'linear-gradient(170deg, #7c2d12 0%, #b45309 45%, #1c1917 100%)',
      body: <>
        {k(R.topKicker)}
        <div className="flex items-end gap-4">
          {top.cover && (
            <span className="relative aspect-[2/3] w-32 shrink-0 overflow-hidden rounded-xl shadow-2xl">
              <Image src={top.cover} alt="" fill unoptimized sizes="128px" className="object-cover" />
            </span>
          )}
          <div className="flex flex-col gap-1">
            <p className="m-0 text-[28px] font-black leading-tight">{top.title}</p>
            <p className="m-0 text-white/80">{R.topHours(h1(top.seconds))}</p>
          </div>
        </div>
        {rest.length > 0 && <>
          <p className="m-0 mt-2 text-xs font-bold uppercase tracking-[1.5px] text-white/60">{R.topRest}</p>
          <ol className="m-0 flex w-full list-none flex-col gap-2 p-0">
            {rest.map((a, n) => (
              <li key={a.animeId} className="flex items-center gap-3">
                <span className="w-5 text-right font-black text-white/60">{n + 2}</span>
                {a.cover && <span className="relative h-12 w-8 shrink-0 overflow-hidden rounded"><Image src={a.cover} alt="" fill unoptimized sizes="32px" className="object-cover" /></span>}
                <span className="min-w-0 flex-1 truncate font-semibold">{a.title}</span>
                <span className="text-sm text-white/70">{h1(a.seconds)} h</span>
              </li>
            ))}
          </ol>
        </>}
      </>,
    });
  }

  if (d.topGenres.length) {
    const g = d.topGenres[0];
    slides.push({
      key: 'genre', bg: 'linear-gradient(150deg, #4c1d95 0%, #be185d 60%, #1f0a1a 100%)',
      body: <>
        {k(R.genreKicker)}
        <h2 className="m-0 text-[clamp(36px,10vw,56px)] font-black leading-[1.05]">{persona(g.genre)}</h2>
        <p className={line}>{R.genreSub(g.genre, Math.round(g.share * 100))}</p>
        <div className="flex w-full flex-col gap-2">
          {d.topGenres.map((x, n) => (
            <div key={x.genre} className="flex items-center gap-3">
              <span className="w-28 shrink-0 truncate text-sm font-semibold">{x.genre}</span>
              <span className="h-2.5 flex-1 overflow-hidden rounded-full bg-white/20">
                <span className="rewind-grow block h-full rounded-full bg-white" style={{ width: `${Math.round((x.share / d.topGenres[0].share) * 100)}%`, animationDelay: `${n * 90}ms` }} />
              </span>
              <span className="w-10 text-right text-sm text-white/75">{Math.round(x.share * 100)}%</span>
            </div>
          ))}
        </div>
      </>,
    });
  }

  const bestMonth = d.months.indexOf(Math.max(...d.months));
  slides.push({
    key: 'rhythm', bg: 'linear-gradient(180deg, #064e3b 0%, #047857 45%, #052e16 100%)',
    body: <>
      {k(R.rhythmKicker)}
      <p className="m-0 text-[28px] font-black leading-tight">{R.bestMonth(MONTHS_LONG[bestMonth])}</p>
      <Bars values={d.months} labels={MONTHS.map(m => m[0])} highlight={bestMonth} />
      {d.bestDay && <p className={line}>{R.bestDay(fmtDay(d.bestDay.day), h1(d.bestDay.seconds), d.bestDay.episodes)}</p>}
      {d.longestStreak > 1 && <p className={line}>{R.streak(d.longestStreak)}</p>}
    </>,
  });

  if (d.hours) {
    const peak = d.hours.indexOf(Math.max(...d.hours));
    const night = d.hours.slice(0, 5).reduce((a, b) => a + b, 0) + d.hours[23];
    const morning = d.hours.slice(5, 11).reduce((a, b) => a + b, 0);
    const total = d.hours.reduce((a, b) => a + b, 0) || 1;
    const type = night / total > 0.3 ? 'Night owl 🦉' : morning / total > 0.3 ? 'Early bird 🐦' : peak >= 18 ? 'Prime-time viewer 📺' : 'Daytime binger ☀️';
    slides.push({
      key: 'clock', bg: 'linear-gradient(180deg, #0b1026 0%, #1e1b4b 55%, #312e81 100%)',
      body: <>
        {k(R.clockKicker)}
        <h2 className="m-0 text-[clamp(36px,10vw,56px)] font-black leading-[1.05]">{type}</h2>
        <p className={line}>{R.peak(`${String(peak).padStart(2, '0')}:00`)}</p>
        <Bars values={d.hours} labels={d.hours.map((_, n) => (n % 6 === 0 ? String(n) : ''))} highlight={peak} />
      </>,
    });
  }

  if (d.friends.length > 1) {
    const rank = d.friends.findIndex(f => f.you) + 1;
    const max = d.friends[0].seconds || 1;
    const ahead = rank > 1 ? d.friends[rank - 2] : null;
    const me = d.friends[rank - 1];
    slides.push({
      key: 'friends', bg: 'linear-gradient(160deg, #831843 0%, #e50914 50%, #450a0a 100%)',
      body: <>
        {k(R.friendsKicker)}
        <p className="m-0 text-[clamp(40px,11vw,64px)] font-black leading-none">{R.rank(rank, d.friends.length)}</p>
        <div className="flex w-full flex-col gap-2.5">
          {d.friends.slice(0, 6).map((f, n) => (
            <div key={f.name} className="flex items-center gap-3">
              <span className="w-5 text-right font-black text-white/60">{n + 1}</span>
              <span className={`w-24 shrink-0 truncate ${f.you ? 'font-black' : 'font-semibold text-white/85'}`}>{f.name}</span>
              <span className="h-2.5 flex-1 overflow-hidden rounded-full bg-white/20">
                <span className={`rewind-grow block h-full rounded-full ${f.you ? 'bg-white' : 'bg-white/55'}`} style={{ width: `${(f.seconds / max) * 100}%`, animationDelay: `${n * 90}ms` }} />
              </span>
              <span className="w-12 text-right text-sm text-white/75">{h1(f.seconds)} h</span>
            </div>
          ))}
        </div>
        <p className={line}>{ahead && me ? R.ahead(ahead.name, h1(ahead.seconds - me.seconds)) : R.leader}</p>
      </>,
    });
  }

  if (d.party) {
    slides.push({
      key: 'party', bg: 'linear-gradient(160deg, #9a3412 0%, #ea580c 45%, #431407 100%)',
      body: <>
        {k(R.partyKicker)}
        <p className="m-0 text-[clamp(40px,11vw,64px)] font-black leading-none">{R.partyCount(d.party.count)}</p>
        <p className="m-0 text-2xl font-bold">{R.partyHours(h1(d.party.seconds))}</p>
        {d.party.buddy && <p className={line}>{R.partyBuddy(d.party.buddy.name, d.party.buddy.times)}</p>}
      </>,
    });
  }

  if (d.reactions) {
    const [fav] = d.reactions.top;
    slides.push({
      key: 'reactions', bg: 'linear-gradient(160deg, #713f12 0%, #ca8a04 50%, #1c1917 100%)',
      body: <>
        {k(R.reactKicker)}
        <p className="m-0 text-[120px] leading-none">{fav.emoji}</p>
        <p className="m-0 text-2xl font-bold">{R.reactFav} · {fav.n.toLocaleString('en-US')}×</p>
        <p className={line}>{R.reactTotal(d.reactions.total)}</p>
      </>,
    });
  }

  if (d.watchlist.added > 0) {
    const ratio = d.watchlist.started / d.watchlist.added;
    slides.push({
      key: 'watchlist', bg: 'linear-gradient(160deg, #1f2937 0%, #4b5563 50%, #111827 100%)',
      body: <>
        {k(R.watchlistKicker)}
        <p className="m-0 text-[28px] font-black leading-tight">{R.watchlistLine(d.watchlist.added, d.watchlist.started)}</p>
        <p className={line}>{ratio >= 0.6 ? R.watchlistGood : R.watchlistBad}</p>
      </>,
    });
  }

  const rank = d.friends.findIndex(f => f.you) + 1;
  slides.push({
    key: 'summary', bg: 'radial-gradient(120% 90% at 80% 0%, #e50914 0%, #3b0764 50%, #0b0b12 100%)',
    body: <>
      <div className="w-full rounded-3xl border border-white/20 bg-black/35 p-6 shadow-2xl backdrop-blur-md">
        <p className="m-0 text-xs font-bold uppercase tracking-[2px] text-white/70">{R.summaryKicker(d.year)}</p>
        <p className="m-0 mt-1 text-[28px] font-black">{d.username}</p>
        <div className="mt-4 flex gap-4">
          {top?.cover && (
            <span className="relative aspect-[2/3] w-24 shrink-0 overflow-hidden rounded-lg">
              <Image src={top.cover} alt="" fill unoptimized sizes="96px" className="object-cover" />
            </span>
          )}
          <dl className="m-0 grid flex-1 grid-cols-1 gap-2 text-sm">
            <div><dt className="text-white/60">{R.sumHours}</dt><dd className="m-0 text-2xl font-black">{h1(d.totalSeconds)}</dd></div>
            {top && <div><dt className="text-white/60">{R.sumTop}</dt><dd className="m-0 line-clamp-2 font-bold">{top.title}</dd></div>}
          </dl>
        </div>
        <dl className="m-0 mt-4 grid grid-cols-2 gap-3 text-sm">
          {d.topGenres[0] && <div><dt className="text-white/60">{R.sumGenre}</dt><dd className="m-0 font-bold">{d.topGenres[0].genre}</dd></div>}
          {d.friends.length > 1 && <div><dt className="text-white/60">{R.sumRank}</dt><dd className="m-0 font-bold">#{rank} / {d.friends.length}</dd></div>}
          <div className="col-span-2"><dt className="text-white/60">{R.sumType}</dt><dd className="m-0 font-bold">{persona(d.topGenres[0]?.genre)}</dd></div>
        </dl>
      </div>
      <p className="m-0 w-full text-center text-sm text-white/75">{R.screenshot}</p>
    </>,
  });

  return slides;
}
