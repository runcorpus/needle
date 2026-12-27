import { benchmarkSuites } from "@/lib/corpus-report";
import type { PublishedReport } from "@/lib/published-report";
import { reportLabels, reportPercent, reportStandings } from "@/lib/report-results";
import { loadCorpusWeeklyReport } from "@/lib/runs";
import publishedReport from "../data/needle-report.json";

export const previewSize = { width: 1200, height: 630 };

export async function loadBenchmarkPreview() {
  const weekly = await loadCorpusWeeklyReport();
  const { measured, agent } = reportStandings(publishedReport as PublishedReport, [], weekly);
  const providers = publishedReport.standings;
  const date = new Date(weekly?.windowEnd ?? publishedReport.sourceUpdatedAt).toLocaleDateString("en-US", {
    month: "short", day: "numeric", year: "numeric", timeZone: "UTC",
  });
  const overall = reportPercent(measured ? agent.overall : null);
  const scores = benchmarkSuites.map((suite, axis) => ({
    label: reportLabels[suite],
    value: reportPercent(agent.shares[axis]),
  }));
  // Next's default image URL tracks the route source, but both reports change independently.
  const version = [weekly?.windowEnd, publishedReport.sourceUpdatedAt].map(iso => iso ? Date.parse(iso) : 0).join("-");
  const image = {
    url: `/opengraph-image?v=${version}`,
    ...previewSize,
    type: "image/png",
    alt: measured
      ? `${agent.engine} averaged ${overall} of Ultimate over seven days through ${date}. ${scores.map(({ label, value }) => `${label} ${value}`).join(", ")}.`
      : "Corpus NEEDLE benchmark. Seven-day results for Corpus (Agent) are pending.",
  };
  return { agent, providers, date, overall, scores, image };
}
