// ani.zip: per-AniList-entry mappings (TMDB / TVDB / IMDb ids) and episodes
// with titles, stills and their TVDB season/episode numbers. One cached
// lookup shared by episode titles (episode-meta.ts) and the embed sources
// that address a show by TMDB id + season/episode (api/embed).

import { fetchWithTimeout } from './fetch-timeout';

export type AniZipEpisode = {
  title: string | null;
  image: string | null;
  /** TVDB numbering, which is what TMDB-addressed embeds mostly follow. */
  season: number | null;
  episode: number | null;
};

export type AniZip = {
  isMovie: boolean;
  tmdbId: string | null;
  imdbId: string | null;
  episodes: Map<number, AniZipEpisode>;
};

const OK_TTL_MS = 12 * 60 * 60 * 1000;
/** A failed lookup is retried after this — not on every page view. */
const FAIL_TTL_MS = 10 * 60 * 1000;
const cache = new Map<number, { data: AniZip | null; expires: number }>();

type RawEpisode = {
  title?: Record<string, string | null> | null;
  image?: string | null;
  seasonNumber?: number | null;
  episodeNumber?: number | null;
};
type Raw = {
  mappings?: { type?: string; themoviedb_id?: string | number | null; imdb_id?: string | null };
  episodes?: Record<string, RawEpisode>;
};

export async function getAniZip(anilistId: number): Promise<AniZip | null> {
  const hit = cache.get(anilistId);
  if (hit && Date.now() < hit.expires) return hit.data;
  let data: AniZip | null = null;
  try {
    const res = await fetchWithTimeout(`https://api.ani.zip/mappings?anilist_id=${anilistId}`, {}, 4000);
    if (res.ok) {
      const body = await res.json() as Raw;
      const episodes = new Map<number, AniZipEpisode>();
      for (const [key, e] of Object.entries(body.episodes ?? {})) {
        if (!/^\d+$/.test(key)) continue; // "S1", "S2"… are specials
        const raw = e?.title?.en || e?.title?.['x-jat'] || null;
        episodes.set(Number(key), {
          // "Episode 5" carries no information — let the UI's own label show.
          title: raw && !/^episode\s+\d+$/i.test(raw.trim()) ? raw.trim() : null,
          image: typeof e?.image === 'string' && e.image ? e.image : null,
          season: typeof e?.seasonNumber === 'number' ? e.seasonNumber : null,
          episode: typeof e?.episodeNumber === 'number' ? e.episodeNumber : null,
        });
      }
      const m = body.mappings ?? {};
      data = {
        isMovie: m.type === 'MOVIE',
        tmdbId: m.themoviedb_id != null && m.themoviedb_id !== '' ? String(m.themoviedb_id) : null,
        imdbId: m.imdb_id || null,
        episodes,
      };
    }
  } catch { /* treated as a miss */ }
  cache.set(anilistId, { data, expires: Date.now() + (data ? OK_TTL_MS : FAIL_TTL_MS) });
  return data;
}
