import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { archiveBase } from "../src/lib/run-archive";
import { questionPayload } from "../src/lib/run-questions";
import { loadRunBundle, loadRunIndex } from "../src/lib/runs";

const base = archiveBase(process.env.VERCEL_GIT_COMMIT_SHA);
if (process.env.VERCEL && !base) throw new Error("Expected a Vercel Git deployment");

// Next copies everything under public/ during export. Build a small input
// tree instead of moving the archive out of a developer's working directory.
mkdirSync(".cache", { recursive: true });
const site = mkdtempSync(".cache/site-");
const output = join(site, "out");
try {
  for (const source of ["app", "src", "data", "public", "next.config.ts", "postcss.config.mjs", "tsconfig.json", "package.json"]) {
    cpSync(source, join(site, source), {
      recursive: true,
      filter: path => path !== "public/runs" && path !== "app/local-runs" && !path.endsWith(".test.ts"),
    });
  }
  symlinkSync(resolve("node_modules"), join(site, "node_modules"), "dir");
  const build = spawnSync("next", ["build", ...process.argv.slice(2)], {
    cwd: site,
    stdio: "inherit",
    env: { ...process.env, NEEDLE_RUNS_DIR: resolve("public/runs"), NEXT_PUBLIC_RUN_ARCHIVE: base },
  });
  if (build.error) throw build.error;
  if (build.status !== 0) throw new Error("Static export failed");

  const { runs } = await loadRunIndex();
  if (!runs.length) throw new Error("Missing published run index");
  mkdirSync(join(output, "questions"));
  for (const { id } of runs) {
    const bundle = await loadRunBundle(id);
    if (!bundle || bundle.manifest.id !== id || bundle.questions.length !== bundle.manifest.queryCount) {
      throw new Error(`Incomplete published run: ${id}`);
    }
    const html = readFileSync(join(output, "runs", id + ".html"), "utf8");
    if (html.includes("providersNeedle") || (base && !html.includes(base + bundle.manifest.files.manifest))) {
      throw new Error(`Expected a lightweight report with the correct archive link: ${id}`);
    }
    const data = JSON.stringify(questionPayload(bundle.manifest, bundle.questions));
    writeFileSync(join(output, "questions", id + ".gz"), gzipSync(data, { level: 3 }));
  }
  if (existsSync(join(output, "runs/index.json")) || existsSync(join(output, "local-runs"))) {
    throw new Error("Static site must exclude raw runs and local previews");
  }
  rmSync("out", { recursive: true, force: true });
  renameSync(output, "out");
  console.log(`Exported ${runs.length} run reports to out/`);
} finally {
  rmSync(site, { recursive: true, force: true });
}
