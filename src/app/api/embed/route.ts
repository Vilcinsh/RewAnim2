import { auth } from '@/lib/auth';
import { getAniZip } from '@/lib/anizip';
import { fetchWithTimeout } from '@/lib/fetch-timeout';
import { NextRequest, NextResponse } from 'next/server';

// Third-party embed players for the EN tab (list adapted from Streambert's
// source roster). Like MegaPlay these are used as iframes — their own
// player, nothing extracted. Only VidRift can be driven in a watch party
// (documented postMessage API); the others play unsynced there.
//
// Vidnest and VidRift have real anime routes (AniList id + sub/dub). The rest address a
// show by TMDB id + season/episode; ani.zip supplies both (TVDB numbering,
// which TMDB matches for most anime — not all, so these are fallbacks).

type Provider = {
  /** Only offered for these languages. */
  langs: ('sub' | 'dub')[];
  anime?: (anilistId: number, ep: number, lang: 'sub' | 'dub') => string;
  /** AniList-addressed movie (no episode); else `anime` is used for movies too. */
  animeMovie?: (anilistId: number, lang: 'sub' | 'dub') => string;
  tv?: (tmdbId: string, season: number, ep: number) => string;
  /** The anime URL is a redirect that drops query params: follow it here, then add ours. */
  resolveRedirect?: boolean;
  movie?: (tmdbId: string) => string;
  params?: Record<string, string>;
  /** Added only for the sub version: on a dub they switch the player back to sub. */
  subParams?: Record<string, string>;
};

const PROVIDERS: Record<string, Provider> = {
  vidnest: {
    langs: ['sub', 'dub'],
    anime: (id, ep, lang) => `https://vidnest.fun/anime/${id}/${ep}/${lang}`,
  },
  vidsrc: {
    langs: ['sub'],
    tv: (id, s, e) => `https://vsembed.su/embed/tv/${id}/${s}/${e}`,
    movie: id => `https://vsembed.su/embed/movie/${id}`,
    params: { autoplay: '1', ds_lang: 'en' },
  },
  vidfast: {
    langs: ['sub'],
    tv: (id, s, e) => `https://vidfast.vc/tv/${id}/${s}/${e}`,
    movie: id => `https://vidfast.vc/movie/${id}`,
    params: { autoPlay: 'true', title: 'true', theme: 'e50914', sub: 'en' },
  },
  // VidRift: AniList route (sub, or dub with ?dub=1) and a documented
  // postMessage API — the one embed a watch party can drive (vidriftBridge.ts).
  // autonext=0: our page decides about the next episode. fs=parent: its
  // fullscreen button asks us, so the party overlay comes along. Its AniList
  // URL answers with a redirect to its TMDB URL that drops every other query
  // param (autonext=0 included — the player then wandered off to its own next
  // episode), so the redirect is followed here and our params go on the target.
  vidrift: {
    langs: ['sub', 'dub'],
    resolveRedirect: true,
    anime: (id, ep, lang) => `https://embed.vidrift.net/embed/anilist/${id}/${ep}${lang === 'dub' ? '?dub=1' : ''}`,
    animeMovie: (id, lang) => `https://embed.vidrift.net/embed/anilist/${id}${lang === 'dub' ? '?dub=1' : ''}`,
    params: { autonext: '0', fs: 'parent', brandColor: 'e50914', hide: 'next,episodes,cast' },
    // `sub=en` turns on English subtitles — on the dub (provider=animedub)
    // it made the player go back to the subbed version.
    subParams: { sub: 'en' },
  },
};

const REDIRECT_TTL_MS = 6 * 60 * 60 * 1000;
const redirects = new Map<string, { target: string | null; expires: number }>();

/**
 * Where an embed's redirecting URL really points (null: the embed doesn't
 * know this title). VidRift answers scripts with 403 unless the request looks
 * like a browser loading an iframe; `undefined` = couldn't tell, use as is.
 */
async function followRedirect(url: string): Promise<string | null | undefined> {
  const hit = redirects.get(url);
  if (hit && Date.now() < hit.expires) return hit.target;
  try {
    const res = await fetchWithTimeout(url, {
      redirect: 'manual',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml',
        'Sec-Fetch-Dest': 'iframe',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'cross-site',
      },
    }, 6000);
    const loc = res.headers.get('location');
    let target: string | null | undefined;
    if (res.status >= 300 && res.status < 400 && loc) target = new URL(loc, url).toString();
    else if (res.status === 404) target = null;
    else return undefined;
    redirects.set(url, { target, expires: Date.now() + REDIRECT_TTL_MS });
    return target;
  } catch {
    return undefined;
  }
}

export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const { searchParams } = req.nextUrl;
  const anilistId = Number(searchParams.get('anilist_id'));
  const ep = Math.max(1, Number(searchParams.get('ep')) || 1);
  const lang = searchParams.get('lang') === 'dub' ? 'dub' : 'sub';
  const p = PROVIDERS[searchParams.get('provider') ?? ''];
  if (!Number.isInteger(anilistId) || anilistId <= 0 || !p) return NextResponse.json({ error: 'Bad request' }, { status: 400 });
  if (!p.langs.includes(lang)) return NextResponse.json({ error: 'Nav pieejams' }, { status: 404 });

  let url: string | null = null;
  if (p.anime) {
    const zip = p.animeMovie ? await getAniZip(anilistId) : null;
    url = zip?.isMovie && p.animeMovie ? p.animeMovie(anilistId, lang) : p.anime(anilistId, ep, lang);
  } else {
    const zip = await getAniZip(anilistId);
    if (zip?.tmdbId) {
      if (zip.isMovie) url = p.movie?.(zip.tmdbId) ?? null;
      else {
        const e = zip.episodes.get(ep);
        if (e?.season != null && e.episode != null) url = p.tv?.(zip.tmdbId, e.season, e.episode) ?? null;
      }
    }
  }
  if (url && p.resolveRedirect) {
    const target = await followRedirect(url);
    if (target === null) url = null; // e.g. VidRift has no mapping for this AniList id
    else if (target) url = target;
  }
  if (!url) return NextResponse.json({ error: 'Nav pieejams' }, { status: 404 });

  const u = new URL(url);
  for (const [k, v] of Object.entries(p.params ?? {})) u.searchParams.set(k, v);
  if (lang === 'sub') for (const [k, v] of Object.entries(p.subParams ?? {})) u.searchParams.set(k, v);
  return NextResponse.json({ streamUrl: u.toString(), subtitleUrl: null, streamType: 'iframe' });
}
