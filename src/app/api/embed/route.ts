import { auth } from '@/lib/auth';
import { getAniZip } from '@/lib/anizip';
import { NextRequest, NextResponse } from 'next/server';

// Third-party embed players for the EN tab (list adapted from Streambert's
// source roster). Like MegaPlay these are used as iframes — their own
// player, nothing extracted — so they can't be driven in a watch party.
//
// Vidnest has a real anime route (AniList id + sub/dub). The rest address a
// show by TMDB id + season/episode; ani.zip supplies both (TVDB numbering,
// which TMDB matches for most anime — not all, so these are fallbacks).

type Provider = {
  /** Only offered for these languages. */
  langs: ('sub' | 'dub')[];
  anime?: (anilistId: number, ep: number, lang: 'sub' | 'dub') => string;
  tv?: (tmdbId: string, season: number, ep: number) => string;
  movie?: (tmdbId: string) => string;
  params?: Record<string, string>;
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
  aether: {
    langs: ['sub'],
    tv: (id, s, e) => `https://aether.ist/media/tmdb-tv-${id}/${s}/${e}`,
    movie: id => `https://aether.ist/media/tmdb-movie-${id}`,
  },
  vidrift: {
    langs: ['sub'],
    tv: (id, s, e) => `https://embed.vidrift.net/embed/tv/${id}/${s}/${e}`,
    movie: id => `https://embed.vidrift.net/embed/movie/${id}`,
    params: { title: 'true', hide: 'next,episodes,cast', sub: 'en', brandColor: 'e50914' },
  },
};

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
    url = p.anime(anilistId, ep, lang);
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
  if (!url) return NextResponse.json({ error: 'Nav pieejams' }, { status: 404 });

  const u = new URL(url);
  for (const [k, v] of Object.entries(p.params ?? {})) u.searchParams.set(k, v);
  return NextResponse.json({ streamUrl: u.toString(), subtitleUrl: null, streamType: 'iframe' });
}
