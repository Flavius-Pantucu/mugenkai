import { redis } from "@/server/redis";

export interface TicketData {
  anilistId?: number;
  malId?: number;
  episode: number;
  audio: "sub" | "dub";
  server: string;
  startAt?: number;
  createdAt: number;
}

// Tickets for `/embed?t={ticket}`. In Redis so any replica can resolve a ticket another one issued;
// process memory without REDIS_URL (local dev) or while Redis is unreachable.
const TTL_S = 6 * 3600;
const memory = new Map<string, TicketData>();

export async function saveTicket(id: string, data: TicketData) {
  const saved = await redis()
    ?.set(`ticket:${id}`, JSON.stringify(data), "EX", TTL_S)
    .catch(() => null);
  // ponytail: memory fallback never expires, only used without Redis; add an LRU bound if that outlives dev.
  if (!saved) memory.set(id, data);
}

export async function getTicket(id: string): Promise<TicketData | null> {
  const raw = await redis()
    ?.get(`ticket:${id}`)
    .catch(() => null);
  return raw ? (JSON.parse(raw) as TicketData) : (memory.get(id) ?? null);
}
