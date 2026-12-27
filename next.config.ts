import type { NextConfig } from "next";

const config: NextConfig = {
  devIndicators: false,
  // Run pages are prerendered. Downloads are served directly from public/.
  outputFileTracingExcludes: { "/*": ["./.evals/**/*", "./public/runs/**/*"] },
};

export default config;
