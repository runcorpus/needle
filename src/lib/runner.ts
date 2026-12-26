import { mkdir, mkdtemp, readFile, rename, rmdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isCheckpointSnapshot, CaseCheckpoints, retrievalFingerprint } from "../eve/checkpoints";
import { agentHarness } from "../harnesses";
import { CorpusClient } from "./corpus-cli";
import { hasAgentProvider, hasGatewayApiKey } from "./gateway";
import { COMPARISON_VERSION, loadConfig, loadLedger, saveLedger } from "./refresh-plan";
import { publicRunJson } from "./public-run-json";
import { assembleRunBundle, buildCsv, LOCAL_RUNS_DIR } from "./runs";
import type {
  BenchConfig,
  NeedleCompatibleArtifact,
  RunBundle,
  RunIndex,
  RunIndexEntry,
  RunInputsArtifact,
  RunManifest,
} from "./types";
import { relevanceSuite, type ParsedBatch } from "./upstream";

const ROOT_DIR = process.cwd();
const PUBLIC_RUNS_DIR = join(ROOT_DIR, "public", "runs");

export async function executeRun(params: {
  upstream: ParsedBatch;
  sampleSize?: number;
  batchQueryCount?: number;
  config?: BenchConfig;
}): Promise<RunBundle> {
  const { upstream } = params;
  const { runId: upstreamRunId, vertical } = upstream;
  const relevance = relevanceSuite(vertical);
  const config = { ...(params.config ?? await loadConfig()), searchK: upstream.k, snippetChars: upstream.snippetChars };
  const { sampleSize } = params;
  if (relevance && (!hasGatewayApiKey() || !upstream.judgeModel)) {
    throw new Error(`${vertical} requires the published judge model and AI_GATEWAY_API_KEY for Corpus relevance scoring.`);
  }
  if (!hasAgentProvider()) {
    throw new Error("Corpus (Agent) requires AI_GATEWAY_API_KEY (or AGENT_PROVIDER=ollama) to run Eve.");
  }
  const runSlug = [upstreamRunId, vertical, sampleSize && `preview-${sampleSize}`].filter(Boolean).join("-");
  const localRun = sampleSize !== undefined;
  const runsDir = localRun ? LOCAL_RUNS_DIR : PUBLIC_RUNS_DIR;
  const runUrlBase = `/${localRun ? "local-runs" : "runs"}/${runSlug}`;
  const outDir = join(runsDir, runSlug);
  await mkdir(outDir, { recursive: true });

  const corpus = new CorpusClient(config.corpusRegistry);
  const cliVersion = await corpus.ensureDaemonStarted();

  const checkpointNamespace = process.env.BENCH_CHECKPOINT_NAMESPACE ?? await retrievalFingerprint();
  const caseCheckpoints = new CaseCheckpoints({
    namespace: checkpointNamespace,
    repo: config.upstreamRepo,
    runSlug,
    cliVersion,
    registry: config.corpusRegistry,
    index: config.corpusIndex,
    models: config.models,
    k: upstream.k,
    snippetChars: upstream.snippetChars,
    queryIds: upstream.queries.map(({ queryId }) => queryId),
  });
  const savedIndex = await caseCheckpoints.read("index");
  const indexPin = isCheckpointSnapshot(savedIndex) ? savedIndex : null;
  const indexSnapshot = indexPin
    ? await corpus.attachPinned(indexPin)
    : await corpus.attachAndInfo(config.corpusIndex);
  if (!indexPin) await caseCheckpoints.save("index", indexSnapshot);
  const runTimestamp = new Date().toISOString();
  const stagingRoot = join(ROOT_DIR, ".evals", "scoring-inputs");
  await mkdir(stagingRoot, { recursive: true });
  const outputDir = await mkdtemp(join(stagingRoot, `${runSlug}-`));

  const harnessCtx = {
    config,
    upstream,
    outputDir,
    cliVersion,
    indexSnapshot,
    caseCheckpoints,
  };

  async function saveRetrieval(artifact: NeedleCompatibleArtifact, filename: string) {
    if (artifact.retrievalFile) {
      await rename(join(outputDir, artifact.retrievalFile), join(outDir, artifact.retrievalFile));
    }
    // Full Scholar batches can exceed GitHub's per-file limit. The viewer needs evidence for one question at a time.
    await mkdir(join(outDir, "evidence"), { recursive: true });
    const questions = [];
    for (const question of artifact.questions) {
      const results = { ...question.providersNeedle, [question.corpusNeedle.engine]: question.corpusNeedle };
      const file = `evidence/${question.index}.json`;
      const path = join(outDir, file);
      const evidence = Object.fromEntries(Object.entries(results).map(([engine, row]) => [engine, row.results]));
      await writeFile(path, publicRunJson(evidence));
      const evidenceFile = `${runUrlBase}/${file}`;
      question.evidenceFile = evidenceFile;
      questions.push({
        ...question,
        evidenceFile,
        corpusNeedle: { ...question.corpusNeedle, results: [] },
        providersNeedle: Object.fromEntries(
          Object.entries(question.providersNeedle).map(([engine, row]) => [engine, { ...row, results: [] }]),
        ),
      });
    }
    await writeFile(join(outDir, filename), `${publicRunJson({ ...artifact, questions }, 2)}\n`, "utf8");
  }

  const agentArtifact = await agentHarness.run(harnessCtx);
  await saveRetrieval(agentArtifact, agentHarness.artifactFilename);
  await rmdir(outputDir);

  const inputsArtifact: RunInputsArtifact = {
    upstreamRunId,
    upstreamUrl: upstream.upstreamUrl,
    upstreamRunDate: upstream.runDateIso,
    vertical,
    slice: null,
    queries: upstream.queries,
  };
  const agentManifest = {
    status: agentArtifact.status,
    executedAt: agentArtifact.executedAt,
    discoveryMode: agentArtifact.discoveryMode,
    discoveryModel: agentArtifact.discoveryModel,
    primaryMetric: relevance ? `nDCG@${upstream.k}` : `Recall@${config.searchK}`,
    secondaryMetric: relevance ? "" : `MRR@${config.searchK}`,
    artifact: `${runUrlBase}/${agentHarness.artifactFilename}`,
    ...(agentArtifact.retrievalFile ? { retrieval: `${runUrlBase}/${agentArtifact.retrievalFile}` } : {}),
  };

  const manifest: RunManifest = {
    id: runSlug,
    upstreamRunId,
    upstreamUrl: upstream.upstreamUrl,
    upstreamCodeUrl: `https://github.com/${config.upstreamCodeRepo}`,
    upstreamRunDate: upstream.runDateIso,
    corpusRunDate: runTimestamp,
    vertical,
    slice: null,
    ...(sampleSize ? { sampleSize } : {}),
    queryCount: upstream.queries.length,
    k: config.searchK,
    snippetChars: config.snippetChars,
    corpus: {
      cliVersion,
      registry: config.corpusRegistry,
      indexRef: config.corpusIndex,
      indexSnapshot,
      resolvedCorpora: agentArtifact.resolvedCorpora,
    },
    harnesses: { agent: agentManifest },
    files: {
      manifest: `${runUrlBase}/manifest.json`,
      inputs: `${runUrlBase}/inputs.json`,
      agent: agentManifest.artifact,
      scoresCsv: `${runUrlBase}/scores.csv`,
    },
  };

  await Promise.all([
    writeFile(join(outDir, "manifest.json"), `${publicRunJson(manifest, 2)}\n`, "utf8"),
    writeFile(join(outDir, "inputs.json"), `${publicRunJson(inputsArtifact, 2)}\n`, "utf8"),
    writeFile(join(outDir, "scores.csv"), buildCsv(agentArtifact), "utf8"),
    // Clean up legacy combined results.json if present
    rm(join(outDir, "results.json"), { force: true }),
  ]);

  // Update the index alongside the artifacts.
  let currentIndex: RunIndex = { updatedAt: runTimestamp, startDate: config.startDate, runs: [] };
  try {
    currentIndex = JSON.parse(await readFile(join(runsDir, "index.json"), "utf8")) as RunIndex;
  } catch {
    // first run
  }

  const corpusAgentRow = agentArtifact.providers.find((p) => p.isCorpus);
  const discoveryRate = agentArtifact.questions.length
    ? agentArtifact.questions.filter((q) => q.discovery.status === "found").length / agentArtifact.questions.length
    : null;

  const entry: RunIndexEntry = {
    id: runSlug,
    upstreamRunId,
    vertical,
    slice: null,
    ...(sampleSize ? { sampleSize, batchQueryCount: params.batchQueryCount } : {}),
    queryCount: upstream.queries.length,
    upstreamRunDate: upstream.runDateIso,
    corpusRunDate: runTimestamp,
    corpusCliVersion: cliVersion,
    ...(relevance
      ? { corpusAgentMeanNdcg: corpusAgentRow?.meanNdcg ?? null }
      : { corpusAgentRecallAtK: corpusAgentRow?.recallAtK ?? null }),
    ultimateRecallAtK: !relevance ? agentArtifact.ultimateRecallAtK : null,
    discoveryRate,
    manifestPath: manifest.files.manifest,
    agentPath: agentManifest.artifact,
  };

  const nextRuns = [entry, ...currentIndex.runs.filter((r) => r.id !== entry.id)].sort(
    (a, b) => Date.parse(b.upstreamRunDate) - Date.parse(a.upstreamRunDate),
  );

  await writeFile(
    join(runsDir, "index.json"),
    `${JSON.stringify({ updatedAt: runTimestamp, startDate: config.startDate, runs: nextRuns }, null, 2)}\n`,
    "utf8",
  );

  console.log(`[needle] Saved Agent artifacts to ${outDir}`);
  const bundle = assembleRunBundle(manifest, inputsArtifact, agentArtifact);
  if (localRun) return bundle;

  const ledger = await loadLedger();
  ledger.version = 2;
  ledger.processed[runSlug] = {
    runId: upstreamRunId,
    vertical,
    slice: null,
    outputDir: `public/runs/${runSlug}`,
    harnesses: {
      agent: {
        status: agentArtifact.status,
        executedAt: agentArtifact.executedAt,
        artifactFile: agentHarness.artifactFilename,
        corpusVersion: agentArtifact.corpusCliVersion,
        corpusIndexSha256: agentArtifact.indexSnapshot.id,
        comparisonVersion: COMPARISON_VERSION.agent,
      },
    },
  };
  await saveLedger(ledger);

  return bundle;
}
