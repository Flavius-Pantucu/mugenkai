/**
 * Asks Cloudflare whether a Turnstile token is good. No secret (local dev) means no check.
 * A failure to reach Cloudflare throws, so the form fails closed.
 */
export async function turnstilePassed(token: string | null, ip: string, secret: string | undefined): Promise<boolean> {
  if (!secret) return true;
  if (!token) return false;
  const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ secret, response: token, ...(ip !== "unknown" && { remoteip: ip }) }),
    signal: AbortSignal.timeout(10_000),
  });
  return ((await res.json()) as { success?: boolean }).success === true;
}
