import { unstable_cache } from "next/cache";
import { connection } from "next/server";
import { animeList, getPages, mangaList } from "@/data/mock-data";
import type { Anime, AnimeSummary, Chapter, Episode, Manga, MangaPage, MangaSummary } from "@/data/schema";
import { db } from "./db";
import { backendEnabled } from "./env";
import { fetchChapterPagesWithFallback, fetchMangaChaptersWithFallback } from "./sync/manga-providers";
import { airedEpisodes, cleanDescription, toStatus } from "./sync/parse";

// Read side of the catalog. Database when DATABASE_URL is set (cached under the "catalog" tag,
// which every sync job revalidates), otherwise the bundled demo catalog.

export interface Catalog {
  anime: AnimeSummary[];
  manga: MangaSummary[];
}

const CACHE = { tags: ["catalog", "catalog-summaries"], revalidate: 3600 };

// ─── Demo mode ───────────────────────────────────────────────────────────────

function demoCatalog(): Catalog {
  return {
    anime: animeList.map(({ episodes: _e, links: _l, ...summary }) => summary),
    manga: mangaList.map(({ chapters, ...summary }) => ({ ...summary, firstChapterId: chapters[0]?.id ?? null })),
  };
}

// ─── Database mode ───────────────────────────────────────────────────────────

const base = (s: {
  id: string;
  title: string;
  nativeTitle: string;
  description: string;
  coverImage: string;
  bannerImage: string;
  color: string | null;
  status: "ONGOING" | "COMPLETED";
  rating: number;
  popularity: number;
  year: number;
  genres: string[];
}) => ({
  id: s.id,
  title: s.title,
  nativeTitle: s.nativeTitle,
  description: s.description,
  coverImage: s.coverImage,
  bannerImage: s.bannerImage,
  color: s.color,
  status: s.status,
  rating: s.rating,
  popularity: s.popularity,
  year: s.year,
  genres: s.genres,
});

const dbCatalog = unstable_cache(
  async (): Promise<Catalog> => {
    const rows = await db().series.findMany({
      orderBy: { popularity: "desc" },
      include: {
        seasons: { orderBy: { number: "asc" } },
        chapters: { select: { id: true }, orderBy: { number: "asc" }, take: 1 },
        _count: { select: { chapters: true } },
      },
    });
    const catalogMangaMap = new Map(mangaList.map((m) => [m.id, m]));
    const catalog: Catalog = { anime: [], manga: [] };
    for (const r of rows) {
      if (r.kind === "ANIME") {
        if (r.seasons.length === 0) continue;
        catalog.anime.push({
          ...base(r),
          studio: r.studio ?? "Unknown",
          episodeCount: r.seasons.reduce((n, s) => n + s.episodeCount, 0),
          episodeDuration: r.episodeDuration ?? 24,
          trailerYoutubeId: r.trailerYoutubeId,
          countryOfOrigin: r.countryOfOrigin,
          seasons: r.seasons.map((s) => ({
            id: s.id,
            number: s.number,
            title: s.title,
            year: s.year,
            episodeCount: s.episodeCount,
            coverImage: s.coverImage,
            bannerImage: s.bannerImage,
          })),
        });
      } else {
        const bundled = catalogMangaMap.get(r.id);
        const resolvedTotal =
          (r.chapterTotal && r.chapterTotal > 0 ? r.chapterTotal : null) ??
          (bundled && bundled.chapterCount > 0 && bundled.chapterCount !== 150 ? bundled.chapterCount : null) ??
          (r.status === "COMPLETED" ? r._count.chapters : 0);

        catalog.manga.push({
          ...base(r),
          author: r.author ?? bundled?.author ?? "Unknown",
          chapterCount: resolvedTotal,
          volumeCount: r.volumeCount ?? bundled?.volumeCount ?? null,
          firstChapterId: r.chapters[0]?.id ?? bundled?.chapters[0]?.id ?? null,
        });
      }
    }

    // Supplement with bundled catalog if DB has fewer entries
    if (catalog.anime.length < animeList.length) {
      const seenAnime = new Set(catalog.anime.map((a) => a.id));
      for (const a of animeList) {
        if (!seenAnime.has(a.id)) {
          const { episodes: _e, links: _l, ...summary } = a;
          catalog.anime.push(summary);
        }
      }
    }
    if (catalog.manga.length < mangaList.length) {
      const seenManga = new Set(catalog.manga.map((m) => m.id));
      for (const m of mangaList) {
        if (!seenManga.has(m.id)) {
          const { chapters: _c, links: _l, ...summary } = m;
          catalog.manga.push({ ...summary, firstChapterId: m.chapters[0]?.id ?? null });
        }
      }
    }

    return catalog;
  },
  ["catalog-summaries"],
  CACHE,
);

