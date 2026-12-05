"use server";

import { revalidatePath, revalidateTag } from "next/cache";
import { headers } from "next/headers";
import { requireAdmin } from "@/server/auth";
import { db } from "@/server/db";
import { clientIp, logSecurityEvent } from "@/server/http";
import type { FooterColumnItem, NavLinkItem } from "@/server/site-config";
import { isJobName, runJob } from "@/server/sync/jobs";
import { syncMissingMangaChapters } from "@/server/sync/mangadex";

/** Every admin mutation lands in the security log with who did it and from where. */
async function audit(me: { username: string }, detail: string) {
  const ip = clientIp(new Request("http://x", { headers: await headers() }));
  logSecurityEvent("ADMIN_ACTION", ip, "/admin", `${me.username} ${detail}`);
}

/** Admin-entered links render as <Link href>: only site paths and http(s), never javascript:/data:. */
function safeHref(v: string | null | undefined): string | null {
  const s = v?.trim();
  if (!s) return null;
  if ((s.startsWith("/") && !s.startsWith("//")) || /^https?:\/\//i.test(s)) return s;
  throw new Error(`Link must be a site path or http(s) URL: ${s.slice(0, 60)}`);
}

function oneOf<T extends string>(v: string, allowed: readonly T[], field: string): T {
  if (!(allowed as readonly string[]).includes(v)) throw new Error(`Invalid ${field}`);
  return v as T;
}

function revalidateAllCatalog() {
  revalidateTag("catalog", "max");
  revalidatePath("/admin");
  revalidatePath("/");
  revalidatePath("/anime");
  revalidatePath("/manga");
}

/** "Run now". Same code path as the cron routes. */
export async function runSync(job: string) {
  const me = await requireAdmin();
  if (!isJobName(job)) throw new Error(`Unknown job: ${job}`);
  const result = await runJob(job);
  await audit(me, `ran sync:${job}`);
  revalidatePath("/admin");
  return result.ok ? { ok: true as const, ms: result.ms } : { ok: false as const, error: result.error };
}

/** Retry fetching chapters from MangaPill / WeebCentral / MangaHere / MangaKakalot for manga with 0 chapters. */
export async function retryMissingMangaChapters() {
  const me = await requireAdmin();
  const res = await syncMissingMangaChapters(30);
  await audit(me, `retried missing manga chapters (${res.filled}/${res.checked})`);
  revalidateAllCatalog();
  return res;
}

/** Admins cannot act on their own account here, so nobody locks themselves out by accident. */
async function otherUser(userId: string) {
  const me = await requireAdmin();
  if (userId === me.id) throw new Error("You can't change your own account here");
  return { id: userId, me };
}

export async function setUserRole(userId: string, role: "USER" | "ADMIN") {
  const { id, me } = await otherUser(userId);
  if (role !== "USER" && role !== "ADMIN") throw new Error("Unknown role");
  await db().user.update({ where: { id }, data: { role } });
  await audit(me, `set role=${role} on ${id}`);
  revalidatePath("/admin");
}

export async function signOutUser(userId: string) {
  const { id, me } = await otherUser(userId);
  await db().session.deleteMany({ where: { userId: id } });
  await audit(me, `signed out ${id}`);
  revalidatePath("/admin");
}

/** Cascades to sessions, progress, list, likes and comments (with the replies under them). */
export async function deleteUser(userId: string) {
  const { id, me } = await otherUser(userId);
  await db().user.delete({ where: { id } });
  await audit(me, `deleted user ${id}`);
  revalidatePath("/admin");
}

export async function banUser(userId: string, reason?: string) {
  const { id, me } = await otherUser(userId);
  await db().$transaction([
    db().user.update({ where: { id }, data: { bannedAt: new Date(), banReason: reason?.trim() || "Suspended by administrator" } }),
    db().session.deleteMany({ where: { userId: id } }),
  ]);
  await audit(me, `banned ${id}`);
  revalidatePath("/admin");
}

export async function unbanUser(userId: string) {
  const { id, me } = await otherUser(userId);
  await db().user.update({ where: { id }, data: { bannedAt: null, banReason: null } });
  await audit(me, `unbanned ${id}`);
  revalidatePath("/admin");
}

export async function muteUser(userId: string, hours: number) {
  const { id, me } = await otherUser(userId);
  const mutedUntil = hours > 0 ? new Date(Date.now() + hours * 3_600_000) : null;
  await db().user.update({ where: { id }, data: { mutedUntil } });
  await audit(me, `${hours > 0 ? `muted ${id} for ${hours}h` : `unmuted ${id}`}`);
  revalidatePath("/admin");
}

export async function getUserDetailsForAdmin(userId: string) {
  await requireAdmin();
  const [sessions, list, epProgress, chProgress, comments] = await Promise.all([
    db().session.findMany({ where: { userId }, orderBy: { createdAt: "desc" }, select: { id: true, createdAt: true, expiresAt: true } }),
    db().listEntry.findMany({
      where: { userId },
      orderBy: { updatedAt: "desc" },
      take: 30,
      select: { status: true, score: true, series: { select: { id: true, title: true, kind: true } } },
    }),
    db().episodeProgress.count({ where: { userId } }),
    db().chapterProgress.count({ where: { userId } }),
    db().comment.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      take: 20,
      select: { id: true, threadId: true, body: true, createdAt: true, deletedAt: true },
    }),
  ]);
  return {
    sessions: sessions.map((s) => ({ id: s.id, createdAt: s.createdAt.toISOString(), expiresAt: s.expiresAt.toISOString() })),
    list,
    epProgress,
    chProgress,
    comments: comments.map((c) => ({ ...c, createdAt: c.createdAt.toISOString(), deletedAt: c.deletedAt?.toISOString() ?? null })),
  };
}

