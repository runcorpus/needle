import { benchmarkSuites, measuredOverall, overallSuiteMean, type CorpusWeeklyReport, type CorpusWeeklyStats } from "./corpus-report";
import type { PublishedReport, ReportTab } from "./published-report";
import type { VerticalId } from "./types";

export const corpusAgent = "Corpus (Agent)";
export const reportLabels: Record<ReportTab, string> = {
  overall: "Overall",
  scholar: "Scholar",
  news: "News",
  finance: "Finance",
  agentic_rare: "AgenticRare",
  legal: "Legal",
};

export interface ReportRunScore {
  retrieval: number;
  share: number | null;
  byBucket?: Record<string, number>;
}

export interface ReportRunLink {
  suite: VerticalId;
  href: string;
  localQueryCount?: number;
  score: ReportRunScore | null;
}

export function reportPercent(value: number | null) {
  return value == null ? "—" : `${Math.round(value * 100).toString().replace("-", "−")}%`;
}

function overallScore(runs: ReportRunLink[], stats: CorpusWeeklyStats | null | undefined) {
  if (stats) return { mean: measuredOverall(stats.suites).mean, interval: stats.overall?.interval ?? null };
  const shares = benchmarkSuites.map((suite) => runs.find((run) => run.suite === suite)?.score?.share);
  return { mean: overallSuiteMean(shares), interval: null };
}

export function reportStandings(report: PublishedReport, runs: ReportRunLink[], weekly: CorpusWeeklyReport | null) {
  const stats = weekly?.agent;
  const measured = benchmarkSuites.some((suite) => stats?.suites[suite]);
  const shares = benchmarkSuites.map((suite) => {
    const aggregate = stats?.suites[suite];
    if (aggregate && aggregate.ultimate > 0) return aggregate.score.mean / aggregate.ultimate;
    return runs.find((run) => run.suite === suite)?.score?.share ?? null;
  });
  const overall = overallScore(runs, stats);
  const agent = { engine: corpusAgent, overall: overall.mean, shares };
  return {
    measured,
    agent,
    rows: [...report.standings, agent].sort((a, b) => b.overall - a.overall),
  };
}

export function reportLeaderboardRows(
  tab: ReportTab,
  { columns, rows }: { columns: string[]; rows: string[][] },
  runs: ReportRunLink[],
  weekly: CorpusWeeklyReport | null,
) {
  const run = runs.find(({ suite }) => suite === tab);
  const format = (value: number) => tab === "overall" ? `${(value * 100).toFixed(1)}%` : value.toFixed(3);
  const stats = weekly?.agent;
  const aggregate = tab === "overall" ? undefined : stats?.suites[tab];
  const fallback = run?.score;
  const score = tab === "overall" ? overallScore(runs, stats) : aggregate?.score;
  const metric = score?.mean ?? fallback?.retrieval ?? null;
  const interval = score?.interval ? `[${score.interval.map(format).join(", ")}]` : "—";
  const byBucket = aggregate?.byBucket ?? fallback?.byBucket;
  const values = columns.slice(1).map((heading, index) => {
    if (index === 0) return tab === "overall" ? reportPercent(metric) : metric?.toFixed(3) ?? "—";
    if (heading === "95% CI") return interval;
    const bucket = byBucket?.[heading.toLowerCase()];
    return bucket == null ? "—" : format(bucket);
  });
  // Rank before rounding Corpus for display. Published scores are percentages or decimals.
  const ranked = rows.map(row => {
    if (row[0] === "ultimate") return { row, score: Infinity };
    const value = Number.parseFloat(row[1].replace("−", "-"));
    const score = row[1].endsWith("%") ? value / 100 : value;
    return { row, score: Number.isFinite(score) ? score : -Infinity };
  });
  ranked.push({ row: [corpusAgent, ...values], score: metric ?? -Infinity });
  return ranked.sort((a, b) => b.score - a.score).map(({ row }) => row);
}

export function reportLatency(report: PublishedReport, weekly: CorpusWeeklyReport | null) {
  function label(ms: number) {
    return ms < 1000 ? `${ms.toFixed(ms < 10 ? 1 : 0)} ms` : `${(ms / 1000).toFixed(2)} s`;
  }
  const timing = weekly?.agent?.latency.search;
  const row = timing
    ? { engine: corpusAgent, p50: timing[0], p95: timing[1], p50Label: label(timing[0]), p95Label: label(timing[1]) }
    : { engine: corpusAgent };
  return [...report.latency, row].sort((a, b) => (a.p50 ?? Infinity) - (b.p50 ?? Infinity));
}
