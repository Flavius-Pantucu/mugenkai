// One Redis connection for the app (src/server/redis.ts) and for the Next.js cache handler
// (cache-handler.mjs, which Node loads outside the bundle: hence plain JS).
//
// REDIS_URL forms:
//   redis+sentinel://user:pass@host:26379/mymaster   the cluster: asks the Sentinels for the
//                                                    primary and follows failovers
//   redis://user:pass@host:6379                      local dev, a single node
// The cluster's Redis is shared by every app and this app's login only reaches keys that
// start with "mugenkai:", so every key gets that prefix.
import Redis from "ioredis";

export const PREFIX = "mugenkai:";

/** @returns {Redis | null} null without REDIS_URL: callers fall back to process memory. */
export function connectRedis(prefix = PREFIX, url = process.env.REDIS_URL) {
  if (!url) return null;
  // Fail fast: every caller treats a Redis error as a miss, never as a failed request.
  const options = { keyPrefix: prefix, maxRetriesPerRequest: 1, commandTimeout: 1000 };
  let client;
  if (url.startsWith("redis+sentinel://")) {
    const u = new URL(url);
    client = new Redis({
      ...options,
      sentinels: [{ host: u.hostname, port: Number(u.port) || 26379 }],
      name: decodeURIComponent(u.pathname.slice(1)) || "mymaster",
      username: decodeURIComponent(u.username) || undefined,
      password: decodeURIComponent(u.password) || undefined,
    });
  } else {
    client = new Redis(url, options);
  }
  // Without a listener a dropped connection is an unhandled 'error' event on every retry.
  client.on("error", (err) => console.error(`redis (${prefix}):`, err.message));
  return client;
}
