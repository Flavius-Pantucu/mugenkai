import { BlockList, isIP } from "node:net";

/**
 * Shared Validation and Security Helpers (server-only: uses node:net)
 */

// In local development or testing, loopback is allowed for local streams and internal proxies.
const allowLocal = () => process.env.ALLOW_LOCAL_PROXY === "true" || process.env.NODE_ENV !== "production";

const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addAddress("::1", "ipv6");

const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["169.254.0.0", 16], // cloud metadata lives here
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) blocked.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
  ["::", 128],
  ["64:ff9b::", 96], // NAT64 can reach private IPv4
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) blocked.addSubnet(net, prefix, "ipv6");

/** IPv4-mapped IPv6 (::ffff:7f00:1 or ::ffff:127.0.0.1) → the IPv4 it maps to. */
function unmapIpv4(ip: string): string | null {
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (dotted) return dotted[1];
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip);
  if (!hex) return null;
  const [a, b] = [parseInt(hex[1], 16), parseInt(hex[2], 16)];
  return `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`;
}

/** True when an IP literal is a public unicast address (loopback only outside production). */
export function isPublicIp(ip: string): boolean {
  const addr = unmapIpv4(ip) ?? ip;
  const family = isIP(addr);
  if (!family) return false;
  const type = family === 4 ? "ipv4" : "ipv6";
  if (loopback.check(addr, type)) return allowLocal();
  return !blocked.check(addr, type);
}

/**
 * Validates whether a given URL is safe for server-side fetching (SSRF Protection).
 * Checks protocol, hostname and literal IPs only. DNS names are checked at connect time by
 * the guarded lookup in src/server/safe-net.ts, which every proxy route must fetch through.
 */
export function isSafePublicUrl(urlString: string): boolean {
  if (!urlString || typeof urlString !== "string") return false;

  try {
    const url = new URL(urlString.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;

    // URL keeps IPv6 brackets in hostname ("[::1]"); strip them before checking.
    const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (hostname === "localhost" || hostname.endsWith(".localhost")) return allowLocal();
    if (isIP(hostname)) return isPublicIp(hostname);
    return true;
  } catch {
    return false;
  }
}

// Types a proxied upstream may be served as. Anything else (text/html, image/svg+xml, *+xml, JS…)
// would run as a page on our origin, so it is downgraded to an inert download type.
const MEDIA_TYPES = new Set([
  "application/vnd.apple.mpegurl",
  "application/x-mpegurl",
  "application/octet-stream",
  "application/mp4",
  "text/vtt",
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/avif",
]);

export function safeMediaType(contentType: string | null | undefined): string {
  const base = (contentType ?? "").split(";")[0].trim().toLowerCase();
  if (MEDIA_TYPES.has(base) || /^(video|audio)\/[\w.+-]+$/.test(base)) return contentType!.trim();
  return "application/octet-stream";
}
