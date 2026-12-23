import * as Sentry from "@sentry/nextjs";

/**
 * Server errors go to our own GlitchTip through the Sentry SDK (GlitchTip speaks its protocol).
 * Pods can't resolve the tailnet host, so the cluster sets SENTRY_DSN to GlitchTip's in-cluster
 * address; locally it falls back to the browser DSN. No DSN: the SDK stays off.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    Sentry.init({
      dsn: process.env.SENTRY_DSN || process.env.NEXT_PUBLIC_SENTRY_DSN,
      environment: process.env.NEXT_PUBLIC_APP_ENV ?? "development",
      // Errors only: every span is a row in GlitchTip's Postgres.
      tracesSampleRate: 0,
      sendDefaultPii: false,
    });
  }
}

/** Every error thrown in a server component, route handler or server action reaches GlitchTip through this. */
export const onRequestError = Sentry.captureRequestError;
