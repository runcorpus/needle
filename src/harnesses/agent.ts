import { join } from "node:path";
import { EVE_SANDBOX, runNeedleEveSuite } from "../eve/runner";
import { hasGatewayApiKey } from "../lib/gateway";
import {
  capSnippet,
  computeRecallAndMrr,
  firstHitRank,
  matchGoldEvidence,
} from "../lib/needle-scorer";
import type {
  BucketMetrics,
  CorpusSnapshotRef,
  NeedleCompatibleArtifact,
  NeedleCompatibleProviderSummary,
  NeedleCompatibleQuestionResult,
  ProviderQueryResult,
  RankedEvidence,
} from "../lib/types";
import { isAccountError, rankedCorpusEvidence, scoreCorpusResults } from "./native-scoring";
import { applyPublishedProviderMetrics, providerDisplayName, relevanceSuite } from "../lib/upstream";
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
    maxConcurrency: upstream.vertical === "scholar" && process.env.GITHUB_ACTIONS === "true"
      && !process.env.EVE_MAX_CONCURRENCY?.trim() ? 16 : undefined,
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

    // Keep archived match flags, with a local fallback when Finance match flags are missing.
    const providersNeedle: Record<string, ProviderQueryResult> = {};
    for (const engine of upstream.engines) {
      const row = upstream.perEngine[engine]?.[q.index];
      if (!row) continue;
      const results: RankedEvidence[] = (row.results ?? [])
        .slice(0, config.searchK)
        .map((r, idx) => {
          const snippet = capSnippet(r.snippet ?? "", config.snippetChars);
          const archivedMatch = r.det_match ?? r.matched;
          const match = upstream.vertical === "finance" && archivedMatch === undefined ? matchGoldEvidence({
            field: q.field,
            fieldType: q.fieldType,
            value: q.goldValue,
            aliases: q.goldAliases,
            title: r.title ?? "",
            snippet,
            url: r.url ?? "",
            snippetChars: config.snippetChars,
          }) : null;
          const detMatch = archivedMatch ?? match?.matched ?? false;
          const matchReason =
            detMatch && !match?.matched && upstream.vertical === "finance"
              ? `Upstream deterministic match recorded for ${q.field.toUpperCase()} ${q.goldValue}.`
              : !detMatch && r.judge_match === true
                ? `Missed deterministic check; upgraded by upstream LLM judge.`
                : match?.reason ?? r.reasoning ??
                  (detMatch ? "Published item identity match." : "No published match.");
          return {
            rank: idx + 1,
            url: r.url ?? "",
            title: r.title ?? "",
            snippet,
            detMatch,
            judgeMatch: r.judge_match ?? null,
            ...(relevance ? { rating: r.rating ?? null } : {}),
            matchedIn: detMatch ? (match?.matchedIn ?? "none") : "none",
            matchReason,
          };
        });

      const detRank = firstHitRank(results.map((r) => r.detMatch));
      providersNeedle[engine] = {
        engine,
        hitRank: row.hit_rank === undefined ? detRank : row.hit_rank,
        detRank: row.det_rank === undefined ? detRank : row.det_rank,
        ...(row.score === null ? { unscoredReason: "No published score for this query." } : {}),
        searchError: typeof row.search_error === "object" && row.search_error ? JSON.stringify(row.search_error) : row.search_error,
        ...(relevance ? { ndcg: row.ndcg ?? null } : {}),
        queriedAt: row.queried_at ?? upstream.runDateIso,
        results,
      };
    }

    questions.push({
      queryId: q.queryId,
      index: q.index,
      discovery,
      corpusNeedle,
      providersNeedle,
    });
  }

  const retrievalFile = questions.length ? `${id}.retrieval.jsonl` : undefined;
  if (retrievalFile) {
    await scoreCorpusResults(upstream, questions, join(ctx.outputDir, retrievalFile), useJudge ? upstream.judgeModel : "");
  }

  // Aggregate provider summaries
  const allEngines = [corpusEngine, ...upstream.engines];
  const providers: NeedleCompatibleProviderSummary[] = allEngines.map((engine) => {
    const isCorpus = engine === corpusEngine;
    const isUltimate = engine === "ultimate";
    let serviceErrors = 0;
    let accountErrors = 0;
    let judgeUpgrades = 0;
    let earliestTs: string | null = null;
    const scoredRanks: (number | null)[] = [];
    const byBucketRanks: Record<string, (number | null)[]> = {};
    const byBucketTotals: Record<string, number> = {};

    for (let i = 0; i < upstream.queries.length; i++) {
      const q = upstream.queries[i];
      const qRes = questions[i];
      const res = isCorpus ? qRes.corpusNeedle : qRes.providersNeedle[engine];
      byBucketTotals[q.bucket] = (byBucketTotals[q.bucket] ?? 0) + 1;

      if (!res) {
        scoredRanks.push(null);
        (byBucketRanks[q.bucket] ??= []).push(null);
        continue;
      }
      if (res.queriedAt && (!earliestTs || res.queriedAt < earliestTs)) {
        earliestTs = res.queriedAt;
      }
      const publishedScore = !isCorpus && !relevance ? upstream.perEngine[engine]?.[i]?.score : undefined;
      if (isCorpus && res.searchError) {
        if (isAccountError(res.searchError)) {
          accountErrors += 1;
          continue;
        }
        serviceErrors += 1;
      }
      if (publishedScore === null || (isCorpus && res.unscoredReason)) continue;
      if (publishedScore === undefined && !isCorpus && res.searchError) {
        if (isAccountError(res.searchError)) {
          accountErrors += 1;
          continue;
        }
        serviceErrors += 1;
        scoredRanks.push(null);
        (byBucketRanks[q.bucket] ??= []).push(null);
        continue;
      }
      if (res.hitRank !== null && res.detRank !== res.hitRank) {
        judgeUpgrades += 1;
      }
      const rank = res.hitRank;
      scoredRanks.push(rank);
      (byBucketRanks[q.bucket] ??= []).push(rank);
    }

    const overall = computeRecallAndMrr(scoredRanks);
    const byBucket: Record<string, BucketMetrics> = {};
    for (const [bucket, total] of Object.entries(byBucketTotals)) {
      byBucket[bucket] = { ...computeRecallAndMrr(byBucketRanks[bucket] ?? []), total };
    }

    const summary: NeedleCompatibleProviderSummary = {
      engine,
      displayName: isCorpus ? label : providerDisplayName(engine),
      isCorpus,
      isUltimate,
      recallAtK: relevance ? null : overall.recall,
      mrrAtK: relevance ? null : overall.mrr,
      pctOfUltimate: null,
      hits: relevance ? null : overall.hits,
      scored: overall.scored,
      total: upstream.queries.length,
      serviceErrors,
      accountErrors,
      judgeUpgrades,
      testedAt: earliestTs ?? (isCorpus ? executedAt : upstream.runDateIso),
      byBucket: relevance ? {} : byBucket,
    };

    if (relevance) {
      const scores = questions.flatMap((q) => {
        const result = isCorpus ? q.corpusNeedle : q.providersNeedle[engine];
        return typeof result?.ndcg === "number" ? [result.ndcg] : [];
      });
      summary.meanNdcg = scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : null;
      summary.scored = scores.length;
    }
    const published = !isCorpus ? upstream.publishedMetrics[engine] : undefined;
    if (published) applyPublishedProviderMetrics(summary, published);
    if (isCorpus) {
      const discovered = questions.filter((r) => r.discovery.status === "found");
      const inCorpus = computeRecallAndMrr(discovered.filter((r) => !r.corpusNeedle.unscoredReason).map((r) => r.corpusNeedle.hitRank));
      summary.discoveryHits = discovered.length;
      summary.discoveryTotal = questions.length;
      summary.inCorpusRecallAtK = !relevance && discovered.length > 0 ? inCorpus.recall : null;
    }

    return summary;
  });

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

  const corpusRow = providers.find((p) => p.isCorpus)!;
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
