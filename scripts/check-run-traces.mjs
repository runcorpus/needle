import { globSync, mkdtempSync, readFileSync, renameSync } from "node:fs";
import { resolve, sep } from "node:path";

// Run after next build. Published runs must work without the archive in functions.
const { routes } = JSON.parse(readFileSync(".next/prerender-manifest.json", "utf8"));
const { runs } = JSON.parse(readFileSync("public/runs/index.json", "utf8"));
for (const run of runs) {
  if (!run.simulated && run.agentPath && !routes[`/runs/${run.id}`]) {
    throw new Error(`Missing prerendered run: ${run.id}`);
  }
}

const archive = resolve("public/runs") + sep;
for (const trace of globSync(".next/server/app/**/*.nft.json")) {
  const { files } = JSON.parse(readFileSync(trace, "utf8"));
  const included = files.find(file => resolve(trace, "..", file).startsWith(archive));
  if (included) throw new Error(`${trace} bundles a public run: ${included}`);
}

// Only the disposable Vercel build checkout should have its archive moved.
// Keep it available through prerendering, then outside public/ for packaging.
if (process.argv.includes("--stage-vercel")) {
  const sha = process.env.VERCEL_GIT_COMMIT_SHA;
  if (!process.env.VERCEL_DEPLOYMENT_ID || !sha) throw new Error("Expected a Vercel Git deployment");
  const base = `https://raw.githubusercontent.com/runcorpus/needle/${sha}/public`;
  const { redirects } = JSON.parse(readFileSync(".next/routes-manifest.json", "utf8"));
  for (const source of ["/runs/index.json", "/runs/:runId/:file+"]) {
    if (!redirects.some(rule => rule.source === source && rule.destination === base + source && rule.statusCode === 307)) {
      throw new Error(`Missing GitHub archive redirect for ${source}`);
    }
  }
  renameSync("public/runs", resolve(mkdtempSync(".run-archive-"), "runs"));
  console.log("Excluded public/runs from static output after verifying the GitHub archive redirects.");
}