const dbAnime = unstable_cache(
  async (id: string): Promise<Anime | null> => {
    const r = await db().series.findUnique({
      where: { id, kind: "ANIME" },
      include: {
        seasons: { orderBy: { number: "asc" } },
        episodes: { orderBy: [{ seasonNumber: "asc" }, { number: "asc" }], include: { links: true } },
        links: true,
      },
    });
    if (!r || r.seasons.length === 0) return null;
    const summary = (await dbCatalog()).anime.find((a) => a.id === id);
    if (!summary) return null;
    const episodesBySeason = new Map<number, Map<number, Episode>>();
    for (const e of r.episodes) {
      let byNum = episodesBySeason.get(e.seasonNumber);
      if (!byNum) {
        byNum = new Map();
        episodesBySeason.set(e.seasonNumber, byNum);
      }
      byNum.set(e.number, {
        id: e.id,
        animeId: e.seriesId,
        seasonNumber: e.seasonNumber,
        episodeNumber: e.number,
        title: e.title,
        videoUrl: "",
        duration: e.duration,
        thumbnail: e.thumbnail,
        links: e.links.map((l) => ({ provider: l.provider, url: l.url })),
        releasedAt: e.airedAt?.toISOString() ?? null,
      });
    }

    const episodes: Episode[] = [];
    for (const s of r.seasons) {
      const byNum = episodesBySeason.get(s.number) ?? new Map<number, Episode>();
      for (let n = 1; n <= s.episodeCount; n++) {
        if (!byNum.has(n)) {
          byNum.set(n, {
            id: `${r.id}-s${s.number}-e${n}`,
            animeId: r.id,
            seasonNumber: s.number,
            episodeNumber: n,
            title: `Episode ${n}`,
            videoUrl: "",
            duration: r.episodeDuration ?? 24,
            thumbnail: s.bannerImage,
            links: [],
            releasedAt: null,
          });
        }
      }
      episodes.push(...[...byNum.values()].sort((a, b) => a.episodeNumber - b.episodeNumber));
    }

    return {
      ...summary,
      links: r.links.map((l) => ({ provider: l.provider, url: l.url })),
      episodes,
    };
  },
  ["anime"],
  CACHE,
);

const dbManga = unstable_cache(
  async (id: string): Promise<Manga | null> => {
    const r = await db().series.findUnique({ where: { id, kind: "MANGA" }, include: { chapters: { orderBy: { number: "asc" } }, links: true } });
    if (!r) return null;
    const summary = (await dbCatalog()).manga.find((m) => m.id === id);
    if (!summary) return null;
    const { firstChapterId: _first, ...rest } = summary;
    return {
      ...rest,
      links: r.links.map((l) => ({ provider: l.provider, url: l.url })),
      chapters: r.chapters.map((c) => ({
        id: c.id,
        mangaId: c.seriesId,
        chapterNumber: c.number,
        title: c.title,
        pageCount: c.pageCount,
        externalUrl: c.externalUrl,
        mangadexChapterId: c.mangadexChapterId,
        scanlationGroup: c.scanlationGroup,
        releasedAt: c.publishedAt?.toISOString() ?? null,
      })),
    };
  },
  ["manga"],
  CACHE,
);

// ─── Live Dynamic Resolvers (AniList fallback for un-prefetched items) ──────

const liveAnimeCache = new Map<string, { anime: Anime; timestamp: number }>();
const liveMangaCache = new Map<string, { manga: Manga; timestamp: number }>();
const LIVE_CACHE_TTL = 30 * 60 * 1000; // 30 minutes
const ANILIST_GRAPHQL = "https://graphql.anilist.co";

/**
 * Episodes of the last season that have not aired yet, with air dates where AniList schedules them.
 * Kept out of `anime.episodes` so the player, progress and "next episode" never reach them.
 */
