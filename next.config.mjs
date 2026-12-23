import { fileURLToPath } from "node:url";

/** @type {import('next').NextConfig} */
const nextConfig = {
  devIndicators: false,
  // Docker image: `node server.js` with only the traced dependencies.
  output: "standalone",
  // Shared Redis cache for every replica (see the file). Next's in-memory copy would let pods disagree.
  cacheHandler: fileURLToPath(new URL("./cache-handler.mjs", import.meta.url)),
  cacheMaxMemorySize: 0,
  // Set by the image build (the commit SHA). During a rolling update, a client on the old build
  // gets a full reload instead of a broken client-side navigation against the new pod.
  deploymentId: process.env.DEPLOYMENT_ID || undefined,
  // Loaded by Node at runtime instead of bundled: @consumet/extensions require()s got-scraping,
  // which is ESM-only (exports has no "require" condition), so Turbopack can't resolve it.
  serverExternalPackages: ["@consumet/extensions", "got-scraping"],
};

export default nextConfig;
