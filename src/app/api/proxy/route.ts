import { NextRequest, NextResponse } from "next/server";
import { checkRateLimit, clientIp, logSecurityEvent, tooManyRequestsResponse } from "@/server/http";
import { safeFetch } from "@/server/safe-net";
import { isSafePublicUrl, safeMediaType } from "@/shared/validators";

export const dynamic = "force-dynamic";

const CORS_HEADERS = {
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "*",
};

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: CORS_HEADERS,
  });
}

function rewriteHls(
  manifest: string,
  manifestUrl: string,
  proxyBase: string,
  hParam?: string
): string {
  const base = manifestUrl.substring(0, manifestUrl.lastIndexOf("/") + 1);

  return manifest
    .split("\n")
    .map((line) => {
      const trimmed = line.trim();

      if (trimmed.startsWith("#")) {
        return line.replace(/URI="([^"]+)"/g, (_, uri) => {
          let abs = uri;
          if (!uri.startsWith("http://") && !uri.startsWith("https://")) {
            abs = uri.startsWith("/")
              ? new URL(uri, manifestUrl).href
              : base + uri;
          }
          const enc = encodeURIComponent(abs);
          let proxied = `${proxyBase}?url=${enc}`;
          if (hParam) proxied += `&h=${encodeURIComponent(hParam)}`;
          return `URI="${proxied}"`;
        });
      }

      if (!trimmed) return line;

      let abs = trimmed;
      if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) {
        abs = trimmed.startsWith("/")
          ? new URL(trimmed, manifestUrl).href
          : base + trimmed;
      }

      const enc = encodeURIComponent(abs);
      let proxied = `${proxyBase}?url=${enc}`;
      if (hParam) proxied += `&h=${encodeURIComponent(hParam)}`;
      return proxied;
    })
    .join("\n");
}

export async function GET(request: NextRequest) {
  const rl = await checkRateLimit(request, "proxy", 300, 60_000);
  if (!rl.ok) return tooManyRequestsResponse(rl.headers, CORS_HEADERS);

  const { searchParams } = new URL(request.url);
  const targetUrl = searchParams.get("url");

  if (!targetUrl) {
    return NextResponse.json(
      { error: "Missing param: url" },
      { status: 400, headers: CORS_HEADERS }
    );
  }

  if (!isSafePublicUrl(targetUrl)) {
    logSecurityEvent("SSRF_BLOCKED", clientIp(request), "/api/proxy", targetUrl.slice(0, 200));
    return NextResponse.json(
      { error: "Prohibited URL (SSRF protection)" },
      { status: 403, headers: CORS_HEADERS }
    );
  }

  const hParam = searchParams.get("h");
  const upstreamHeaders: Record<string, string> = {
    Accept: "*/*",
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
    "Accept-Language": "en-US,en;q=0.9",
  };

  if (hParam) {
    try {
      const decoded = JSON.parse(Buffer.from(hParam, "base64").toString("utf8"));
      Object.assign(upstreamHeaders, decoded);
    } catch {}
  }

  const referer = searchParams.get("referer");
  if (referer) {
    upstreamHeaders["Referer"] = referer;
  } else if (!upstreamHeaders["Referer"] && !upstreamHeaders["referer"]) {
    try {
      const parsed = new URL(targetUrl);
      upstreamHeaders["Referer"] = `${parsed.protocol}//${parsed.host}/`;
    } catch {}
  }

  const range = request.headers.get("range");
  if (range) {
    upstreamHeaders["Range"] = range;
  }

  try {
    const upstream = await safeFetch(targetUrl, { headers: upstreamHeaders });

    if (!upstream.ok) {
      return NextResponse.json(
        { error: `Upstream returned ${upstream.status}` },
        { status: upstream.status === 404 ? 404 : 502, headers: CORS_HEADERS }
      );
    }

    const ct = upstream.headers.get("content-type") ?? "";
    const looksLikeHls =
      ct.toLowerCase().includes("mpegurl") ||
      targetUrl.split("?")[0].toLowerCase().endsWith(".m3u8");

    if (looksLikeHls) {
      const text = await upstream.text();
      if (text.trim().startsWith("#EXTM3U") || looksLikeHls) {
        const proxyBase = `${request.nextUrl.origin}/api/proxy`;
        const rewritten = rewriteHls(text, targetUrl, proxyBase, hParam ?? undefined);

        return new NextResponse(rewritten, {
          status: upstream.status,
          headers: {
            ...CORS_HEADERS,
            "Content-Type": "application/vnd.apple.mpegurl",
            "Cache-Control": "no-cache, no-store, must-revalidate",
          },
        });
      }
    }

    // Never let the caller or the upstream pick an executable type (text/html, svg…) on our origin.
    let contentType = safeMediaType(ct);
    if (
      targetUrl.split("?")[0].toLowerCase().endsWith(".ts") &&
      (ct.startsWith("image/") || (ct.startsWith("text/") && !ct.includes("html")))
    ) {
      contentType = "video/mp2t";
    } else if (
      contentType === "application/octet-stream" &&
      targetUrl.split("?")[0].toLowerCase().endsWith(".mp4")
    ) {
      contentType = "video/mp4";
    }

    const isMediaChunk =
      contentType.startsWith("video/") ||
      targetUrl.includes(".ts") ||
      targetUrl.includes(".m4s");

    const outHeaders: Record<string, string> = {
      ...CORS_HEADERS,
      "Content-Type": contentType,
      "Cache-Control": isMediaChunk ? "public, max-age=86400, immutable" : "public, max-age=86400",
    };

    const cl = upstream.headers.get("content-length");
    if (cl) outHeaders["Content-Length"] = cl;
    const cr = upstream.headers.get("content-range");
    if (cr) outHeaders["Content-Range"] = cr;
    const ar = upstream.headers.get("accept-ranges");
    outHeaders["Accept-Ranges"] = ar ?? "bytes";

    return new NextResponse(upstream.body, {
      status: upstream.status,
      headers: outHeaders,
    });
  } catch (err: any) {
    if (err?.code === "ESSRF") {
      logSecurityEvent("SSRF_BLOCKED", clientIp(request), "/api/proxy", targetUrl.slice(0, 200));
      return NextResponse.json({ error: "Prohibited URL (SSRF protection)" }, { status: 403, headers: CORS_HEADERS });
    }
    console.error("[proxy] fetch failed:", err?.message || err);
    return NextResponse.json(
      { error: "Proxy fetch failed" },
      { status: 502, headers: CORS_HEADERS }
    );
  }
}
