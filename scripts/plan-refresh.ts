import { appendFile } from "node:fs/promises";
import { dueSuiteRuns, loadConfig, loadLedger } from "../src/lib/refresh-plan";
import { describeRun, discoverUpstreamRuns, preflightBatch, relevanceSuite } from "../src/lib/upstream";

const config = await loadConfig();
const { RUN_ID: runId, VERTICAL: vertical, UPGRADE_PENDING: upgradePending, GITHUB_OUTPUT: output } = process.env;

const suites = config.verticals.filter((suite) => suite.enabled && (!vertical || suite.id === vertical));
const upstream = runId
  ? await describeRun(config.upstreamRepo, runId)
  : await discoverUpstreamRuns(config);
const selected = runId
  ? upstream.filter((run) => !vertical || run.vertical === vertical)
    .map((run) => ({ run }))
  : dueSuiteRuns(suites, upstream, await loadLedger(), upgradePending === "true");

if (runId && !selected.length) throw new Error(`No matching published NEEDLE suite in ${runId}`);
const ready = (await Promise.all(selected.map(async (entry) => {
  const { run } = entry;
  if (!runId) {
    const archived = await describeRun(config.upstreamRepo, run.runId, { allowMissing: true });
    if (!archived.some(({ vertical }) => vertical === run.vertical)) {
      console.log(`Waiting for the ${run.vertical} archive for ${run.runId}.`);
      return null;
    }
  }
  if (relevanceSuite(run.vertical)) {
    const batch = await preflightBatch({ upstreamRepo: config.upstreamRepo, ...run });
    if (!batch) return null;
  }
  return entry;
}))).filter((entry) => entry !== null);

const matrix = { include: ready.map(({ run }) => ({
  vertical: run.vertical,
  run_id: run.runId,
})) };
console.log(`Planned ${matrix.include.length} suite(s) for Agent.`);
if (output) {
  const batch = vertical ? matrix.include[0] : undefined;
  await appendFile(output, [
    `matrix=${JSON.stringify(matrix)}`,
    `has_work=${matrix.include.length > 0}`,
    `run_id=${batch?.run_id ?? ""}`,
  ].join("\n") + "\n");
}
