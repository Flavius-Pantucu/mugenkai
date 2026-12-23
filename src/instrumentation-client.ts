import * as Sentry from "@sentry/nextjs";

// Browser errors to GlitchTip. NEXT_PUBLIC_* are baked in at build time per environment
// (GitHub Environment variables, see .github/workflows/build.yml).
Sentry.init({
  dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
  environment: process.env.NEXT_PUBLIC_APP_ENV ?? "development",
  tracesSampleRate: 0,
  sendDefaultPii: false,
});
