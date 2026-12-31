import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { EveEvalResult } from "eve/evals";
import { CaseCheckpoints } from "./checkpoints";
import { caseCheckpointKey, checkpointReporter, runNeedleEveSuite, type NeedleEveResult, type NeedleEveRunParams } from "./runner";

test("completed questions survive interruption and failed questions remain retryable", async () => {
  expect(isAbsolute(new CaseCheckpoints("relative-path").directory)).toBe(true);
  const root = await mkdtemp(join(tmpdir(), "needle-checkpoints-"));
  const sessions = join(root, "sessions");
  const session = join(sessions, "completed");
  const snapshot = { ref: "org/source:latest", id: "snapshot", tag: null, uri: null, documents: 1, labels: {} };
  const params: NeedleEveRunParams = {
    suite: "legal-agent", cases: [{ index: 0, queryText: "First question" }, { index: 1, queryText: "Second question" }],
    indexSnapshot: { ...snapshot, ref: "_/index:latest", id: "index" }, registry: "https://example.com",
    agentModel: "test/model", zeroDataRetention: true, k: 5, snippetChars: 2000,
  };
  try {
    const store = new CaseCheckpoints("test-batch", root);
    const keys = Object.fromEntries(params.cases.map((row) => [row.index, caseCheckpointKey(params, row)]));
    await mkdir(session, { recursive: true });
    await writeFile(join(session, "accepted-results.json"), "[]");
    await writeFile(join(session, "turn-ms.json"), "120");
    const reporter = checkpointReporter(params, sessions, store.directory, keys);
    const result = { id: "legal-agent/0000", verdict: "passed", startedAt: new Date().toISOString(),
      result: { sessionId: "completed", derived: { toolCalls: [] } } } as unknown as EveEvalResult;
    await reporter.onEvalComplete(result);
    await reporter.onEvalComplete({ ...result, id: "legal-agent/0001", verdict: "failed", error: "Provider failed" });
    // A new process only needs the persisted case record to preserve the completed question.
    const resumed = new CaseCheckpoints("test-batch", root);
    expect(await resumed.read(keys[1])).toBeNull();
    const restored = await runNeedleEveSuite({ ...params, cases: [params.cases[0]] }, resumed);
    const discovery = restored.get(0)?.discovery;
    expect(discovery?.status).toBe("not_found");
    expect(discovery).not.toHaveProperty("projectScope");
    expect(discovery).not.toHaveProperty("recovery");
    expect(discovery).not.toHaveProperty("firstRanking");
    expect(restored.get(0)?.timing?.agentMs).toBe(120);
    expect(restored.get(0)?.hits).toEqual([]);
    expect(caseCheckpointKey(params, { ...params.cases[0], queryText: "Changed question" })).not.toBe(keys[0]);
    expect(caseCheckpointKey({ ...params, indexSnapshot: { ...params.indexSnapshot, id: "other-index" } }, params.cases[0])).not.toBe(keys[0]);
    expect(caseCheckpointKey({ ...params, agentModel: "other/model" }, params.cases[0])).not.toBe(keys[0]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("question checkpoints skip data that requires URL redaction", async () => {
  const root = await mkdtemp(join(tmpdir(), "needle-checkpoints-"));
  try {
    const checkpoints = new CaseCheckpoints("test-redaction", root);
    await checkpoints.save("case", { url: "https://example.com/paper?access_token=placeholder" });
    expect(await checkpoints.read("case")).toBeNull();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const snapshot = { ref: "org/source:latest", id: "snapshot", tag: null, uri: null, documents: 1, labels: {} };
const batch: NeedleEveRunParams = {
  suite: "scholar-agent", cases: Array.from({ length: 20 }, (_, index) => ({ index, queryText: String(index) })),
  indexSnapshot: { ...snapshot, ref: "_/index:latest", id: "index" }, registry: "https://example.com",
  agentModel: "test/model", zeroDataRetention: true, k: 10, snippetChars: 2000,
};

function result(error?: string): NeedleEveResult {
  return {
    discovery: {
      status: error ? "error" : "not_found", reasoning: error ?? "Intentional empty ranking",
      mode: "eve", model: batch.agentModel, indexQueries: [], indexHits: [], selectedCorpus: null,
      resolvedTag: null, resolvedSnapshotId: null, usage: null,
    },
    hits: [], snapshots: error ? [snapshot] : [], queriedAt: new Date().toISOString(),
  };
}

test("only incomplete questions rerun after cooldown, preserving snapshots, checkpoints and order", async () => {
  const root = await mkdtemp(join(tmpdir(), "needle-retry-"));
  try {
    const store = new CaseCheckpoints("retry", root);
    await store.save(caseCheckpointKey(batch, batch.cases[0]), result());
    const errors = new Map([[2, "read ECONNRESET"], [6, "MODEL_CALL_FAILED"], [15, "OUTPUT_SCHEMA_NOT_FULFILLED"]]);
    const calls: number[][] = [];
    let deadline = 0;
    const results = await runNeedleEveSuite(batch, store, async ({ cases, pinnedCorpora }, checkpoint) => {
      calls.push(cases.map(row => row.index));
      if (calls.length === 1) {
        deadline = Date.now() + 25;
        return { retryAt: deadline, results: new Map(cases.map(row => [row.index, result(errors.get(row.index))])) };
      }
      expect(Date.now()).toBeGreaterThanOrEqual(deadline);
      expect(pinnedCorpora).toEqual({ [snapshot.ref]: snapshot });
      expect(checkpoint?.keys[15]).toBe(caseCheckpointKey(batch, batch.cases[15]));
      return { retryAt: 0, results: new Map(cases.map(row => [row.index, result()])) };
    });
    const indexes = batch.cases.map(row => row.index);
    expect(calls).toEqual([indexes.slice(1), [2, 6, 15]]);
    expect([...results.keys()]).toEqual(indexes);
    expect([...results.values()].every(row => row.discovery.status === "not_found")).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("even one persistent invalid answer blocks scoring after one retry", async () => {
  const calls: number[] = [];
  const run = runNeedleEveSuite(batch, undefined, async ({ cases }) => {
    calls.push(cases.length);
    return { retryAt: 0, results: new Map(cases.map(({ index }) => [
      index, result(index === 11 ? "Result 3 URL must come from the retrieved documents." : undefined),
    ])) };
  });
  await expect(run).rejects.toThrow(/1\/20 questions incomplete.*Question 12.*retrieved documents.*Scoring stopped/);
  expect(calls).toEqual([20, 1]);
});

test("a long registry cooldown stops without retrying early", async () => {
  let attempts = 0;
  const run = runNeedleEveSuite({ ...batch, cases: batch.cases.slice(0, 1) }, undefined, async () => {
    attempts++;
    return { retryAt: Date.now() + 900_000, results: new Map([[0, result("registry cooldown")]]) };
  });
  await expect(run).rejects.toThrow("Resume from checkpoints after the registry cooldown");
  expect(attempts).toBe(1);
});