export async function getUpcomingEpisodes(anime: Anime): Promise<Episode[]> {
  const season = anime.seasons.at(-1);
  if (!season || !/^\d+$/.test(season.id)) return [];
  try {
    const res = await fetch(ANILIST_GRAPHQL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        query: `query ($id: Int) { Media(id: $id, type: ANIME) { status episodes airingSchedule(notYetAired: true, perPage: 50) { nodes { episode airingAt } } } }`,
        variables: { id: Number(season.id) },
      }),
      next: { revalidate: 3600 },
    });
    if (!res.ok) return [];
    const m = (await res.json()).data?.Media;
    if (!m || m.status === "FINISHED" || m.status === "CANCELLED") return [];
    const dates = new Map<number, number>(m.airingSchedule.nodes.map((n: { episode: number; airingAt: number }) => [n.episode, n.airingAt]));
    const aired = Math.max(0, ...anime.episodes.filter((e) => e.seasonNumber === season.number).map((e) => e.episodeNumber));
    const total = Math.max(m.episodes ?? 0, ...dates.keys());
    return Array.from({ length: Math.max(0, total - aired) }, (_, i) => {
      const n = aired + i + 1;
      const at = dates.get(n);
      return {
        id: `${anime.id}-s${season.number}-e${n}`,
        animeId: anime.id,
        seasonNumber: season.number,
        episodeNumber: n,
        title: `Episode ${n}`,
        videoUrl: "",
        duration: anime.episodeDuration,
        thumbnail: season.bannerImage,
        links: [],
        releasedAt: at ? new Date(at * 1000).toISOString() : null,
      };
    });
  } catch {
    return [];
  }
}

const LIVE_ANIME_QUERY = `
  query ($id: Int) {
    Media(id: $id, type: ANIME) {
      id
      format
      title { english romaji native }
      description
      coverImage { extraLarge large medium color }
      bannerImage
      status
      averageScore
      popularity
      seasonYear
      startDate { year }
      episodes
      duration
      genres
      trailer { site id }
      studios(isMain: true) { nodes { name } }
      countryOfOrigin
      nextAiringEpisode { episode }
      relations { edges { relationType node { id format type } } }
    }
  }
`;

async function queryAniListAnimeMedia(id: number): Promise<any | null> {
  const res = await fetch(ANILIST_GRAPHQL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ query: LIVE_ANIME_QUERY, variables: { id } }),
    next: { revalidate: 3600 },
  });
  if (!res.ok) return null;
  const json = await res.json();
  return json.data?.Media ?? null;
}

const TV_FORMATS = new Set(["TV", "ONA"]);

function pickRelationId(media: any, relType: "PREQUEL" | "SEQUEL"): number | null {
  const edges: any[] = media?.relations?.edges ?? [];
  const tvHit = edges.find((e) => e.relationType === relType && e.node?.type === "ANIME" && e.node?.format === "TV");
  if (tvHit) return tvHit.node.id;
  const onaHit = edges.find((e) => e.relationType === relType && e.node?.type === "ANIME" && TV_FORMATS.has(e.node?.format));
  return onaHit ? onaHit.node.id : null;
}

