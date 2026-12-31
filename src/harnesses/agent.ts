import { join } from "node:path";
import { EVE_SANDBOX, runNeedleEveSuite } from "../eve/runner";
import { hasGatewayApiKey } from "../lib/gateway";
import { computeRecallAndMrr } from "../lib/needle-scorer";
import type {
  BucketMetrics,
  CorpusSnapshotRef,
  NeedleCompatibleArtifact,
  NeedleCompatibleProviderSummary,
  NeedleCompatibleQuestionResult,
  ProviderQueryResult,
} from "../lib/types";
import { isAccountError, rankedCorpusEvidence, scoreCorpusResults } from "./native-scoring";
import { relevanceSuite } from "../lib/upstream";
import type { BenchmarkHarness, HarnessContext } from "./types";

const id = "agent";
const corpusEngine = "corpus-agent";
const label = "Corpus (Agent)";

async function run(ctx: HarnessContext): Promise<NeedleCompatibleArtifact> {
  const { config, upstream, cliVersion, indexSnapshot } = ctx;
  const relevance = relevanceSuite(upstream.vertical);
  const useJudge = hasGatewayApiKey();
  const executedAt = new Date().toISOString();
  const resolvedCorpora: Record<string, CorpusSnapshotRef> = {};
  const questions: NeedleCompatibleQuestionResult[] = [];

  console.log(
    `[harness:${id}] Preparing ${upstream.queries.length} queries (retrieval=${config.models.agent})...`,
  );

  const eveResults = await runNeedleEveSuite({
    suite: `needle-${upstream.vertical}-agent`,
    maxConcurrency: process.env.GITHUB_ACTIONS === "true" && !process.env.EVE_MAX_CONCURRENCY?.trim() ? 16 : undefined,
    cases: upstream.queries.map(({ index, queryText }) => ({ index, queryText })),
    indexSnapshot,
    registry: config.corpusRegistry,
    agentModel: config.models.agent,
    zeroDataRetention: config.models.zeroDataRetention,
    k: config.searchK,
    snippetChars: config.snippetChars,
  }, ctx.caseCheckpoints);

  for (const q of upstream.queries) {
    const eveResult = eveResults.get(q.index);
    if (!eveResult) throw new Error(`Eve did not return a result for query ${q.queryId}.`);
    const { discovery, hits, queriedAt: corpusQueriedAt } = eveResult;
    for (const snapshot of eveResult.snapshots) resolvedCorpora[snapshot.ref] = snapshot;
    const corpusError = discovery.status === "error" ? discovery.reasoning : null;
    const corpusRanked = rankedCorpusEvidence(upstream, hits);
    const corpusNeedle: ProviderQueryResult = {
      engine: corpusEngine,
      hitRank: null,
      detRank: null,
      searchError: corpusError,
      queriedAt: corpusQueriedAt,
      ...(eveResult.timing ? { timing: eveResult.timing } : {}),
      ...(corpusError ? { unscoredReason: corpusError } : {}),
      results: corpusRanked,
    };

    questions.push({
      queryId: q.queryId,
      index: q.index,
      discovery,
      corpusNeedle,
      ultimateScore: upstream.ultimate[q.index]?.score ?? null,
    });
  }

  const retrievalFile = questions.length ? `${id}.retrieval.jsonl` : undefined;
  if (retrievalFile) {
    await scoreCorpusResults(upstream, questions, join(ctx.outputDir, retrievalFile), useJudge ? upstream.judgeModel : "");
  }

  const byBucketRanks: Record<string, (number | null)[]> = {};
  const byBucketTotals: Record<string, number> = {};
  const scoredRanks: (number | null)[] = [];
  const scores: number[] = [];
  let serviceErrors = 0;
  let accountErrors = 0;
  let judgeUpgrades = 0;
  for (const { index, corpusNeedle: result } of questions) {
    const { bucket } = upstream.queries[index];
    byBucketTotals[bucket] = (byBucketTotals[bucket] ?? 0) + 1;
    if (typeof result.ndcg === "number") scores.push(result.ndcg);
    if (result.searchError) {
      if (isAccountError(result.searchError)) {
        accountErrors++;
        continue;
      }
      serviceErrors++;
    }
    if (result.unscoredReason) continue;
    if (result.hitRank !== null && result.detRank !== result.hitRank) judgeUpgrades++;
    scoredRanks.push(result.hitRank);
    (byBucketRanks[bucket] ??= []).push(result.hitRank);
  }
  const overall = computeRecallAndMrr(scoredRanks);
  const byBucket: Record<string, BucketMetrics> = {};
  if (!relevance) {
    for (const [bucket, total] of Object.entries(byBucketTotals)) {
      byBucket[bucket] = { ...computeRecallAndMrr(byBucketRanks[bucket] ?? []), total };
    }
  }
  const discovered = questions.filter(q => q.discovery.status === "found");
  const inCorpus = computeRecallAndMrr(discovered.filter(q => !q.corpusNeedle.unscoredReason).map(q => q.corpusNeedle.hitRank));
  const corpusRow: NeedleCompatibleProviderSummary = {
    engine: corpusEngine, displayName: label, isCorpus: true, isUltimate: false,
    recallAtK: relevance ? null : overall.recall,
    mrrAtK: relevance ? null : overall.mrr,
    ...(relevance ? { meanNdcg: scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : null } : {}),
    pctOfUltimate: null,
    hits: relevance ? null : overall.hits,
    scored: relevance ? scores.length : overall.scored,
    total: questions.length,
    serviceErrors, accountErrors, judgeUpgrades, testedAt: executedAt, byBucket,
    discoveryHits: discovered.length, discoveryTotal: questions.length,
    inCorpusRecallAtK: !relevance && discovered.length > 0 ? inCorpus.recall : null,
  };
  const providers = [corpusRow, ...upstream.providers.map(p => ({ ...p }))];
  const ultimateRow = providers.find((p) => p.isUltimate);
  const ultimateRecallAtK = ultimateRow?.recallAtK ?? null;
  const ultimateMrrAtK = ultimateRow?.mrrAtK ?? null;
  for (const p of providers) {
    p.pctOfUltimate = ultimateRecallAtK && p.recallAtK != null ? p.recallAtK / ultimateRecallAtK : null;
  }

  providers.sort((a, b) => {
    if (a.isUltimate !== b.isUltimate) return a.isUltimate ? -1 : 1;
    if (relevance) return (b.meanNdcg ?? -1) - (a.meanNdcg ?? -1);
    if (b.recallAtK !== a.recallAtK) return (b.recallAtK ?? -1) - (a.recallAtK ?? -1);
    if (b.mrrAtK !== a.mrrAtK) return (b.mrrAtK ?? -1) - (a.mrrAtK ?? -1);
    return a.displayName.localeCompare(b.displayName);
  });

  const metric = relevance ? `nDCG@${upstream.k}=${corpusRow.meanNdcg ?? "unscored"}` : `Recall@${upstream.k}=${corpusRow.recallAtK}`;
  console.log(`[harness:${id}] Corpus ${metric} (${corpusRow.scored} scored queries, ${corpusRow.serviceErrors}s/${corpusRow.accountErrors}a errors)`);

  return {
    harness: id,
    retrievalFile,
    status: "completed",
    executedAt,
    method: "Agent snippets may synthesize retrieved evidence. " + (relevance
      ? `Eve-ranked Corpus URLs graded with NEEDLE's ${upstream.judgeModel} rubric against the published pooled ideal.`
      : `Eve ranks URLs retrieved with Agent-selected queries with NEEDLE's top-${upstream.k} ${upstream.vertical} evidence scoring.`),
    k: config.searchK,
    snippetChars: config.snippetChars,
    discoveryMode: "eve",
    discoveryModel: config.models.agent,
    sandbox: EVE_SANDBOX,
    grading: "needle",
    corpusCliVersion: cliVersion,
    indexSnapshot,
    resolvedCorpora,
    ultimateRecallAtK,
    ultimateMrrAtK,
    providers,
    questions,
    diagnostics: [],
  };
}

export const agentHarness: BenchmarkHarness<NeedleCompatibleArtifact> = {
  id,
  label,
  description: "Eve discovers collections, searches documents and ranks retrieved URLs for NEEDLE scoring.",
  artifactFilename: "agent.json",
  run,
};
