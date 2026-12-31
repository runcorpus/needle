import { execFileSync } from "node:child_process";
import { appendFile, cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildCsv } from "../src/lib/runs";
import type { Ledger, LedgerEntry, NeedleCompatibleArtifact, RunIndex, RunIndexEntry, RunManifest } from "../src/lib/types";

const runsPath = "public/runs";
const indexPath = join(runsPath, "index.json");
const ledgerPath = "data/ledger.json";

interface RunUpdate {
  entry: RunIndexEntry;
  ledgerEntry: LedgerEntry;
  previousAgentExecution: string | null;
}

function git(...args: string[]) {
  return execFileSync("git", args, { encoding: "utf8" });
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8"));
}

function writeJson(path: string, data: unknown) {
  return writeFile(path, `${JSON.stringify(data, null, 2)}\n`);
}

function checkRunId(id: string) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{4}Z-[a-z_]+(?:-[a-z0-9_-]+)?$/.test(id)) {
    throw new Error(`Invalid benchmark run ID: ${id}`);
  }
}

// An Agent rerun owns the whole snapshot set. Copy only its outputs, even if
// the source directory contains additional archived files from an older run.
async function copyAgentRun(source: string, target: string, id: string) {
  const manifest = await readJson<RunManifest>(join(source, "manifest.json"));
  const artifact = await readJson<NeedleCompatibleArtifact>(join(source, "agent.json"));
  if (manifest.id !== id || manifest.harnesses.agent?.status !== "completed" ||
      artifact.harness !== "agent" || artifact.status !== "completed" ||
      artifact.questions.length !== manifest.queryCount || artifact.indexSnapshot.id !== manifest.corpus.indexSnapshot.id) {
    throw new Error(`Incomplete or inconsistent Agent run for ${id}.`);
  }
  if (artifact.retrievalFile && artifact.retrievalFile !== "agent.retrieval.jsonl") {
    throw new Error("Unexpected retrieval filename.");
  }
  await mkdir(join(target, "evidence"), { recursive: true });
  for (const question of artifact.questions) {
    if ("providersNeedle" in question || !("ultimateScore" in question)) {
      throw new Error(`Outdated question format for ${id}. Rebuild with the current harness.`);
    }
    if (!question.evidenceFile) continue;
    if (!Number.isSafeInteger(question.index) || question.index < 0) throw new Error("Invalid question index.");
    const file = join("evidence", `${question.index}.json`);
    await cp(join(source, file), join(target, file));
  }
  for (const file of ["inputs.json", "agent.json", "manifest.json", artifact.retrievalFile]) {
    if (file) await cp(join(source, file), join(target, file));
  }
  await writeFile(join(target, "scores.csv"), buildCsv(artifact));
}

async function pack(destination: string) {
  git("add", "-A", "--", runsPath);
  const changedPaths = git("diff", "--cached", "--name-only", "-z", "--", runsPath).split("\0");
  const ids = new Set(changedPaths.flatMap((path) => {
    const [, , id, file] = path.split("/");
    return file ? [id] : [];
  }));

  if (ids.size) {
    const index = await readJson<RunIndex>(indexPath);
    const ledger = await readJson<Ledger>(ledgerPath);
    const baseLedger = JSON.parse(git("show", `HEAD:${ledgerPath}`)) as Ledger;
    const updates: RunUpdate[] = [];
    await mkdir(join(destination, "runs"), { recursive: true });

    for (const id of ids) {
      checkRunId(id);
      const entry = index.runs.find((run) => run.id === id);
      const ledgerEntry = ledger.processed[id];
      if (!entry || !ledgerEntry || entry.sampleSize || entry.simulated) {
        throw new Error(`Missing published benchmark records for ${id}`);
      }
      if (!changedPaths.includes(`${runsPath}/${id}/agent.json`) || !ledgerEntry.harnesses.agent) {
        throw new Error(`No changed Agent artifact for ${id}`);
      }
      const previousAgentExecution = baseLedger.processed[id]?.harnesses.agent?.executedAt ?? null;
      updates.push({ entry, ledgerEntry, previousAgentExecution });
      await copyAgentRun(join(runsPath, id), join(destination, "runs", id), id);
    }

    await writeJson(join(destination, "updates.json"), updates);
  }
  console.log(`Packed ${ids.size} changed benchmark runs.`);
  if (process.env.GITHUB_OUTPUT) {
    await appendFile(process.env.GITHUB_OUTPUT, `has_results=${ids.size > 0}\n`);
  }
}

async function merge(source: string) {
  const updates = await readJson<RunUpdate[]>(join(source, "updates.json"));
  const index = await readJson<RunIndex>(indexPath);
  const ledger = await readJson<Ledger>(ledgerPath);
  const runs = new Map(index.runs.map((run) => [run.id, run]));
  let changed = false;
  for (const { entry, ledgerEntry, previousAgentExecution } of updates) {
    checkRunId(entry.id);
    const next = ledgerEntry.harnesses.agent;
    if (!next || previousAgentExecution === undefined) throw new Error("Expected an Agent update.");
    const current = ledger.processed[entry.id]?.harnesses.agent?.executedAt ?? null;
    if (current === next.executedAt) continue;
    if (current !== previousAgentExecution) {
      throw new Error(`${entry.id}/agent changed on main while this job was running.`);
    }
    const incoming = join(source, "runs", entry.id);
    const target = join(runsPath, entry.id);
    const nextInputs = await readJson(join(incoming, "inputs.json"));
    try {
      const currentInputs = await readJson(join(target, "inputs.json"));
      if (JSON.stringify(currentInputs) !== JSON.stringify(nextInputs)) {
        throw new Error(`Cannot merge different question inputs for ${entry.id}.`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    await copyAgentRun(incoming, target, entry.id);
    runs.set(entry.id, entry);
    ledger.processed[entry.id] = ledgerEntry;
    changed = true;
  }

  if (!changed) return;
  index.updatedAt = new Date().toISOString();
  index.runs = [...runs.values()].sort((a, b) => Date.parse(b.upstreamRunDate) - Date.parse(a.upstreamRunDate));
  ledger.version = 2;
  await writeJson(indexPath, index);
  await writeJson(ledgerPath, ledger);
}

const [mode, path] = process.argv.slice(2);
if (!path || (mode !== "pack" && mode !== "merge")) {
  throw new Error("Usage: refresh-artifact.ts <pack|merge> <artifact-directory>");
}
await (mode === "pack" ? pack(path) : merge(path));
