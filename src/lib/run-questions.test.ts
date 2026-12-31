import { expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { loadRunBundle, loadRunIndex } from "./runs";
import { questionPayload, readQuestions } from "./run-questions";

test("the static inspector keeps question scores, queries and evidence without intermediate rankings", async () => {
  const run = (await loadRunIndex()).runs[0];
  const { manifest, questions } = (await loadRunBundle(run.id))!;
  const data = questionPayload(manifest, questions);
  const bytes = gzipSync(JSON.stringify(data));
  const result = await readQuestions(new Response(bytes), manifest);
  expect(result.map(q => q.queryId)).toEqual(questions.map(q => q.queryId));
  expect(result[0]).not.toHaveProperty("providersNeedle");
  expect(result[0]).not.toHaveProperty("ultimateScore");
  expect(result[0].corpusAgent).toEqual(questions[0].corpusAgent);
  expect(result[0].agentDiscovery?.searchQueries).toEqual(questions[0].agentDiscovery?.searchQueries);
  expect(result[0].evidenceFile).toBe(questions[0].evidenceFile);
  expect(result[0].agentDiscovery).not.toHaveProperty("indexHits");
  for (const change of [{ id: "other" }, { corpusRunDate: "stale" }, { queryCount: -1 }]) {
    await expect(readQuestions(new Response(bytes), { ...manifest, ...change })).rejects.toThrow("Mismatched");
  }
});
