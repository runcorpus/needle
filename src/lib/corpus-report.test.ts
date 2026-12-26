import { expect, test } from "bun:test";
import { aggregateCorpusWeek, benchmarkSuites, type MeasuredBatch } from "./corpus-report";
import { reportCorpusRows } from "./report-results";
import { latestFullRunsBySuite } from "./runs";
import type { RunIndexEntry } from "./types";

test("Latest batch includes a local run only when it covers the full suite batch", () => {
  const published: RunIndexEntry = {
    id: "published", upstreamRunId: "older", vertical: "legal", slice: null, queryCount: 95,
    upstreamRunDate: "", corpusRunDate: "", corpusCliVersion: "",
    ultimateRecallAtK: null, discoveryRate: null, manifestPath: "", agentPath: "agent.json",
  };
  const local = { ...published, id: "local", upstreamRunId: "newer", queryCount: 96, sampleSize: 96, batchQueryCount: 96 };
  const incomplete = [
    { ...local, sampleSize: 1, queryCount: 1 },
    { ...local, batchQueryCount: undefined },
    { ...local, slice: "subset" },
    { ...local, simulated: true as const },
  ];
  expect(latestFullRunsBySuite([...incomplete, published])).toEqual([published]);
  expect(latestFullRunsBySuite([...incomplete, local, published])).toEqual([local]);
});

test("suite averages weight by scored questions and intervals require multiple measured runs", () => {
  const first: MeasuredBatch = {
    id: "newer",
    suite: "finance",
    questions: [{ queryId: "a", bucket: "filings", score: 1, ultimate: 1 }],
  };
  const second: MeasuredBatch = {
    id: "older",
    suite: "finance",
    questions: ["b", "c", "d"].map((queryId) => ({
      queryId,
      bucket: queryId === "d" ? "filingdoc" : "filings",
      score: 0,
      ultimate: 1,
    })),
  };
  const single = aggregateCorpusWeek([first]);
  expect(single.suites.finance?.score).toEqual({ mean: 1, interval: null });
  const paired = aggregateCorpusWeek([first, second]);
  expect(paired.suites.finance).toMatchObject({ runs: 2, questions: 4, latestRunId: "newer" });
  expect(paired.suites.finance?.score).toEqual({ mean: 0.25, interval: [0, 1] });
  expect(paired.suites.finance?.byBucket).toEqual({ filings: 1 / 3, filingdoc: 0 });
  expect(paired.overall).toEqual({ mean: 0.05, interval: null });
});

test("Overall counts unavailable suite shares as zero", () => {
  const batches: MeasuredBatch[] = benchmarkSuites.map((suite) => ({
    id: suite,
    suite,
    questions: [{ queryId: "a", bucket: "all", score: 0.5, ultimate: 0.5 }],
  }));
  expect(aggregateCorpusWeek(batches).overall).toEqual({ mean: 1, interval: null });
  const partial = aggregateCorpusWeek([
    batches[0],
    { ...batches[1], questions: [{ queryId: "b", bucket: "all", score: 0, ultimate: 1 }] },
    { ...batches[2], questions: [{ queryId: "c", bucket: "all", score: 0, ultimate: 0 }] },
  ]);
  expect(partial.overall).toEqual({ mean: 0.2, interval: null });
  expect(aggregateCorpusWeek([]).overall).toEqual({ mean: 0, interval: null });
  const legacyReport = { ...partial, overall: { mean: 0.5, interval: null }, windowEnd: "2026-11-24T00:00:00Z", latency: { search: null, agent: null } };
  expect(reportCorpusRows("overall", ["engine", "of ultimate", "95% CI"], [], legacyReport)).toEqual([
    ["Corpus (Agent)", "0%", "—"],
  ]);
});

test("leaderboard bucket columns show zero recall and leave unavailable scores blank", () => {
  const columns = ["engine", "recall@5", "95% CI", "CASELAW", "CODE"];
  const runs = [{
    suite: "legal" as const,
    href: "/runs/legal",
    score: { retrieval: 0, share: 0, byBucket: { caselaw: 0 } },
  }];
  expect(reportCorpusRows("legal", columns, runs, null)).toEqual([
    ["Corpus (Agent)", "0.000", "—", "0.000", "—"],
  ]);
});

test("an archived report uses the Agent score even when the older top-level score differs", () => {
  const stats = (score: number) => ({
    ...aggregateCorpusWeek([{
      id: "example", suite: "legal",
      questions: [{ queryId: "a", bucket: "code", score, ultimate: 1 }],
    }]),
    latency: { search: null, agent: null },
  });
  const weekly = { windowEnd: "2026-11-24T00:00:00Z", ...stats(1), agent: stats(0) };
  expect(reportCorpusRows("legal", ["engine", "recall@5", "CODE"], [], weekly)).toEqual([
    ["Corpus (Agent)", "0.000", "0.000"],
  ]);
});

test("Latest Overall counts missing full runs as zero", () => {
  const columns = ["engine", "of ultimate", "95% CI"];
  const runs = benchmarkSuites.map((suite) => ({
    suite,
    href: `/runs/${suite}`,
    score: { retrieval: 0.25, share: 0.5 },
  }));
  expect(reportCorpusRows("overall", columns, runs, null)).toEqual([
    ["Corpus (Agent)", "50%", "—"],
  ]);
  expect(reportCorpusRows("overall", columns, runs.slice(1), null)).toEqual([
    ["Corpus (Agent)", "40%", "—"],
  ]);
});
