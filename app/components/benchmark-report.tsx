import type { RunBundle, RunIndexEntry } from "@/lib/types";
import { BenchmarkView } from "./benchmark-view";
import type { LeaderboardTableProps } from "./leaderboard-table";
import { RetrievalTokenCost } from "./retrieval-token-cost";

// Keep the scores and token totals in the HTML, without serializing every
// question, search trace and provider result into each copy of the page.
export function BenchmarkReport({ bundle, runs, startDate, weeklyLeaderboard }: {
  bundle: RunBundle;
  runs: RunIndexEntry[];
  startDate: string;
  weeklyLeaderboard?: LeaderboardTableProps & { caption: string; latestRunAt?: string | null };
}) {
  const { manifest, agent, questions, localUsage } = bundle;
  return (
    <BenchmarkView
      key={manifest.id}
      manifest={manifest}
      providers={agent.providers}
      grading={agent.grading}
      buckets={[...new Set(questions.map(q => q.bucket))]}
      initialQuestions={process.env.NODE_ENV === "development" ? questions : undefined}
      runs={runs.map(({ id, upstreamRunId, sampleSize, slice, queryCount }) =>
        ({ id, upstreamRunId, sampleSize, slice, queryCount }))}
      startDate={startDate}
      weeklyLeaderboard={weeklyLeaderboard}
    >
      <RetrievalTokenCost questions={questions} localUsage={localUsage} isLocal={Boolean(manifest.sampleSize)} />
    </BenchmarkView>
  );
}
