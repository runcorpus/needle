import type { NextConfig } from "next";

const sha = process.env.VERCEL_GIT_COMMIT_SHA;
if (sha && !/^[0-9a-f]{40}$/.test(sha)) throw new Error("Invalid Git commit for the run archive");
const archive = sha ? `https://raw.githubusercontent.com/runcorpus/needle/${sha}/public` : "";

const config: NextConfig = {
  devIndicators: false,
  env: { NEXT_PUBLIC_RUN_ARCHIVE: archive },
  // Preserve published artifact URLs, including paths inside downloaded manifests.
  async redirects() {
    if (!archive) return [];
    return ["/runs/index.json", "/runs/:runId/:file+"].map(source => ({
      source,
      destination: archive + source,
      permanent: false,
    }));
  },
  // Run pages are prerendered before Vercel packages the site.
  outputFileTracingExcludes: { "/*": ["./.evals/**/*", "./public/runs/**/*"] },
};

export default config;
