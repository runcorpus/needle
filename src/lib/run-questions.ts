import type { DiscoveryOutcome, QuestionComparison, RunManifest } from "./types";

export type ViewerDiscovery = Omit<DiscoveryOutcome, "indexHits" | "firstRanking" | "recovery">;
export type ViewerQuestion = Omit<QuestionComparison, "agentDiscovery" | "ultimateScore"> & { agentDiscovery?: ViewerDiscovery };
type RunIdentity = Pick<RunManifest, "id" | "corpusRunDate" | "queryCount">;

// The viewer shows search queries and outcomes. Full intermediate rankings
// remain available in the original agent.json download.
export function questionPayload({ id, corpusRunDate }: RunIdentity, questions: QuestionComparison[]) {
  return {
    id, corpusRunDate,
    questions: questions.map(({ agentDiscovery, ultimateScore, ...question }): ViewerQuestion => {
      if (!agentDiscovery) return question;
      const { indexHits, firstRanking, recovery, ...trace } = agentDiscovery;
      return { ...question, agentDiscovery: trace };
    }),
  };
}

export async function readQuestions(response: Response, run: RunIdentity): Promise<ViewerQuestion[]> {
  if (!response.ok || !response.body) throw new Error("Missing questions");
  const stream = response.body.pipeThrough(new DecompressionStream("gzip"));
  const data = await new Response(stream).json();
  if (data.id !== run.id || data.corpusRunDate !== run.corpusRunDate ||
      !Array.isArray(data.questions) || data.questions.length !== run.queryCount) {
    throw new Error("Mismatched question data");
  }
  return data.questions;
}
