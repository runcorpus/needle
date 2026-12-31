import { archiveBase } from "./src/lib/run-archive";

const base = archiveBase(process.env.VERCEL_GIT_COMMIT_SHA);

export const config = {
  framework: null,
  buildCommand: "bun run build",
  outputDirectory: "out",
  cleanUrls: true,
  trailingSlash: false,
  headers: [
    { source: "/opengraph-image", headers: [{ key: "Content-Type", value: "image/png" }] },
    { source: "/results.md", headers: [{ key: "Content-Type", value: "text/markdown; charset=utf-8" }] },
  ],
  // Next's static navigation files also live under /runs/:runId/.
  redirects: base ? [
    { source: "/runs/index.json", destination: base + "/runs/index.json", permanent: false },
    { source: "/runs/:runId/:file([\\w.-]+\\.(?:json|jsonl|csv))", destination: base + "/runs/:runId/:file", permanent: false },
    { source: "/runs/:runId/evidence/:file(\\d+\\.json)", destination: base + "/runs/:runId/evidence/:file", permanent: false },
  ] : [],
};
