import type Redis from "ioredis";
import { connectRedis } from "../../redis-connect.mjs";

// The app's shared client (rate limits, play tickets). null without REDIS_URL (local dev).
const globalForRedis = globalThis as { redis?: Redis | null };

export function redis(): Redis | null {
  if (globalForRedis.redis === undefined) globalForRedis.redis = connectRedis();
  return globalForRedis.redis;
}
