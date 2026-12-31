import { deepStrictEqual, equal } from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

// Verify the exported inspector against the published questions independently
// of the build, including old batches that use different retrieval formats.
const { runs } = JSON.parse(readFileSync("public/runs/index.json", "utf8"));
let checked = 0;
for (const run of runs) {
  if (run.simulated || !run.agentPath) continue;
  const { id } = run;
  const { queries } = JSON.parse(readFileSync(`public/runs/${id}/inputs.json`, "utf8"));
  const data = JSON.parse(gunzipSync(readFileSync(`out/questions/${id}.gz`)).toString("utf8"));
  equal(data.id, id);
  equal(data.corpusRunDate, run.corpusRunDate, `Stale report for ${id}`);
  deepStrictEqual(data.questions.map(q => q.queryId), queries.map(q => q.queryId), `Question mismatch for ${id}`);
  for (const question of data.questions) {
    const { evidenceFile, corpusAgent } = question;
    equal("providersNeedle" in question, false, `Provider details in inspector: ${id}`);
    if (evidenceFile) {
      const evidence = JSON.parse(readFileSync("public" + evidenceFile, "utf8"));
      equal(Array.isArray(evidence[corpusAgent.engine]), true, `Missing Corpus evidence: ${evidenceFile}`);
      for (const key of Object.keys(evidence)) {
        equal(key === "corpus" || key === "corpus-agent", true, `Unexpected provider in ${evidenceFile}`);
      }
      equal(existsSync("out" + evidenceFile), false, `Raw evidence in export: ${evidenceFile}`);
    }
  }
  checked += data.questions.length;
}
console.log(`Verified ${checked} exported questions`);
