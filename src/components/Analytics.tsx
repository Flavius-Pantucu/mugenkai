"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { GoogleAnalytics, sendGAEvent } from "@next/third-parties/google";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import { createLocalStore } from "@/lib/local-store";

/**
 * Google Analytics, loaded only after the visitor accepts: GA sets cookies, and EU visitors
 * have to opt in first. The choice lives in localStorage; null = not asked yet (banner shows).
 * NEXT_PUBLIC_GA_ID is baked in per environment at build time; unset (dev, staging) = no GA, no banner.
 */
const GA_ID = process.env.NEXT_PUBLIC_GA_ID;
export const consentStore = createLocalStore("mugenkai:analytics-consent", z.enum(["granted", "denied"]).nullable(), null);

/** How long the document title must hold still before a view is reported. */
const TITLE_SETTLE_MS = 300;
/** Report anyway past this, rather than lose the view to a title that never settles. */
const TITLE_DEADLINE_MS = 2000;

/**
 * A page_view for every client-side navigation (from morfo's conditional-analytics.tsx).
 * GoogleAnalytics reports only the document load, and in the App Router every later page is a
 * history push, so GA would see one view per visit. The title is streamed after a navigation,
 * so the view is sent once the title stops changing.
 */
function PageViews() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const reportedUrl = useRef<string | null>(null);

  useEffect(() => {
    const url = globalThis.location.href;
    // The config call already reported the page this mounted on (document load or the moment of consent).
    if (reportedUrl.current === null) {
      reportedUrl.current = url;
      return;
    }
    if (reportedUrl.current === url) return;
    reportedUrl.current = url;

    let settle: ReturnType<typeof setTimeout>;
    const send = () => {
      clearTimeout(settle);
      clearTimeout(deadline);
      observer.disconnect();
      sendGAEvent("event", "page_view", { page_location: url, page_title: document.title });
    };
    const restartSettleTimer = () => {
      clearTimeout(settle);
      settle = setTimeout(send, TITLE_SETTLE_MS);
    };
    const observer = new MutationObserver(restartSettleTimer);
    observer.observe(document.head, { childList: true, subtree: true, characterData: true });
    const deadline = setTimeout(send, TITLE_DEADLINE_MS);
    restartSettleTimer();
    return () => {
      clearTimeout(settle);
      clearTimeout(deadline);
      observer.disconnect();
    };
  }, [pathname, searchParams]);

  return null;
}

export function Analytics() {
  const consent = consentStore.useValue();
  // The server can't know the choice: render the banner only once mounted, or it flashes for everyone.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  if (!GA_ID) return null;

  if (consent === "granted") {
    return (
      <>
        <GoogleAnalytics gaId={GA_ID} />
        <Suspense fallback={null}>
          <PageViews />
        </Suspense>
      </>
    );
  }
  if (consent === "denied" || !mounted) return null;

  return (
    <div
      role="dialog"
      aria-label="Cookie consent"
      className="fixed inset-x-3 bottom-3 z-50 mx-auto max-w-xl rounded-xl border border-white/10 bg-zinc-900/95 p-4 text-sm text-zinc-300 shadow-2xl backdrop-blur sm:bottom-5"
    >
      <p>
        We'd like to use Google Analytics cookies to see which pages people use, so we can improve the site. Nothing is
        loaded unless you accept.{" "}
        <Link href="/privacy" className="text-lagoon-300 underline-offset-4 hover:underline">
          Privacy policy
        </Link>
      </p>
      <div className="mt-3 flex justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={() => consentStore.write(() => "denied")}>
          Decline
        </Button>
        <Button size="sm" onClick={() => consentStore.write(() => "granted")}>
          Accept
        </Button>
      </div>
    </div>
  );
}

/** Footer link: forgets the choice, so the banner asks again (withdrawing must be as easy as accepting). */
export function CookieSettingsButton() {
  if (!GA_ID) return null;
  return (
    <button
      type="button"
      onClick={() => {
        // Stop the loaded gtag from writing its cookies again before the reload.
        (window as unknown as Record<string, boolean>)[`ga-disable-${GA_ID}`] = true;
        // GA's cookies stay until they expire unless removed: drop them along with the choice.
        for (const c of document.cookie.split(";")) {
          const name = c.split("=")[0].trim();
          if (name === "_ga" || name.startsWith("_ga_")) {
            document.cookie = `${name}=; Max-Age=0; path=/; domain=.${location.hostname.split(".").slice(-2).join(".")}`;
            document.cookie = `${name}=; Max-Age=0; path=/`;
          }
        }
        consentStore.write(() => null);
        // GA is already loaded in this page if it was accepted: reload so a decline takes effect now.
        location.reload();
      }}
      className="text-xs text-zinc-500 underline-offset-4 hover:text-lagoon-300 hover:underline"
    >
      Cookie settings
    </button>
  );
}
