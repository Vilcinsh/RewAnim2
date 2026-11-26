// Episode titles + thumbnails for one anime entry (one season).
//
// AniList's `streamingEpisodes` comes from Crunchyroll, which lists a whole
// series as one show: a "2nd Season" entry often holds season 1's episodes
// (JJK S2 → "Episode 1 - Ryomen Sukuna"), or both cours numbered straight
// through (Mushoku Tensei II Part 2 → episodes 0–24). Matching by "Episode N"
// then shows the wrong season. ani.zip keeps episodes per AniList entry, so
// it's the main source; AniList's list is only a fallback, and only when it
// doesn't look like it spans more than this season.

import { fetchWithTimeout } from './fetch-timeout';
import { airedEpisodes, streamingEpisodeMap, type AnimeDetails } from './anilist';

export type EpisodeMeta = { title: string | null; thumbnail: string | null };

const OK_TTL_MS = 12 * 60 * 60 * 1000;
/** A failed lookup is retried after this — not on every page view. */
const FAIL_TTL_MS = 10 * 60 * 1000;
const cache = new Map<number, { data: Map<number, EpisodeMeta> | null; expires: number }>();

type AniZipEpisode = { title?: Record<string, string | null> | null; image?: string | null };

async function fromAniZip(anilistId: number): Promise<Map<number, EpisodeMeta> | null> {
  const hit = cache.get(anilistId);
  if (hit && Date.now() < hit.expires) return hit.data;
  let data: Map<number, EpisodeMeta> | null = null;
  try {
    const res = await fetchWithTimeout(`https://api.ani.zip/mappings?anilist_id=${anilistId}`, {}, 4000);
    if (res.ok) {
      const body = await res.json() as { episodes?: Record<string, AniZipEpisode> };
      const map = new Map<number, EpisodeMeta>();
      for (const [key, e] of Object.entries(body.episodes ?? {})) {
        if (!/^\d+$/.test(key)) continue; // "S1", "S2"… are specials
        const raw = e?.title?.en || e?.title?.['x-jat'] || null;
        map.set(Number(key), {
          // "Episode 5" carries no information — let the UI's own label show.
          title: raw && !/^episode\s+\d+$/i.test(raw.trim()) ? raw.trim() : null,
          thumbnail: typeof e?.image === 'string' && e.image ? e.image : null,
        });
      }
      data = map.size ? map : null;
    }
  } catch { /* fall back below */ }
  cache.set(anilistId, { data, expires: Date.now() + (data ? OK_TTL_MS : FAIL_TTL_MS) });
  return data;
}

/** AniList's list, but only if its numbering fits inside this season. */
function safeStreamingMap(anime: AnimeDetails): Map<number, EpisodeMeta> {
  const map = streamingEpisodeMap(anime.streamingEpisodes);
  const expected = anime.episodes ?? airedEpisodes(anime);
  const maxN = Math.max(0, ...map.keys());
  if (expected && maxN > expected) return new Map();
  return new Map([...map].map(([n, e]) => [n, { title: e.title, thumbnail: e.thumbnail || null }]));
}

export async function getEpisodeMeta(anime: AnimeDetails): Promise<Map<number, EpisodeMeta>> {
  const out = safeStreamingMap(anime);
  const zip = await fromAniZip(anime.id);
  for (const [n, e] of zip ?? []) {
    const prev = out.get(n);
    out.set(n, { title: e.title ?? prev?.title ?? null, thumbnail: e.thumbnail ?? prev?.thumbnail ?? null });
  }
  return out;
}
