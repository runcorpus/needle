import { expect, test } from "bun:test";
import { COMPARISON_VERSION, dueSuiteRuns } from "./refresh-plan";
import type { HarnessLedgerRecord, Ledger, VerticalConfig } from "./types";
import type { UpstreamRunDescriptor } from "./upstream";

test("refresh schedules only outstanding Agent work on the latest published batch", () => {
  const suite: VerticalConfig = { id: "scholar", enabled: true, minQueries: 1, description: "" };
  function published(runId: string): UpstreamRunDescriptor {
    return { runId, vertical: "scholar", files: [], runDateIso: "", upstreamUrl: "" };
  }
  const oldest = published("2026-11-23T1014Z");
  const latest = published("2026-11-24T1014Z");
  const completed: HarnessLedgerRecord = {
    status: "completed",
    executedAt: "",
    artifactFile: "needle-compatible.json",
    corpusVersion: "corpus 0.5.0",
    corpusIndexSha256: "",
    comparisonVersion: 2,
  };
  const ledger: Ledger = {
    version: 2,
    processed: {
      [`${latest.runId}-scholar`]: {
        runId: latest.runId,
        vertical: latest.vertical,
        slice: null,
        outputDir: "",
        harnesses: { "needle-compatible": completed },
      },
    },
  };

  const pending = (upgrade = true) => dueSuiteRuns([suite], [oldest, latest], ledger, upgrade);
  const expected = [{ suite, run: latest }];
  expect(pending(false)).toEqual(expected);
  const recorded = ledger.processed[`${latest.runId}-scholar`].harnesses;
  recorded.agent = { ...completed, artifactFile: "agent.json", comparisonVersion: 2 };
  expect(pending(false)).toEqual([]);
  expect(pending()).toEqual(expected);
  recorded.agent.comparisonVersion = COMPARISON_VERSION.agent;
  expect(pending()).toEqual([]);
  recorded.agent.status = "pending_gateway_key";
  expect(pending()).toEqual(expected);
});
