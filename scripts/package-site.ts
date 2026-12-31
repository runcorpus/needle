import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { archiveBase } from "../src/lib/run-archive";

// Build Output API v3. Only the verified static export goes to the deploy job.
export function siteConfig(sha: string | undefined) {
  const base = archiveBase(sha);
  if (!base) throw new Error("A commit is required for production archive links");
  return {
    version: 3,
    routes: [
      {
        src: "^(/runs/(index\\.json|[\\w.-]+/([\\w.-]+\\.(json|jsonl|csv)|evidence/[0-9]+\\.json)))$",
        status: 307, headers: { Location: base + "$1" },
      },
      { src: "^/((runs|suites)/[\\w-]+)/$", status: 308, headers: { Location: "/$1" } },
      { src: "^/index\\.html$", status: 308, headers: { Location: "/" } },
      { src: "^/((runs|suites)/[\\w.-]+)\\.html$", status: 308, headers: { Location: "/$1" } },
      { src: "^/$", dest: "/index.html" },
      { src: "^/((runs|suites)/[\\w-]+)$", dest: "/$1.html" },
      { handle: "filesystem" },
      { src: "^/.*$", status: 404, dest: "/404.html" },
    ],
    overrides: {
      "opengraph-image": { contentType: "image/png" },
      "results.md": { contentType: "text/markdown; charset=utf-8" },
    },
  };
}

if (import.meta.main) {
  const config = siteConfig(process.env.VERCEL_GIT_COMMIT_SHA);
  const output = ".vercel/output";
  mkdirSync(".vercel", { recursive: true });
  mkdirSync(output);
  writeFileSync(output + "/config.json", JSON.stringify(config));
  cpSync("out", output + "/static", { recursive: true });
}
