import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { isPublicIp, isSafePublicUrl } from "../shared/validators.ts";

// Outbound fetching of user-supplied URLs (the stream proxy routes). isSafePublicUrl only sees
// the URL text, so names that resolve to private IPs, and redirects to them, are caught here.

const ssrfError = (what: string) => Object.assign(new Error(`SSRF blocked: ${what}`), { code: "ESSRF" });

/** dns.lookup that refuses names resolving to private, link-local or metadata addresses. */
export const safeLookup = ((hostname: string, options: any, callback: any) => {
  if (typeof options === "function") [callback, options] = [options, {}];
  if (typeof options === "number") options = { family: options };
  dns.lookup(hostname, { ...options, all: true as const }, (err, addresses: dns.LookupAddress[]) => {
    if (err) return callback(err);
    const bad = addresses.find((a) => !isPublicIp(a.address));
    if (bad || addresses.length === 0) return callback(ssrfError(`${hostname} -> ${bad?.address ?? "nothing"}`));
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  });
}) as typeof dns.lookup;

// Agent options win over request options, so every socket from these agents uses safeLookup.
// IP literals skip lookup entirely; redirects to them are caught by checkRedirect below.
const agentOptions = { keepAlive: true, maxSockets: 60, maxFreeSockets: 20, timeout: 30_000, lookup: safeLookup };
export const safeHttpAgent = new http.Agent(agentOptions);
export const safeHttpsAgent = new https.Agent(agentOptions);

/** follow-redirects / axios `beforeRedirect` hook: refuses hops to unsafe hosts. */
export function checkRedirect(options: { protocol?: string; hostname?: string; host?: string }) {
  const host = (options.hostname ?? options.host ?? "").replace(/^\[|\]$/g, "");
  const url = `${options.protocol ?? "https:"}//${isIP(host) === 6 ? `[${host}]` : host}/`;
  if (!isSafePublicUrl(url)) throw ssrfError(`redirect to ${host}`);
}

/** Spread into axios.create / axios.get for any request whose URL came from a client. */
export const safeAxiosConfig = { httpAgent: safeHttpAgent, httpsAgent: safeHttpsAgent, beforeRedirect: checkRedirect, maxRedirects: 5 };

/** Resolves the URL's host and throws unless every address is public. */
export async function assertPublicUrl(url: string) {
  if (!isSafePublicUrl(url)) throw ssrfError(url.slice(0, 200));
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) return;
  const addresses = await dns.promises.lookup(host, { all: true });
  if (addresses.length === 0 || addresses.some((a) => !isPublicIp(a.address))) throw ssrfError(host);
}

/**
 * fetch() with every redirect hop checked by assertPublicUrl.
 * ponytail: check-then-connect leaves a DNS-rebinding window (undici does its own lookup);
 * route through an undici Agent with connect.lookup = safeLookup if that window matters.
 */
export async function safeFetch(url: string, init: RequestInit = {}, maxRedirects = 5): Promise<Response> {
  let current = url;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    await assertPublicUrl(current);
    const res = await fetch(current, { ...init, redirect: "manual" });
    const location = res.headers.get("location");
    if (res.status < 300 || res.status >= 400 || !location) return res;
    await res.body?.cancel();
    current = new URL(location, current).href;
  }
  throw ssrfError("too many redirects");
}