// ─── Site CMS & Settings ────────────────────────────────────────────────────

export interface SiteConfigInput {
  siteName: string;
  tagline: string;
  footerCopyright: string;
  announcementText: string | null;
  announcementLink: string | null;
  announcementType: "info" | "warning" | "success";
  announcementActive: boolean;
  maintenanceMode: boolean;
  maintenanceMessage: string;
  registrationOpen: boolean;
  commentsEnabled: boolean;
  downloadsEnabled: boolean;
  heroMode: "auto" | "pinned" | "mixed";
  pinnedHeroIds: string[];
  footerLinks: FooterColumnItem[] | null;
  navLinks: NavLinkItem[] | null;
}

export async function updateSiteConfig(input: SiteConfigInput) {
  const me = await requireAdmin();
  const data = {
    siteName: input.siteName.trim() || "Mugenkai",
    tagline: input.tagline.trim(),
    footerCopyright: input.footerCopyright.trim(),
    announcementText: input.announcementText?.trim() || null,
    announcementLink: safeHref(input.announcementLink),
    announcementType: oneOf(input.announcementType, ["info", "warning", "success"] as const, "announcement type"),
    announcementActive: input.announcementActive,
    maintenanceMode: input.maintenanceMode,
    maintenanceMessage: input.maintenanceMessage.trim() || "We are performing scheduled maintenance. Back shortly.",
    registrationOpen: input.registrationOpen,
    commentsEnabled: input.commentsEnabled,
    downloadsEnabled: input.downloadsEnabled,
    heroMode: oneOf(input.heroMode, ["auto", "pinned", "mixed"] as const, "hero mode"),
    pinnedHeroIds: input.pinnedHeroIds.map((s) => s.trim()).filter(Boolean),
    footerLinks: input.footerLinks
      ? input.footerLinks.map((c) => ({ title: String(c.title), links: c.links.map((l) => ({ label: String(l.label), href: safeHref(l.href) ?? "/" })) }))
      : undefined,
    navLinks: input.navLinks ? input.navLinks.map((l) => ({ label: String(l.label), to: safeHref(l.to) ?? "/" })) : undefined,
  };

  await db().siteConfig.upsert({
    where: { id: "default" },
    create: { id: "default", ...data },
    update: data,
  });

  await audit(me, `updated site config`);
  revalidateTag("site-config", "max");
  revalidatePath("/", "layout");
  revalidatePath("/admin");
}

// ─── Catalog CRUD ───────────────────────────────────────────────────────────

export interface UpsertSeriesInput {
  id: string;
  kind: "ANIME" | "MANGA";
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
  studio?: string | null;
  episodeDuration?: number | null;
  trailerYoutubeId?: string | null;
  author?: string | null;
  volumeCount?: number | null;
  chapterTotal?: number | null;
  mangadexId?: string | null;
  malId?: number | null;
}

