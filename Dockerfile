# syntax=docker/dockerfile:1
#
# Mugenkai: Next.js standalone server, run by Argo CD on flavius-server.
#
#   docker build -t mugenkai:local .
#
# One image runs two ways:
#   app        node server.js                     (default)
#   migrations prisma migrate deploy              (working dir /migrator, Argo CD PreSync job)

ARG NODE_VERSION=22

FROM node:${NODE_VERSION}-trixie-slim AS base
ENV NEXT_TELEMETRY_DISABLED=1 \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /app
# pnpm, at the version package.json's "packageManager" pins.
RUN corepack enable

# ── Dependencies ──────────────────────────────────────────────────────────────
FROM base AS deps
COPY package.json pnpm-lock.yaml ./
# No install scripts: `pnpm build` runs prisma generate itself, and sharp and
# the Tailwind oxide engine ship prebuilt binaries as optional dependencies.
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --ignore-scripts

# ── Build ─────────────────────────────────────────────────────────────────────
FROM base AS build
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# The commit SHA: next.config.mjs deploymentId, for rolling updates across replicas.
ARG DEPLOYMENT_ID
# Inlined into the browser bundle, so each environment builds its own image.
ARG NEXT_PUBLIC_APP_ENV
ARG NEXT_PUBLIC_SENTRY_DSN
ARG NEXT_PUBLIC_GA_ID
ARG NEXT_PUBLIC_TURNSTILE_SITE_KEY
ENV DEPLOYMENT_ID=$DEPLOYMENT_ID \
    NEXT_PUBLIC_APP_ENV=$NEXT_PUBLIC_APP_ENV \
    NEXT_PUBLIC_SENTRY_DSN=$NEXT_PUBLIC_SENTRY_DSN \
    NEXT_PUBLIC_GA_ID=$NEXT_PUBLIC_GA_ID \
    NEXT_PUBLIC_TURNSTILE_SITE_KEY=$NEXT_PUBLIC_TURNSTILE_SITE_KEY
# Without a DATABASE_URL the app is in demo mode and Next would prerender the catalog
# pages with the bundled demo data. A URL that is never reached keeps them dynamic.
RUN DATABASE_URL=postgresql://build:build@127.0.0.1:1/build pnpm build

# ── Migration runner: the Prisma CLI and the migrations, not the app's tree ──
FROM base AS migrator
WORKDIR /migrator
COPY package.json /tmp/app-package.json
# Install scripts stay on here: they fetch Prisma's schema engine.
RUN --mount=type=cache,target=/root/.npm node -e " \
      const p = require('/tmp/app-package.json'); \
      require('fs').writeFileSync('package.json', JSON.stringify({ private: true, type: 'module', \
        dependencies: { prisma: p.devDependencies.prisma } }));" \
 && npm install --omit=dev --no-audit --no-fund
COPY prisma.config.ts ./
COPY prisma ./prisma

# ── Runtime ───────────────────────────────────────────────────────────────────
FROM base AS runtime
# ffmpeg: episode downloads that mux a separate audio track (src/lib/episode-download.ts).
# openssl: Prisma's schema engine in the migrate job. tini: PID 1 that forwards
# SIGTERM and reaps ffmpeg children.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg openssl ca-certificates tini \
 && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    PORT=3000 \
    HOSTNAME=0.0.0.0

COPY --from=build --chown=node:node /app/.next/standalone ./
COPY --from=build --chown=node:node /app/.next/static ./.next/static
COPY --from=migrator /migrator /migrator

USER node
EXPOSE 3000
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "server.js"]
