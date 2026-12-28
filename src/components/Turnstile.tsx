"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Cloudflare Turnstile, the bot check on sign-up and password reset.
 *
 * Invisible unless Cloudflare wants a click. Without a site key (local dev) it
 * renders nothing. The server checks the token when TURNSTILE_SECRET_KEY is set.
 */
const SITE_KEY = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
const SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

interface TurnstileApi {
  render: (el: HTMLElement, options: Record<string, unknown>) => string;
  remove: (id: string) => void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

let loading: Promise<TurnstileApi> | null = null;

function loadTurnstile(): Promise<TurnstileApi> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  loading ??= new Promise<TurnstileApi>((resolve, reject) => {
    const fail = () => {
      loading = null;
      reject(new Error("Turnstile did not load"));
    };
    const script = document.createElement("script");
    script.src = SCRIPT_SRC;
    script.async = true;
    script.onload = () => (window.turnstile ? resolve(window.turnstile) : fail());
    script.onerror = fail;
    document.head.appendChild(script);
  });
  return loading;
}

function Widget({ onToken }: { onToken: (token: string | null) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let id: string | undefined;
    let gone = false;
    const fail = () => {
      if (gone) return;
      onToken(null);
      setFailed(true);
    };
    loadTurnstile()
      .then((turnstile) => {
        if (gone || !box.current) return;
        id = turnstile.render(box.current, {
          sitekey: SITE_KEY,
          appearance: "interaction-only",
          callback: (token: string) => {
            setFailed(false);
            onToken(token);
          },
          "expired-callback": () => onToken(null),
          "error-callback": fail,
        });
      })
      .catch(fail);
    return () => {
      gone = true;
      if (id) window.turnstile?.remove(id);
    };
  }, [onToken]);

  return (
    <div>
      <div ref={box} />
      {failed && (
        <p role="alert" className="text-sm">
          The bot check did not load. Allow challenges.cloudflare.com in your content blocker, then reload the page.
        </p>
      )}
    </div>
  );
}

/**
 * The widget plus its token, for one form. A token works once: call `reset`
 * after every failed submit.
 */
export function useTurnstile() {
  const [token, setToken] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const reset = useCallback(() => {
    setToken(null);
    setRound((n) => n + 1);
  }, []);
  return {
    ready: !SITE_KEY || token !== null,
    headers: (token ? { "x-captcha-response": token } : {}) as Record<string, string>,
    reset,
    widget: SITE_KEY ? <Widget key={round} onToken={setToken} /> : null,
  };
}
