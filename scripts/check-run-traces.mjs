import { globSync, readFileSync } from "node:fs";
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