export async function upsertSeries(input: UpsertSeriesInput) {
  const me = await requireAdmin();
  const id = input.id.trim();
  if (!id) throw new Error("Series ID is required");

  const data = {
    kind: oneOf(input.kind, ["ANIME", "MANGA"] as const, "kind"),
    title: input.title.trim(),
    nativeTitle: input.nativeTitle.trim() || input.title.trim(),
    description: input.description.trim(),
    coverImage: safeHref(input.coverImage) ?? "",
    bannerImage: safeHref(input.bannerImage) ?? safeHref(input.coverImage) ?? "",
    color: input.color?.trim() || null,
    status: oneOf(input.status, ["ONGOING", "COMPLETED"] as const, "status"),
    rating: Math.max(0, Math.min(10, Number(input.rating) || 0)),
    popularity: Math.max(0, Math.round(Number(input.popularity) || 0)),
    year: Math.max(1900, Math.min(2100, Math.round(Number(input.year) || 2026))),
    genres: input.genres.map((g) => g.trim()).filter(Boolean),
    studio: input.kind === "ANIME" ? input.studio?.trim() || null : null,
    episodeDuration: input.kind === "ANIME" && input.episodeDuration ? Math.round(input.episodeDuration) : null,
    trailerYoutubeId: input.kind === "ANIME" ? input.trailerYoutubeId?.trim() || null : null,
    author: input.kind === "MANGA" ? input.author?.trim() || null : null,
    volumeCount: input.kind === "MANGA" && input.volumeCount ? Math.round(input.volumeCount) : null,
    chapterTotal: input.kind === "MANGA" && input.chapterTotal ? Math.round(input.chapterTotal) : null,
    mangadexId: input.mangadexId?.trim() || null,
    malId: input.malId ? Math.round(input.malId) : null,
  };

  await db().series.upsert({
    where: { id },
    create: { id, ...data },
    update: data,
  });

  // Ensure a newly created anime has at least Season 1 so it renders in catalog.
  if (input.kind === "ANIME") {
    const seasonCount = await db().season.count({ where: { seriesId: id } });
    if (seasonCount === 0) {
      await db().season.create({
        data: {
          id,
          seriesId: id,
          number: 1,
          title: data.title,
          year: data.year,
          episodeCount: 12,
          coverImage: data.coverImage,
          bannerImage: data.bannerImage,
          airing: data.status === "ONGOING",
        },
      });
    }
  }

  await audit(me, `saved series ${id}`);
  revalidateAllCatalog();
  revalidatePath(`/anime/${id}`);
  revalidatePath(`/manga/${id}`);
}

export async function deleteSeries(seriesId: string) {
  const me = await requireAdmin();
  await db().series.delete({ where: { id: seriesId } });
  await audit(me, `deleted series ${seriesId}`);
  revalidateAllCatalog();
}

export async function getSeriesDetailsForAdmin(seriesId: string) {
  await requireAdmin();
  const [seasons, episodes, chapters, links] = await Promise.all([
    db().season.findMany({ where: { seriesId }, orderBy: { number: "asc" } }),
    db().episode.findMany({ where: { seriesId }, orderBy: [{ seasonNumber: "asc" }, { number: "asc" }] }),
    db().chapter.findMany({ where: { seriesId }, orderBy: { number: "desc" }, take: 200 }),
    db().streamingLink.findMany({ where: { seriesId } }),
  ]);
  return {
    seasons,
    episodes: episodes.map((e) => ({ ...e, airedAt: e.airedAt?.toISOString() ?? null })),
    chapters: chapters.map((c) => ({ ...c, publishedAt: c.publishedAt?.toISOString() ?? null })),
    links,
  };
}

export async function addStreamingLink(input: { seriesId: string; provider: string; url: string; language?: string }) {
  const me = await requireAdmin();
  await db().streamingLink.create({
    data: {
      seriesId: input.seriesId,
      provider: input.provider.trim(),
      url: safeHref(input.url) ?? "",
      language: input.language?.trim() || null,
    },
  });
  await audit(me, `added link for ${input.seriesId}`);
  revalidateAllCatalog();
  revalidatePath(`/anime/${input.seriesId}`);
}

export async function deleteStreamingLink(linkId: string) {
  const me = await requireAdmin();
  await audit(me, `deleted link ${linkId}`);
  await db().streamingLink.delete({ where: { id: linkId } });
  revalidateAllCatalog();
}

