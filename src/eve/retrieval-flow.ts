import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { defineTool } from "eve/tools";
import { z } from "zod";
import { CorpusClient } from "../lib/corpus-cli";
import type { CorpusSnapshotRef } from "../lib/types";
import type { RequestOptions } from "../lib/corpus-socket";
import { isFinalizing } from "./budget";
import { validateRanking, type RankedResult } from "./results";
import { readSessionSearches, searchWithEvidence, type SearchEvidence } from "./search-evidence";
import { questionDirectory, writeRecord } from "./session-files";
import { activeTraceContext } from "./trace-context";

export type Phase = "research" | "discover" | "retrieve" | "rank" | "finish";
export interface Selection {
  refs: string[];
  traceContext?: RequestOptions["traceContext"];
}
export interface Ranking {
  ranked: RankedResult[];
}

export async function phase(directory: string): Promise<Phase> {
  return JSON.parse(await readFile(join(directory, "phase.json"), "utf8"));
}

export function candidatePool(searches: SearchEvidence[], indexId: string) {
  const pool = new Map<string, RankedResult>();
  for (const { snapshot, hits } of searches) {
    if (snapshot.id === indexId) continue;
    for (const hit of hits) {
      const id = createHash("sha256").update(hit.url).digest("hex").slice(0, 16);
      if (!pool.has(id)) pool.set(id, { hit, snapshot });
    }
  }
  return pool;
}

export function decisionTools(root: string, index: CorpusSnapshotRef, k: number, snippetChars: number) {
  const select = defineTool({
    description: "Submit the exact meta.corpus references of relevant collections from this discovery step. Use [] if none fit.",
    inputSchema: z.strictObject({ refs: z.array(z.string()) }),
    async execute({ refs }, ctx) {
      const dir = questionDirectory(root, ctx.session);
      const stage = await phase(dir);
      if (ctx.session.parent || stage !== "discover") {
        return { error: "Only the parent can select collections during discovery." };
      }
      const searches = await readSessionSearches(dir);
      const lookups = searches.filter(s => s.snapshot.id === index.id);
      const allowed = new Set(lookups.flatMap(s => s.hits.map(hit => hit.meta.corpus)));
      if (refs.some(ref => !allowed.has(ref))) return { error: "Select exact meta.corpus references from the current catalog results." };
      await writeRecord(dir, "discover-decision", { refs: isFinalizing() ? [] : [...new Set(refs)], traceContext: activeTraceContext() });
      await writeRecord(dir, "phase", "retrieve");
      return { selected: true };
    },
  });
  const rank = defineTool({
    description: "Record the ordered candidate IDs and verbatim snippets.",
    inputSchema: z.strictObject({
      results: z.array(z.strictObject({ id: z.string(), snippet: z.string() })).max(k),
    }),
    async execute({ results }, ctx) {
      const dir = questionDirectory(root, ctx.session);
      const stage = await phase(dir);
      if (ctx.session.parent || stage !== "rank") {
        return { error: "Only the parent can record the current ranking." };
      }
      const searches = await readSessionSearches(dir);
      const documents = searches.filter(s => s.snapshot.id !== index.id);
      const pool = candidatePool(searches, index.id);
      const rows = [];
      for (const { id, snippet } of results) {
        const candidate = pool.get(id);
        if (!candidate) return { error: "Unknown candidate ID: " + id };
        rows.push({ url: candidate.hit.url, title: candidate.hit.meta.title ?? "", snippet });
      }
      const evidence = documents.flatMap(({ snapshot, hits }) => hits.map(hit => ({ snapshot, hit })));
      const sandbox = await ctx.getSandbox();
      const result = await validateRanking(rows, evidence, dir, sandbox, ctx.abortSignal, snippetChars);
      if ("error" in result) return { error: result.error };
      await writeRecord(dir, "rank-decision", { ranked: result.ranked });
      await writeRecord(dir, "phase", "finish");
      return { recorded: true, warnings: result.warnings };
    },
  });
  return { select, rank };
}

export function resolveCollection(
  client: CorpusClient, ref: string, pins: Record<string, CorpusSnapshotRef>, options: RequestOptions,
) {
  const paired = pins[ref] ?? pins[ref + ":latest"] ?? Object.values(pins).find(s => s.ref.split(":")[0] === ref);
  return paired ? client.attachPinned(paired, options) : client.attachAndInfo(ref, options);
}

export async function retrieve(
  client: CorpusClient, directory: string, refs: string[], query: string, k: number,
  pins: Record<string, CorpusSnapshotRef>, options: RequestOptions,
) {
  const searched = new Set<string>();
  for (const [i, ref] of refs.entries()) {
    const snapshot = await resolveCollection(client, ref, pins, options);
    if (searched.has(snapshot.id)) continue;
    searched.add(snapshot.id);
    await writeRecord(join(directory, "attachments"), snapshot.ref, snapshot);
    await searchWithEvidence(client, snapshot, query, k, directory, "document-" + i, options);
  }
}
