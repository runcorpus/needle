import type { CaseCheckpoints } from "../eve/checkpoints";
import type { BenchConfig, CorpusSnapshotRef, HarnessId } from "../lib/types";
import type { ParsedBatch } from "../lib/upstream";

export interface HarnessContext {
  config: BenchConfig;
  upstream: ParsedBatch;
  outputDir: string;
  cliVersion: string;
  indexSnapshot: CorpusSnapshotRef;
  caseCheckpoints?: CaseCheckpoints;
}

export interface BenchmarkHarness<TOutput> {
  readonly id: HarnessId;
  readonly label: string;
  readonly description: string;
  readonly artifactFilename: string;
  run(ctx: HarnessContext): Promise<TOutput>;
}
