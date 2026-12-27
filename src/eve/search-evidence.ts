import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CorpusClient, CorpusSearchResult, SearchOptions } from "../lib/corpus-cli";
import type { CorpusSnapshotRef } from "../lib/types";
import type { RequestOptions } from "../lib/corpus-socket";

export interface SearchEvidence extends CorpusSearchResult {
  snapshot: CorpusSnapshotRef;
  query: string;
  searchMs: number;
  traceContext?: RequestOptions["traceContext"];
}

export function sessionPath(root: string, sessionId: string) {
  return join(root, encodeURIComponent(sessionId));
}

function searchDirectory(directory: string) {
  return join(directory, "searches");
}

export async function readSessionSearches(directory: string): Promise<SearchEvidence[]> {
  const filenames = await readdir(searchDirectory(directory)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return Promise.all(filenames.filter((name) => name.endsWith(".json")).sort().map(async (name) => (
    JSON.parse(await readFile(join(searchDirectory(directory), name), "utf8")) as SearchEvidence
  )));
}

export function searchResponse({ hits, snippetsUnavailable }: CorpusSearchResult, meta?: boolean) {
  return {
    ...(snippetsUnavailable && { snippetsUnavailable }),
    hits: hits.map(({ url, meta: fields, snippets }) => {
      const { title, description, ...metadata } = fields;
      return { url, title, description, ...(snippets && { snippets }), ...(meta ? { meta: metadata } : {}) };
    }),
  };
}

export async function searchWithEvidence(
  client: CorpusClient,
  snapshot: CorpusSnapshotRef,
  query: string,
  k: number,
  directory: string,
  callId: string,
  options?: SearchOptions,
): Promise<CorpusSearchResult> {
  const start = performance.now();
  const result = await client.search(snapshot.id, query, k, options);
  const evidence = { ...result, hits: result.hits.slice(0, k) };
  const searchMs = performance.now() - start;
  const path = searchDirectory(directory);
  await mkdir(path, { recursive: true });
  const pending = join(path, `${randomUUID()}.tmp`);
  await writeFile(pending, JSON.stringify({ snapshot, query, ...evidence, searchMs, traceContext: options?.traceContext }));
  await rename(pending, join(path, `${encodeURIComponent(callId)}.json`));
  return evidence;
}