export async function upsertEpisode(input: {
  seriesId: string;
  seasonId: string;
  seasonNumber: number;
  number: number;
  title: string;
  thumbnail: string;
  duration: number;
}) {
  const me = await requireAdmin();
  const id = `${input.seriesId}-s${input.seasonNumber}-e${input.number}`;
  await audit(me, `saved episode ${id}`);
  await db().episode.upsert({
    where: { id },
    create: {
      id,
      seriesId: input.seriesId,
      seasonId: input.seasonId,
      seasonNumber: input.seasonNumber,
      number: input.number,
      title: input.title.trim(),
      thumbnail: safeHref(input.thumbnail) ?? "",
      duration: Math.max(1, Math.round(input.duration)),
    },
    update: {
      title: input.title.trim(),
      thumbnail: safeHref(input.thumbnail) ?? "",
      duration: Math.max(1, Math.round(input.duration)),
    },
  });
  revalidateAllCatalog();
  revalidatePath(`/anime/${input.seriesId}`);
}

export async function deleteEpisode(episodeId: string) {
  const me = await requireAdmin();
  await audit(me, `deleted episode ${episodeId}`);
  await db().episode.delete({ where: { id: episodeId } });
  revalidateAllCatalog();
}

export async function upsertChapter(input: {
  seriesId: string;
  number: number;
  title: string;
  pageCount: number;
  externalUrl?: string | null;
  scanlationGroup?: string | null;
}) {
  const me = await requireAdmin();
  const id = `${input.seriesId}-ch-${input.number}`;
  await audit(me, `saved chapter ${id}`);
  await db().chapter.upsert({
    where: { id },
    create: {
      id,
      seriesId: input.seriesId,
      number: input.number,
      title: input.title.trim() || `Chapter ${input.number}`,
      pageCount: Math.max(0, Math.round(input.pageCount)),
      externalUrl: safeHref(input.externalUrl),
      scanlationGroup: input.scanlationGroup?.trim() || null,
      publishedAt: new Date(),
    },
    update: {
      title: input.title.trim() || `Chapter ${input.number}`,
      pageCount: Math.max(0, Math.round(input.pageCount)),
      externalUrl: safeHref(input.externalUrl),
      scanlationGroup: input.scanlationGroup?.trim() || null,
    },
  });
  revalidateAllCatalog();
  revalidatePath(`/manga/${input.seriesId}`);
}

export async function deleteChapter(chapterId: string) {
  const me = await requireAdmin();
  await audit(me, `deleted chapter ${chapterId}`);
  await db().chapter.delete({ where: { id: chapterId } });
  revalidateAllCatalog();
}

export async function updateSeason(input: { id: string; title: string; year: number; episodeCount: number; airing: boolean }) {
  const me = await requireAdmin();
  await audit(me, `updated season ${input.id}`);
  await db().season.update({
    where: { id: input.id },
    data: {
      title: input.title.trim(),
      year: Math.round(input.year),
      episodeCount: Math.max(1, Math.round(input.episodeCount)),
      airing: input.airing,
    },
  });
  revalidateAllCatalog();
}

// ─── Comment & Report Moderation ────────────────────────────────────────────

export async function adminDeleteComment(commentId: string, hard = false) {
  const me = await requireAdmin();
  if (hard) {
    await db().comment.delete({ where: { id: commentId } });
  } else {
    await db().comment.update({ where: { id: commentId }, data: { deletedAt: new Date() } });
  }
  await db().commentReport.updateMany({ where: { commentId, status: "OPEN" }, data: { status: "RESOLVED" } });
  await audit(me, `${hard ? "hard-" : ""}deleted comment ${commentId}`);
  revalidatePath("/admin");
}

export async function adminRestoreComment(commentId: string) {
  const me = await requireAdmin();
  await audit(me, `restored comment ${commentId}`);
  await db().comment.update({ where: { id: commentId }, data: { deletedAt: null } });
  revalidatePath("/admin");
}

export async function adminToggleSpoiler(commentId: string, spoiler: boolean) {
  const me = await requireAdmin();
  await audit(me, `set spoiler=${spoiler} on comment ${commentId}`);
  await db().comment.update({ where: { id: commentId }, data: { spoiler } });
  revalidatePath("/admin");
}

export async function resolveReport(reportId: string, status: "RESOLVED" | "DISMISSED") {
  const me = await requireAdmin();
  await audit(me, `set report ${reportId} to ${status}`);
  await db().commentReport.update({ where: { id: reportId }, data: { status } });
  revalidatePath("/admin");
}
