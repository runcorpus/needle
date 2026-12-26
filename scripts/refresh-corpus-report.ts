import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  aggregateCorpusWeek, percentile,
  type CorpusWeeklyReport, type MeasuredBatch,
} from "../src/lib/corpus-report";
import { LOCAL_RUNS_DIR, loadLocalRunBundle, loadRunBundle, loadRunIndex } from "../src/lib/runs";
import type { ProviderQueryResult, RunIndex } from "../src/lib/types";
import { relevanceSuite } from "../src/lib/upstream";

const local = process.argv.includes("--local");
const output = local ? join(LOCAL_RUNS_DIR, "corpus-report.json") : "data/corpus-report.json";
const now = new Date();
const weekStart = now.getTime() - 7 * 24 * 60 * 60 * 1000;
const { runs } = local
  ? JSON.parse(await readFile(join(LOCAL_RUNS_DIR, "index.json"), "utf8").catch(() => '{"runs":[]}')) as RunIndex
  : await loadRunIndex();
const loadBundle = local ? loadLocalRunBundle : loadRunBundle;
const batches: MeasuredBatch[] = [];
const latency = { search: [] as number[], agent: [] as number[] };

function score(result: ProviderQueryResult | null | undefined, relevance: boolean) {
  if (!result || result.unscoredReason) return null;
  if (relevance) return typeof result.ndcg === "number" && Number.isFinite(result.ndcg) ? result.ndcg : null;
  return result.hitRank == null ? 0 : 1;
}

for (const run of runs) {
  if (run.simulated || run.slice) continue;
  if (!local && run.sampleSize) continue;
  const date = Date.parse(run.upstreamRunDate);
  if (!Number.isFinite(date) || date < weekStart || date > now.getTime()) continue;
  const bundle = await loadBundle(run.id);
  if (bundle?.agent.discoveryMode !== "eve" || bundle.agent.grading !== "needle") continue;
  const relevance = relevanceSuite(run.vertical);
  const batch: MeasuredBatch = { id: run.id, suite: run.vertical, questions: [] };
  for (const question of bundle.questions) {
    const result = question.corpusAgent;
    const measured = score(result, relevance);
    const ultimate = score(question.providersNeedle.ultimate, relevance);
    if (measured !== null && ultimate !== null) {
      batch.questions.push({ queryId: question.queryId, bucket: question.bucket, score: measured, ultimate });
    }
    const timing = result?.timing;
    if (!timing) continue;
    if (Number.isFinite(timing.agentMs) && timing.agentMs > 0) latency.agent.push(timing.agentMs);
    for (const ms of timing.searchMs) if (Number.isFinite(ms) && ms > 0) latency.search.push(ms);
  }
  if (batch.questions.length) batches.push(batch);
}

function timings(values: number[]): [number, number] | null {
  return values.length ? [percentile(values, 0.50), percentile(values, 0.95)] : null;
}

const report: CorpusWeeklyReport = {
  windowEnd: now.toISOString(),
  agent: {
    ...aggregateCorpusWeek(batches),
    latency: { search: timings(latency.search), agent: timings(latency.agent) },
  },
};
const priorText = await readFile(output, "utf8").catch(() => null);
const prior = priorText ? JSON.parse(priorText) as CorpusWeeklyReport : null;
if (!prior || JSON.stringify({ ...prior, windowEnd: report.windowEnd }) !== JSON.stringify(report)) {
  await mkdir(dirname(output), { recursive: true });
  await writeFile(`${output}.tmp`, `${JSON.stringify(report, null, 2)}\n`);
  await rename(`${output}.tmp`, output);
}
console.log(`Saved ${local ? "local " : ""}Corpus 7-day aggregates from ${batches.length} measured Agent batches to ${output}.`);
