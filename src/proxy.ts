import { NextResponse, type NextRequest } from "next/server";

const MAX_API_BODY_BYTES = 2 * 1024 * 1024; // 2 MB

/**
 * Next.js 16 request proxy: enforces payload size bounds on API routes and attaches
 * baseline security headers across the site. Single source for security headers.
 */
export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (pathname.startsWith("/api/")) {
    const contentLength = Number(request.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_API_BODY_BYTES) {
      return NextResponse.json({ error: "payload_too_large", message: "Request body exceeds 2 MB limit" }, { status: 413 });
    }
  }

  // Stop other sites from hotlinking streams through our bandwidth: browsers mark cross-site
  // requests with Sec-Fetch-Site. ponytail: curl/scripts can omit it; signed proxy URLs would close that.
  if (pathname.startsWith("/api/proxy") || pathname.startsWith("/api/download")) {
    const site = request.headers.get("sec-fetch-site");
    if (site === "cross-site" || site === "same-site") {
      return NextResponse.json({ error: "forbidden" }, { status: 403 });
    }
  }

  const res = NextResponse.next();
  res.headers.set("X-Content-Type-Options", "nosniff");
  res.headers.set("X-Frame-Options", "SAMEORIGIN");
  res.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  res.headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  // API responses (incl. proxied upstream bytes) are data, never pages: if one is ever opened
  // as a document, it gets an opaque origin and no script, so it can't act as the signed-in user.
  if (pathname.startsWith("/api/")) res.headers.set("Content-Security-Policy", "default-src 'none'; sandbox");
  // Pages: block clickjacking, <base> hijack, plugins and off-site form posts. No script-src yet:
  // a nonce-based one forces dynamic rendering of every page.
  else res.headers.set("Content-Security-Policy", "frame-ancestors 'self'; base-uri 'self'; object-src 'none'; form-action 'self'");
  if (process.env.NODE_ENV === "production") {
    res.headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  return res;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
