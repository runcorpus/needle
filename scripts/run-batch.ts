import { executeRun } from "../src/lib/runner";
import { loadConfig, requireAgent } from "../src/lib/refresh-plan";
import { describeRun, discoverUpstreamRuns, fetchBatch } from "../src/lib/upstream";

function parseArgs(argv: string[]) {
  const args: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      args[key] = next;
      i++;
    } else {
      args[key] = true;
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const supported = new Set(["run", "vertical", "sample", "harness", "dry-run"]);
  const unknown = Object.keys(args).find((key) => !supported.has(key));
  if (unknown) throw new Error(`Unknown option: --${unknown}`);
  requireAgent(args.harness);
  const sampleSize = typeof args.sample === "string" ? Number(args.sample) : undefined;
  if (args.sample !== undefined && (!sampleSize || !Number.isSafeInteger(sampleSize) || sampleSize < 1)) {
    throw new Error("--sample requires a positive question count.");
  }
  const config = await loadConfig();
  const runId = typeof args.run === "string" ? args.run : undefined;
  const vertical = typeof args.vertical === "string" ? args.vertical : undefined;
  if (vertical && !config.verticals.some((v) => v.id === vertical)) throw new Error(`Unknown vertical: ${vertical}`);
  const descriptors = runId
    ? await describeRun(config.upstreamRepo, runId)
    : await discoverUpstreamRuns(config);
  const selected = descriptors.filter((run) =>
    (!vertical || run.vertical === vertical) && (runId || config.verticals.some((v) => v.id === run.vertical && v.enabled)));
  const latest = new Map(selected.map((run) => [run.vertical, run]));
  if (!latest.size) throw new Error("No matching published NEEDLE batch.");
  for (const run of latest.values()) {
    const suite = config.verticals.find((v) => v.id === run.vertical)!;
    const batch = await fetchBatch({ upstreamRepo: config.upstreamRepo, runId: run.runId, vertical: suite.id });
    if (!batch) continue;
    if (!batch.queries.length) throw new Error(`No matching questions in ${suite.id} batch ${run.runId}`);
    const upstream = sampleSize ? {
      ...batch,
      queries: batch.queries.slice(0, sampleSize),
      sourceRows: batch.sourceRows.slice(0, sampleSize),
      ultimate: batch.ultimate.slice(0, sampleSize),
      // Published provider summaries cover the full batch, not this preview.
      providers: sampleSize < batch.queries.length ? [] : batch.providers,
    } : batch;
    console.log(`[needle] ${run.runId} ${suite.id}: ${upstream.queries.length} queries${sampleSize ? " (preview)" : ""} · Agent`);
    if (!args["dry-run"]) {
      await executeRun({ upstream, sampleSize, batchQueryCount: batch.queries.length, config });
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
