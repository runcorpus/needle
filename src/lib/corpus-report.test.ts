import { expect, test } from "bun:test";
import { aggregateCorpusWeek, benchmarkSuites, type MeasuredBatch } from "./corpus-report";
import { reportLatency, reportLeaderboardRows, reportStandings } from "./report-results";
import type { PublishedReport } from "./published-report";
import publishedReport from "../../data/needle-report.json";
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
  expect(reportLeaderboardRows("overall", { columns: ["engine", "of ultimate", "95% CI"], rows: [] }, [], legacyReport)).toEqual([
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
  expect(reportLeaderboardRows("legal", { columns, rows: [] }, runs, null)).toEqual([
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
  expect(reportLeaderboardRows("legal", { columns: ["engine", "recall@5", "CODE"], rows: [] }, [], weekly)).toEqual([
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
  expect(reportLeaderboardRows("overall", { columns, rows: [] }, runs, null)).toEqual([
    ["Corpus (Agent)", "50%", "—"],
  ]);
  expect(reportLeaderboardRows("overall", { columns, rows: [] }, runs.slice(1), null)).toEqual([
    ["Corpus (Agent)", "40%", "—"],
  ]);
});

test("suite leaderboards place Corpus by score and keep Ultimate separate", () => {
  const leaderboard = {
    columns: ["engine", "recall@10"],
    rows: [["ultimate", "0.900"], ["first", "0.905"], ["second", "0.402"], ["third", "0.249"]],
  };
  const runs = [{ suite: "scholar" as const, href: "/runs/scholar", score: { retrieval: 0.3775, share: 0.38 } }];
  const rows = reportLeaderboardRows("scholar", leaderboard, runs, null);
  expect(rows.map(([engine]) => engine)).toEqual(["ultimate", "first", "second", "Corpus (Agent)", "third"]);
  expect(rows[3][1]).toBe("0.378");
  expect(reportLeaderboardRows("scholar", leaderboard, [], null).at(-1)).toEqual(["Corpus (Agent)", "—"]);
  expect(leaderboard.rows).toHaveLength(4);
});

test("weekly standings and overall leaderboard use the unrounded Corpus share", () => {
  const weekly = {
    windowEnd: "2026-12-27T00:00:00Z",
    agent: {
      ...aggregateCorpusWeek(benchmarkSuites.map(suite => ({
        id: suite, suite, questions: [{ queryId: "q", bucket: "all", score: 0.354, ultimate: 1 }],
      }))),
      latency: { search: [200, 800] as [number, number], agent: null },
    },
  };
  const report = {
    ...publishedReport as PublishedReport,
    standings: [
      { engine: "high", overall: 0.4, shares: [] },
      { engine: "low", overall: 0.35, shares: [] },
    ],
    latency: [100, 300].map(p50 => ({ engine: String(p50), p50, p95: 900, p50Label: "", p95Label: "" })),
  };
  const leaderboard = { columns: ["engine", "of ultimate"], rows: [["high", "40%"], ["low", "35%"]] };
  const expected = ["high", "Corpus (Agent)", "low"];
  expect(reportLeaderboardRows("overall", leaderboard, [], weekly).map(([engine]) => engine)).toEqual(expected);
  const { agent, rows } = reportStandings(report, [], weekly);
  expect(rows.map(({ engine }) => engine)).toEqual(expected);
  expect(agent.engine).toBe("Corpus (Agent)");
  expect(reportLatency(report, weekly).map(({ engine }) => engine)).toEqual(["100", "Corpus (Agent)", "300"]);
  expect(reportLatency(report, null).at(-1)?.engine).toBe("Corpus (Agent)");
});
