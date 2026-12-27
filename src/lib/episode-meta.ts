// Episode titles + thumbnails for one anime entry (one season).
//
// AniList's `streamingEpisodes` comes from Crunchyroll, which lists a whole
// series as one show: a "2nd Season" entry often holds season 1's episodes
// (JJK S2 → "Episode 1 - Ryomen Sukuna"), or both cours numbered straight
// through (Mushoku Tensei II Part 2 → episodes 0–24). Matching by "Episode N"
// then shows the wrong season. ani.zip keeps episodes per AniList entry, so
// it's the main source; AniList's list is only a fallback, and only when it
// doesn't look like it spans more than this season.

import { airedEpisodes, streamingEpisodeMap, type AnimeDetails } from './anilist';
import { getAniZip } from './anizip';

export type EpisodeMeta = { title: string | null; thumbnail: string | null };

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
  const zip = await getAniZip(anime.id);
  for (const [n, e] of zip?.episodes ?? []) {
    const prev = out.get(n);
    out.set(n, { title: e.title ?? prev?.title ?? null, thumbnail: e.image ?? prev?.thumbnail ?? null });
  }
  return out;
}
