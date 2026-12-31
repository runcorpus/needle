import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { defineTool } from "eve/tools";
import { z } from "zod";
import type { CorpusClient } from "../lib/corpus-cli";
import type { CorpusSnapshotRef } from "../lib/types";
import type { NeedleEveAgentOptions } from "./needle-retrieval";
import { collections, phase, resolveCollection } from "./retrieval-flow";
import { readSessionSearches, searchResponse, searchWithEvidence } from "./search-evidence";
import { questionDirectory, readRecords, writeRecord } from "./session-files";
import { guardSearch, slotPrefix } from "./search-state";
import { activeTraceContext } from "./trace-context";

export const AGENT_SEARCH_LIMIT = 10;

// Parent and delegated sessions can race across workers. Reserve each search
// before contacting the daemon, including searches that return no hits.
async function reserveSearch(dir: string) {
  for (let slot = 1; slot <= AGENT_SEARCH_LIMIT; slot++) {
    try {
      await mkdir(join(dir, slotPrefix + slot));
      return slot;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  return null;
}

// Count reservations at response time so slower calls include parallel searches.
async function searchesRemaining(dir: string) {
  const reserved = (await readdir(dir)).filter(name => name.startsWith(slotPrefix));
  return AGENT_SEARCH_LIMIT - reserved.length;
}

function sameRef(a: string, b: string) {
  return a === b || (!a.includes(":") && b === a + ":latest") || (!b.includes(":") && a === b + ":latest");
}

function matchesCollection(ref: string, corpus: string) {
  return sameRef(ref, corpus) || ref.split(":")[0] === corpus;
}

// Reuse the question's discovery results, including those from delegates.
// The Agent decides whether any of these sources could fill an evidence gap.
async function unsearchedCollections(dir: string, index: CorpusSnapshotRef) {
  const [searches, searched] = await Promise.all([
    readSessionSearches(dir),
    readRecords<string>(join(dir, "search-targets")),
  ]);
  const candidates = new Map<string, { corpus: string; queries: Set<string>; first: boolean }>();
  for (const { snapshot, hits, query } of searches) {
    if (snapshot.id !== index.id) continue;
    for (const [rank, { corpus }] of collections(hits, index).slice(0, 3).entries()) {
      if (searched.some(ref => matchesCollection(ref, corpus))) continue;
      const key = corpus.replace(/:latest$/, "");
      const candidate = candidates.get(key) ?? { corpus, queries: new Set<string>(), first: false };
      candidate.queries.add(query.trim().toLowerCase());
      candidate.first ||= rank === 0;
      candidates.set(key, candidate);
    }
  }
  return [...candidates.values()]
    .filter(c => c.first || c.queries.size > 1)
    .sort((a, b) => b.queries.size - a.queries.size || Number(b.first) - Number(a.first))
    .slice(0, 2)
    .map(c => c.corpus);
}

const query = z.string().trim().min(1).max(1000);
const depth = z.int().min(1).max(10);
const exhausted = { searchesRemaining: 0, error: "Search budget exhausted. Return results using existing evidence." };

export function retrievalTools(client: CorpusClient, options: NeedleEveAgentOptions) {
  const { sessionDir, indexSnapshot: index, pinnedCorpora = {}, k } = options;
  const corpusDiscover = defineTool({
    description: "Find a corpus (a collection of documents) by topic, publisher or source type. Each entry in collections includes a corpus ID, title and description. Pass the corpus ID to corpus_search.",
    inputSchema: z.strictObject({ q: query, k: depth.optional() }),
    async execute({ q, k = 10 }, ctx) {
      const dir = questionDirectory(sessionDir, ctx.session);
      if (await phase(dir) !== "research") return { error: "Discovery has ended." };
      const call = await reserveSearch(dir);
      if (!call) return exhausted;
      const { hits } = await guardSearch(sessionDir, () => searchWithEvidence(client, index, q, k, dir, String(call), {
        signal: ctx.abortSignal, traceContext: activeTraceContext(),
      }));
      return {
        searchesRemaining: await searchesRemaining(dir),
        collections: collections(hits, index),
      };
    },
  });

  const corpusSearch = defineTool({
    description: `Search within one corpus. Copy the corpus field from a corpus_discover result and use q for the document query. The first search attaches the corpus automatically. Returns up to ${k} hits with a body snippet of up to 480 characters per hit when available. A spaced ellipsis ( … ) separates excerpts. snippetsUnavailable means the corpus has no stored bodies. An empty snippets list means no passage for that hit. Use other document evidence in either case.`,
    inputSchema: z.strictObject({ corpus: z.string().trim().min(1), q: query, k: depth, meta: z.boolean().optional().describe("Include document metadata for ranking and snippet writing.") }),
    async execute({ corpus, q, k: searchK, meta }, ctx) {
      const dir = questionDirectory(sessionDir, ctx.session);
      if (await phase(dir) !== "research") return { error: "Research has ended." };
      const attachments = join(dir, "attachments");
      let snapshot = (await readRecords<CorpusSnapshotRef>(attachments))
        .find(s => matchesCollection(s.ref, corpus));
      if (!snapshot) {
        const searches = await readSessionSearches(dir);
        const discovered = searches.some(s => s.snapshot.id === index.id &&
          collections(s.hits, index).some(entry => sameRef(entry.corpus, corpus)));
        if (!discovered) return {
          searchesRemaining: await searchesRemaining(dir),
          error: "Choose a document collection returned by corpus_discover.",
        };
      }
      const slot = await reserveSearch(dir);
      if (!slot) return exhausted;
      // A parallel search may finish while this collection is still attaching.
      await writeRecord(join(dir, "search-targets"), String(slot), snapshot?.ref ?? corpus);
      const request = { signal: ctx.abortSignal, traceContext: activeTraceContext() };
      const result = await guardSearch(sessionDir, async () => {
        if (!snapshot) {
          snapshot = await resolveCollection(client, corpus, pinnedCorpora, request);
          await writeRecord(attachments, snapshot.ref, snapshot);
        }
        return searchWithEvidence(client, snapshot, q, Math.min(k, searchK), dir, String(slot), {
          ...request, snippets: true,
        });
      });
      const remaining = await searchesRemaining(dir);
      const unsearched = remaining > 0 ? await unsearchedCollections(dir, index) : [];
      return {
        searchesRemaining: remaining,
        ...(unsearched.length ? { unsearchedCollections: unsearched } : {}),
        ...searchResponse(result, meta),
      };
    },
  });
  return { corpusDiscover, corpusSearch };
}
