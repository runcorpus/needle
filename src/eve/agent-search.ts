import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { defineTool } from "eve/tools";
import { z } from "zod";
import type { CorpusClient } from "../lib/corpus-cli";
import type { CorpusSnapshotRef } from "../lib/types";
import type { NeedleEveAgentOptions } from "./needle-retrieval";
import { validateRanking } from "./results";
import { phase, resolveCollection } from "./retrieval-flow";
import { readSessionSearches, searchResponse, searchWithEvidence } from "./search-evidence";
import { questionDirectory, readRecords, writeRecord } from "./session-files";
import { activeTraceContext } from "./trace-context";
import { completeLeadingPassage } from "./web-fetch";

export const AGENT_SEARCH_LIMIT = 8;

// Parent and delegated sessions can race across workers. Reserve each search
// before contacting the daemon, including searches that return no hits.
async function reserveSearch(dir: string) {
  for (let slot = 1; slot <= AGENT_SEARCH_LIMIT; slot++) {
    try {
      await mkdir(join(dir, "search-slot-" + slot));
      return slot;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  return null;
}

function sameRef(a: string, b: string) {
  return a === b || (!a.includes(":") && b === a + ":latest") || (!b.includes(":") && a === b + ":latest");
}

export function agentSearchTools(client: CorpusClient, options: NeedleEveAgentOptions) {
  const { sessionDir, indexSnapshot: index, pinnedCorpora = {}, k, snippetChars } = options;
  const ref = z.string().trim().min(1);
  const corpusAdd = defineTool({
    description: "Attach a collection discovered by corpus_search in the Library catalog. Use its meta.corpus reference.",
    inputSchema: z.strictObject({ corpus: ref }),
    async execute({ corpus }, ctx) {
      const dir = questionDirectory(sessionDir, ctx.session);
      if (await phase(dir) !== "research") return { error: "Research has ended." };
      const searches = await readSessionSearches(dir);
      const discovered = searches.some(s => s.snapshot.id === index.id && s.hits.some(h =>
        typeof h.meta.corpus === "string" && sameRef(h.meta.corpus, corpus)));
      if (!discovered || sameRef(corpus, index.ref)) return { error: "Choose a document collection from this question's catalog results." };
      const snapshot = await resolveCollection(client, corpus, pinnedCorpora, {
        signal: ctx.abortSignal, traceContext: activeTraceContext(),
      });
      await writeRecord(join(dir, "attachments"), snapshot.ref, snapshot);
      return { corpus: snapshot.ref };
    },
  });

  const corpusSearch = defineTool({
    description: `Search the Library catalog (${index.ref}, meta:true) or an attached document collection. Each question allows ${AGENT_SEARCH_LIMIT} searches in total. Document searches return at most ${k} hits.`,
    inputSchema: z.strictObject({ corpus: ref, q: z.string().trim().min(1).max(1000), k: z.int().min(1).max(10), meta: z.boolean().optional() }),
    async execute({ corpus, q, k: depth, meta }, ctx) {
      const dir = questionDirectory(sessionDir, ctx.session);
      if (await phase(dir) !== "research") return { error: "Research has ended." };
      const catalog = sameRef(index.ref, corpus);
      const snapshot = catalog ? index : (await readRecords<CorpusSnapshotRef>(join(dir, "attachments")))
        .find(s => sameRef(s.ref, corpus));
      if (!snapshot) return { error: "Call corpus_add first and search the returned collection reference." };
      const slot = await reserveSearch(dir);
      if (!slot) return { error: "Search budget exhausted. Submit record_ranking with existing evidence." };
      const hits = await searchWithEvidence(client, snapshot, q, catalog ? depth : Math.min(k, depth), dir, String(slot), {
        signal: ctx.abortSignal, traceContext: activeTraceContext(),
      });
      return searchResponse(hits, meta);
    },
  });

  const recordRanking = defineTool({
    description: "Submit the final ranking of distinct retrieved document URLs with verbatim snippets. Only the parent can submit.",
    inputSchema: z.strictObject({ results: z.array(z.strictObject({ url: z.string(), snippet: z.string() })).max(k) }),
    async execute({ results }, ctx) {
      const dir = questionDirectory(sessionDir, ctx.session);
      if (ctx.session.parent || await phase(dir) !== "research") return { error: "Only the parent can submit the final ranking during research." };
      const searches = await readSessionSearches(dir);
      if (!searches.some(s => s.snapshot.id === index.id)) return { error: "Search the Library catalog first." };
      const evidence = searches.filter(s => s.snapshot.id !== index.id)
        .flatMap(({ snapshot, hits }) => hits.map(hit => ({ snapshot, hit })));
      const rows = results.map(({ url, snippet }) => ({
        url, snippet, title: evidence.find(({ hit }) => hit.url === url)?.hit.meta.title ?? "",
      }));
      const result = await validateRanking(rows, evidence, dir, await ctx.getSandbox(), ctx.abortSignal, snippetChars);
      if ("error" in result) return { error: result.error };
      const lead = result.ranked[0]?.hit;
      if (lead) {
        try {
          const passage = await completeLeadingPassage(sessionDir, index.id, lead, snippetChars, ctx);
          if (passage) lead.passage = passage;
        } catch {
          ctx.abortSignal.throwIfAborted();
          result.warnings.push("Could not complete the leading snippet from its source.");
        }
      }
      await writeRecord(dir, "research-decision", { ranked: result.ranked });
      await writeRecord(dir, "phase", "finish");
      return { recorded: true, warnings: result.warnings };
    },
  });
  return { corpusAdd, corpusSearch, recordRanking };
}
