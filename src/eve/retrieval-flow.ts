import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CorpusClient } from "../lib/corpus-cli";
import type { CorpusSearchHit, CorpusSnapshotRef } from "../lib/types";
import type { RequestOptions } from "../lib/corpus-socket";
import type { SearchEvidence } from "./search-evidence";

type Phase = "research" | "rank" | "finish";

export async function phase(directory: string): Promise<Phase> {
  return JSON.parse(await readFile(join(directory, "phase.json"), "utf8"));
}

export function collections(hits: CorpusSearchHit[], index: CorpusSnapshotRef) {
  return hits.flatMap(({ meta: { corpus, title, description } }) =>
    typeof corpus === "string" && corpus && corpus.split(":")[0] !== index.ref.split(":")[0]
      ? [{ corpus, title, description }] : []);
}

export function documents(searches: SearchEvidence[], indexId: string) {
  return searches.filter(s => s.snapshot.id !== indexId)
    .flatMap(({ snapshot, hits }) => hits.map(hit => ({ snapshot, hit })));
}

export function resolveCollection(
  client: CorpusClient, ref: string, pins: Record<string, CorpusSnapshotRef>, options: RequestOptions,
) {
  const pinned = pins[ref] ?? pins[ref + ":latest"] ?? Object.values(pins).find(s => s.ref.split(":")[0] === ref);
  return pinned ? client.attachPinned(pinned, options) : client.attachAndInfo(ref, options);
}