async function fetchLiveAniListAnime(id: string): Promise<Anime | null> {
  const numId = Number(id);
  if (!numId || isNaN(numId)) return null;

  const cached = liveAnimeCache.get(id);
  if (cached && Date.now() - cached.timestamp < LIVE_CACHE_TTL) {
    return cached.anime;
  }

  try {
    const initial = await queryAniListAnimeMedia(numId);
    if (!initial) return null;

    const byId = new Map<number, any>([[initial.id, initial]]);

    // Walk backward along PREQUEL edges to find Season 1 root (cycle-safe, max 10 hops).
    let root = initial;
    for (let hop = 0; hop < 10 && TV_FORMATS.has(root.format ?? "TV"); hop++) {
      const prevId = pickRelationId(root, "PREQUEL");
      if (!prevId || byId.has(prevId)) break;
      const prev = await queryAniListAnimeMedia(prevId);
      if (!prev) break;
      byId.set(prev.id, prev);
      root = prev;
    }

    // Walk forward along SEQUEL edges to build the full released/airing season chain.
    const rawChain: any[] = [root];
    let cur = root;
    for (let hop = 0; hop < 15 && TV_FORMATS.has(cur.format ?? "TV"); hop++) {
      const nextId = pickRelationId(cur, "SEQUEL");
      if (!nextId || byId.has(nextId) && rawChain.some((x) => x.id === nextId)) break;
      const next = byId.get(nextId) ?? (await queryAniListAnimeMedia(nextId));
      if (!next) break;
      byId.set(next.id, next);
      rawChain.push(next);
      cur = next;
    }

    // Drop NOT_YET_RELEASED future seasons (unless the entire franchise hasn't aired yet).
    const releasedChain = rawChain.filter((s) => s.status !== "NOT_YET_RELEASED");
    const chain = releasedChain.length > 0 ? releasedChain : [root];

    const title = root.title?.english || root.title?.romaji || `Anime ${root.id}`;
    const nativeTitle = root.title?.romaji || root.title?.native || title;
    const year = root.seasonYear || root.startDate?.year || new Date().getFullYear();
    const coverImage = root.coverImage?.extraLarge || root.coverImage?.large || root.coverImage?.medium || "";
    const bannerImage = root.bannerImage || coverImage;
    const duration = root.duration || 24;

    const seasons = chain.map((s, idx) => {
      const sCover = s.coverImage?.extraLarge || s.coverImage?.large || coverImage;
      const sBanner = s.bannerImage || bannerImage || sCover;
      return {
        id: String(s.id),
        number: idx + 1,
        title: s.title?.english || s.title?.romaji || `Season ${idx + 1}`,
        year: s.seasonYear || s.startDate?.year || year,
        episodeCount: airedEpisodes(s),
        coverImage: sCover,
        bannerImage: sBanner,
      };
    });

    const episodes: Episode[] = seasons.flatMap((se, idx) => {
      const s = chain[idx];
      const sDuration = s.duration || duration;
      return Array.from({ length: se.episodeCount }, (_, i) => ({
        id: `${root.id}-s${se.number}-e${i + 1}`,
        animeId: String(root.id),
        seasonNumber: se.number,
        episodeNumber: i + 1,
        title: `Episode ${i + 1}`,
        videoUrl: "",
        duration: sDuration,
        thumbnail: se.bannerImage,
        links: [],
      }));
    });

    const anime: Anime = {
      id: String(root.id),
      title,
      nativeTitle,
      description: cleanDescription(root.description),
      coverImage,
      bannerImage,
      color: root.coverImage?.color || null,
      status: chain.some((s) => toStatus(s.status) === "ONGOING") ? "ONGOING" : "COMPLETED",
      rating: root.averageScore ? Number((root.averageScore / 10).toFixed(1)) : 7.5,
      popularity: root.popularity || 0,
      year,
      genres: root.genres || [],
      studio: root.studios?.nodes?.[0]?.name || "Unknown",
      episodeCount: seasons.reduce((sum, s) => sum + s.episodeCount, 0),
      episodeDuration: duration,
      trailerYoutubeId: root.trailer?.site === "youtube" ? root.trailer.id : null,
      countryOfOrigin: root.countryOfOrigin ?? null,
      seasons,
      links: [],
      episodes,
    };

    liveAnimeCache.set(id, { anime, timestamp: Date.now() });
    liveAnimeCache.set(String(root.id), { anime, timestamp: Date.now() });
    return anime;
  } catch (err) {
    console.error(`[fetchLiveAniListAnime] Error for ${id}:`, err);
    return null;
  }
}

async function fetchLiveAniListManga(id: string): Promise<Manga | null> {
  const numId = Number(id);
  if (!numId || isNaN(numId)) return null;

  const cached = liveMangaCache.get(id);
  if (cached && Date.now() - cached.timestamp < LIVE_CACHE_TTL) {
    return cached.manga;
  }

  try {
    const res = await fetch(ANILIST_GRAPHQL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        query: `
          query ($id: Int) {
            Media(id: $id, type: MANGA) {
              id
              title { english romaji native }
              description
              coverImage { extraLarge large medium color }
              bannerImage
              status
              averageScore
              popularity
              startDate { year }
              chapters
              volumes
              genres
              externalLinks { url site type language }
              staff(perPage: 2) {
                edges {
                  role
                  node { name { full } }
                }
              }
            }
          }
        `,
        variables: { id: numId },
      }),
      next: { revalidate: 3600 },
    });

    if (!res.ok) return null;
    const json = await res.json();
    const m = json.data?.Media;
    if (!m) return null;

    const title = m.title?.english || m.title?.romaji || `Manga ${m.id}`;
    const nativeTitle = m.title?.romaji || m.title?.native || title;
    const year = m.startDate?.year || new Date().getFullYear();
    const coverImage = m.coverImage?.extraLarge || m.coverImage?.large || m.coverImage?.medium || "";
    const bannerImage = m.bannerImage || coverImage;
    const chapterCount = m.chapters || 0;

    const manga: Manga = {
      id: String(m.id),
      title,
      nativeTitle,
      description: cleanDescription(m.description),
      coverImage,
      bannerImage,
      color: m.coverImage?.color || null,
      status: toStatus(m.status),
      rating: m.averageScore ? Number((m.averageScore / 10).toFixed(1)) : 7.5,
      popularity: m.popularity || 0,
      year,
      genres: m.genres || [],
      author: m.staff?.edges?.[0]?.node?.name?.full || "Unknown",
      chapterCount,
      volumeCount: m.volumes || null,
      // Real chapters come from MangaDex in getManga; none here rather than fake ones.
      chapters: [],
      links: (m.externalLinks ?? [])
        .filter((l: { type: string; language: string | null }) => l.type === "STREAMING" && (!l.language || l.language === "English"))
        .map((l: { site: string; url: string }) => ({ provider: l.site, url: l.url })),
    };

    liveMangaCache.set(id, { manga, timestamp: Date.now() });
    return manga;
  } catch (err) {
    console.error(`[fetchLiveAniListManga] Error for ${id}:`, err);
    return null;
  }
}

