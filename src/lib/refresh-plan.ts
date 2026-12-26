import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BenchConfig, Ledger, VerticalConfig } from "./types";
import type { UpstreamRunDescriptor } from "./upstream";

const configPath = join(process.cwd(), "data", "config.json");
const ledgerPath = join(process.cwd(), "data", "ledger.json");
export const COMPARISON_VERSION = { agent: 4 } as const;

export async function loadConfig(): Promise<BenchConfig> {
  return JSON.parse(await readFile(configPath, "utf8"));
}

export async function loadLedger(): Promise<Ledger> {
  try {
    return JSON.parse(await readFile(ledgerPath, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { version: 2, processed: {} };
  }
}

export async function saveLedger(ledger: Ledger) {
  await writeFile(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`, "utf8");
}

// Accept existing Agent scripts, but never silently reroute a retired mode.
export function requireAgent(harness: string | boolean | undefined) {
  if (harness !== undefined && harness !== "agent") {
    throw new Error("Only Corpus (Agent) is supported. Omit --harness or use --harness agent.");
  }
}

export function dueSuiteRuns(
  suites: VerticalConfig[],
  runs: UpstreamRunDescriptor[],
  ledger: Ledger,
  upgradePending: boolean,
) {
  return suites.flatMap((suite) => {
    const run = runs.findLast((batch) => batch.vertical === suite.id);
    if (!run) return [];
    const id = `${run.runId}-${run.vertical}`;
    const agent = ledger.processed[id]?.harnesses.agent;
    const outdated = agent?.status === "pending_gateway_key" || agent?.comparisonVersion !== COMPARISON_VERSION.agent;
    return !agent || (upgradePending && outdated) ? [{ suite, run }] : [];
  });
}
