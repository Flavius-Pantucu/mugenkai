// Next.js server cache (unstable_cache entries, ISR pages) shared by every replica through Redis,
// so revalidateTag() on one pod (a cron sync, an admin edit) invalidates the entry on all of them.
// Loaded by Node directly from next.config.mjs `cacheHandler`, outside the app bundle: plain JS.
// Without REDIS_URL (local dev, the Docker build) entries live in this process's memory.
import v8 from "node:v8";
import { connectRedis, PREFIX } from "./redis-connect.mjs";

const ENTRY_TTL_S = 2 * 24 * 3600; // bounds the store: unrequested entries age out
const TAG_TTL_S = ENTRY_TTL_S + 24 * 3600; // a tag timestamp must outlive every entry it can invalidate
const TAGS_HEADER = "x-next-cache-tags";

const client = connectRedis(`${PREFIX}next:`);

// ponytail: unbounded, only used without Redis (dev and build), where the process is short-lived.
const memoryEntries = new Map();
const memoryTags = new Map();

async function revalidatedSince(tags, lastModified) {
  const times = client ? await client.mget(tags.map((t) => `tag:${t}`)) : tags.map((t) => memoryTags.get(t));
  return times.some((t) => t != null && Number(t) > lastModified);
}

export default class CacheHandler {
  async get(key, ctx) {
    try {
      const raw = client ? await client.getBuffer(`entry:${key}`) : memoryEntries.get(key);
      if (!raw) return null;
      // v8 serialization keeps the Buffer and Map values that APP_PAGE entries carry (rscData, segmentData).
      const entry = v8.deserialize(raw);
      const tags = [...entry.tags, ...(ctx?.tags ?? []), ...(ctx?.softTags ?? [])];
      // ponytail: a revalidated tag means a blocking refresh, even for revalidateTag(tag, "max")
      // (stale-while-revalidate on one pod). Fine at this traffic; keep stale-time per tag if it matters.
      if (tags.length > 0 && (await revalidatedSince(tags, entry.lastModified))) return null;
      return entry;
    } catch (err) {
      console.error("cache-handler get:", err.message);
      return null; // a cache miss, never a failed request
    }
  }

  async set(key, data, ctx) {
    try {
      if (!data) {
        client ? await client.del(`entry:${key}`) : memoryEntries.delete(key);
        return;
      }
      const headerTags = String(data.headers?.[TAGS_HEADER] ?? "").split(",").filter(Boolean);
      const raw = v8.serialize({
        value: data,
        lastModified: Date.now(),
        tags: [...(ctx?.tags ?? []), ...headerTags],
        cacheControl: ctx?.fetchCache ? undefined : ctx?.cacheControl,
      });
      client ? await client.set(`entry:${key}`, raw, "EX", ENTRY_TTL_S) : memoryEntries.set(key, raw);
    } catch (err) {
      console.error("cache-handler set:", err.message);
    }
  }

  async revalidateTag(tags) {
    tags = [tags].flat();
    if (tags.length === 0) return;
    const now = String(Date.now());
    if (!client) {
      for (const t of tags) memoryTags.set(t, now);
      return;
    }
    const tx = client.multi();
    for (const t of tags) tx.set(`tag:${t}`, now, "EX", TAG_TTL_S);
    await tx.exec();
  }

  resetRequestCache() {}
}