// ─── Public API ──────────────────────────────────────────────────────────────

// connection(): with a database, render per request (from cache) instead of at build time,
// so `next build` never needs the database to be reachable.
export async function getCatalog(): Promise<Catalog> {
  if (!backendEnabled) return demoCatalog();
  await connection();
  return dbCatalog();
}

/** A later season's AniList id (e.g. Stone Ocean) → the id of the series it is stored under; null otherwise. */
export async function parentSeries(id: string): Promise<string | null> {
  if (!backendEnabled) return null;
  await connection();
  const season = await db().season.findUnique({ where: { id }, select: { seriesId: true } });
  return season && season.seriesId !== id ? season.seriesId : null;
}

export async function getAnime(id: string): Promise<Anime | null> {
  let anime: Anime | null = null;
  if (!backendEnabled) {
    anime = animeList.find((a) => a.id === id) ?? null;
  } else {
    await connection();
    anime = await dbAnime(id);
  }

  if (!anime) {
    anime = await fetchLiveAniListAnime(id);
  }

  return anime;
}

export async function getManga(id: string): Promise<Manga | null> {
  let manga: Manga | null = null;
  if (!backendEnabled) {
    manga = mangaList.find((m) => m.id === id) ?? null;
  } else {
    await connection();
    manga = await dbManga(id);
  }

  if (!manga) {
    manga = await fetchLiveAniListManga(id);
  }

  if (!manga) return null;

  try {
    const liveChapters = await fetchMangaChaptersWithFallback(manga.title, manga.id, manga.id, manga.nativeTitle);
    if (liveChapters.length > 0) {
      return {
        ...manga,
        chapterCount: liveChapters.length,
        chapters: liveChapters,
      };
    }
  } catch (err) {
    console.warn(`[getManga] Chapter fetch failed for ${manga.title}:`, err);
  }

  // If chapters cannot be fetched and listed, do not show the manga
  return null;
}

/** Live page URLs for a chapter. Empty when the chapter is external-only or providers are unreachable. */
export async function getChapterPages(manga: Manga, chapter: Chapter): Promise<MangaPage[]> {
  if (chapter.mangadexChapterId && !chapter.externalUrl) {
    try {
      const urls = await fetchChapterPagesWithFallback(chapter.mangadexChapterId);
      if (urls.length > 0) {
        chapter.pageCount = urls.length;
        return urls.map((imageUrl, i) => ({
          id: `${chapter.id}-pg-${i + 1}`,
          chapterId: chapter.id,
          imageUrl,
          pageNumber: i + 1,
        }));
      }
    } catch (err) {
      console.error("[getChapterPages] provider error:", err);
    }
  }
  // Demo catalog only: placeholder art. With real data an empty list shows "unavailable" instead of fake pages.
  return backendEnabled ? [] : getPages(manga, chapter);
}

/** AniList id of any season → our series id (sequel seasons trend and air under their own ids). */
export const seasonToSeries = (catalog: Catalog) =>
  new Map(catalog.anime.flatMap((a) => a.seasons.map((s) => [Number(s.id), a] as const)));

/** Same-kind titles sharing the most genres, popular first. */
export function related<T extends { id: string; genres: string[]; popularity: number }>(list: T[], of: T, n = 20) {
  const shared = (g: string[]) => g.filter((x) => of.genres.includes(x)).length;
  return list
    .filter((x) => x.id !== of.id && shared(x.genres) > 0)
    .sort((a, b) => shared(b.genres) - shared(a.genres) || b.popularity - a.popularity)
    .slice(0, n);
}
