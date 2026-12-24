import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { CorpusClient } from "../lib/corpus-cli";
import { AGENT_SEARCH_LIMIT } from "./agent-search";
import { createNeedleRetrievalAgent, defineNeedleRetrievalEvals } from "./needle-retrieval";
import { recordFetchedFile } from "./passages";
import { readAcceptedResults, validateRanking } from "./results";
import { readSessionSearches } from "./search-evidence";
import { writeRecord } from "./session-files";

const indexSnapshot = { ref: "_/index:latest", tag: "latest", id: "index", uri: null, documents: 2, labels: {} };
const snapshot = { ...indexSnapshot, ref: "org/law:latest", id: "pinned" };
const signal = new AbortController().signal;
function context(id: string, rootSessionId?: string) {
  return { session: { id, parent: rootSessionId ? { rootSessionId } : undefined },
    abortSignal: signal, async getSandbox() { return {}; } } as never;
}
const parent = context("question");
const child = context("delegate", "question");
const catalog = { q: "federal regulations" };
const question = "tank tightness site:law.cornell.edu";
const options = {
  indexSnapshot, agentMode: true, registry: "https://example.com", agentModel: "test/model",
  zeroDataRetention: true, pinnedCorpora: { [snapshot.ref]: snapshot }, k: 2, snippetChars: 100,
};
const hit = (name: string, corpus?: string) => ({
  url: "https://example.com/" + name, score: 9,
  meta: { title: name, description: "Evidence.", ...(corpus ? { corpus } : {}) },
});

test("Agent searches discovered collections directly and shares attachments within one question", async () => {
  const sessionDir = await mkdtemp(join(tmpdir(), "needle-agent-"));
  const dir = join(sessionDir, "question");
  const pinned = spyOn(CorpusClient.prototype, "attachPinned").mockResolvedValue(snapshot);
  const attach = spyOn(CorpusClient.prototype, "attachAndInfo").mockResolvedValue({ ...snapshot, ref: "org/other:today", tag: "today", id: "other" });
  const search = spyOn(CorpusClient.prototype, "search").mockImplementation(async (id, q) =>
    id === "index" ? [hit("catalog", "org/law"), hit("catalog2", "org/other")] : q === question ? [] : [hit(id)]);
  try {
    const { tools } = createNeedleRetrievalAgent({ ...options, sessionDir });
    if (!tools.corpusSearch) throw new Error("Expected Agent tools");
    expect(Object.keys(tools).sort()).toEqual(["corpusDiscover", "corpusSearch"]);
    const session = { id: "question", async send(prompt: string, { outputSchema }: { outputSchema: z.ZodType }) {
      expect(prompt).toBe(question);
      const doc = { corpus: "org/law", q: question, k: 10 };
      expect(await tools.corpusSearch.execute(doc, parent)).toHaveProperty("error");
      expect(await tools.corpusDiscover.execute(catalog, child)).toEqual({ collections: [
        { corpus: "org/law", title: "catalog", description: "Evidence." },
        { corpus: "org/other", title: "catalog2", description: "Evidence." },
      ] });
      for (const corpus of ["_/index", "_/index:latest", "org/unknown", "org/law:archive"]) {
        expect(await tools.corpusSearch.execute({ ...doc, corpus }, parent)).toHaveProperty("error");
      }
      expect(pinned).not.toHaveBeenCalled();
      expect(attach).not.toHaveBeenCalled();
      expect(await tools.corpusSearch.execute(doc, child)).toEqual({ hits: [] });
      expect(pinned).toHaveBeenCalledWith(snapshot, expect.objectContaining({ signal }));
      const rewritten = await tools.corpusSearch.execute({ ...doc, corpus: snapshot.ref, q: "tank tightness" }, parent);
      expect(rewritten).toEqual({ hits: [{ url: hit("pinned").url, title: "pinned", description: "Evidence." }] });
      await tools.corpusSearch.execute({ ...doc, corpus: "org/other", q: "testing" }, parent);
      expect(attach).toHaveBeenCalledWith("org/other", expect.objectContaining({ signal }));
      await tools.corpusSearch.execute({ ...doc, corpus: "org/other", q: "second search" }, child);
      await writeRecord(join(sessionDir, "unrelated"), "phase", "research");
      expect(await tools.corpusSearch.execute(doc, context("unrelated"))).toHaveProperty("error");
      const item = (name: string) => ({ url: hit(name).url, snippet: "Evidence." });
      const results = [item("other"), item("pinned")];
      expect(outputSchema.safeParse({ results, recovery: {} }).success).toBe(false);
      expect(outputSchema.safeParse({ results: [...results, item("more")] }).success).toBe(false);
      return { expectOk() {}, data: { results } };
    } };
    const [evaluation] = defineNeedleRetrievalEvals([{ queryText: question, index: 71 }], { ...options, sessionDir });
    await evaluation!.test({ async session() { return session; }, abortSignal: signal } as never);
    expect(await tools.corpusDiscover.execute(catalog, parent)).toHaveProperty("error");
    expect(await tools.corpusSearch.execute({ corpus: snapshot.ref, q: "source", k: 1 }, parent)).toHaveProperty("error");
    expect(pinned).toHaveBeenCalledTimes(1);
    expect(attach).toHaveBeenCalledTimes(1);
    expect(search.mock.calls.map(([id, q, k]) => [id, q, k])).toEqual([
      ["index", catalog.q, 10], ["pinned", question, 2], ["pinned", "tank tightness", 2], ["other", "testing", 2],
      ["other", "second search", 2],
    ]);
    expect((await readAcceptedResults(dir))?.map(r => r.snapshot.id)).toEqual(["other", "pinned"]);
  } finally {
    pinned.mockRestore(); attach.mockRestore(); search.mockRestore();
    await rm(sessionDir, { recursive: true, force: true });
  }
});

test("Agent rejects a catalog URL and accepts a corrected empty ranking", async () => {
  const sessionDir = await mkdtemp(join(tmpdir(), "needle-catalog-"));
  const dir = join(sessionDir, "question");
  const entry = hit("catalog", "org/law");
  const search = spyOn(CorpusClient.prototype, "search").mockResolvedValue([entry, hit("index", "_/index")]);
  const { tools } = createNeedleRetrievalAgent({ ...options, sessionDir });
  let turns = 0;
  const session = { id: "question", async send(prompt: string) {
    turns++;
    if (turns === 1) {
      const discovery = await tools.corpusDiscover.execute(catalog, child);
      expect(discovery).toEqual({ collections: [{ corpus: "org/law", title: "catalog", description: "Evidence." }] });
      return { expectOk() {}, data: { results: [{ url: entry.url, snippet: "" }] } };
    }
    expect(prompt).toContain("retrieved documents");
    expect(await readAcceptedResults(dir)).toBeNull();
    return { expectOk() {}, data: { results: [] } };
  } };
  try {
    const [evaluation] = defineNeedleRetrievalEvals([{ queryText: question, index: 0 }], { ...options, sessionDir });
    await evaluation!.test({ async session() { return session; }, abortSignal: signal } as never);
    expect(turns).toBe(2);
    expect(await readAcceptedResults(dir)).toEqual([]);
    expect(search).toHaveBeenCalledTimes(1);
  } finally {
    search.mockRestore();
    await rm(sessionDir, { recursive: true, force: true });
  }
});

test("parallel searches share a budget and an exhausted budget prevents first attachment", async () => {
  const sessionDir = await mkdtemp(join(tmpdir(), "needle-budget-"));
  const search = spyOn(CorpusClient.prototype, "search").mockResolvedValueOnce([hit("catalog", "org/law")]).mockResolvedValue([]);
  const pinned = spyOn(CorpusClient.prototype, "attachPinned").mockResolvedValue(snapshot);
  try {
    const { tools } = createNeedleRetrievalAgent({ ...options, sessionDir });
    if (!tools.corpusSearch) throw new Error("Expected Agent tools");
    const dir = join(sessionDir, "question");
    await writeRecord(dir, "phase", "research");
    const attempts = await Promise.all(Array.from({ length: AGENT_SEARCH_LIMIT + 2 }, (_, i) =>
      tools.corpusDiscover.execute({ q: String(i) }, i % 2 ? parent : child)));
    expect(attempts.filter(result => "error" in result)).toHaveLength(2);
    const blocked = await tools.corpusSearch.execute({ corpus: "org/law", q: "source", k: 2 }, child);
    expect(blocked).toMatchObject({ error: expect.stringContaining("budget exhausted") });
    expect(pinned).not.toHaveBeenCalled();
    expect(search).toHaveBeenCalledTimes(AGENT_SEARCH_LIMIT);
    expect(await readSessionSearches(dir)).toHaveLength(AGENT_SEARCH_LIMIT);
  } finally {
    search.mockRestore(); pinned.mockRestore();
    await rm(sessionDir, { recursive: true, force: true });
  }
});

test("Agent's submitted snippet stays verbatim even when a longer passage is available", async () => {
  const sessionDir = await mkdtemp(join(tmpdir(), "needle-submit-"));
  const dir = join(sessionDir, "question");
  const snippet = "A new study tracked water quality across eight towns…";
  const page = snippet.slice(0, -1) + " and found concentrations fell by half in six months.";
  const doc = { ...hit("source"), meta: { title: "source", description: snippet } };
  try {
    await recordFetchedFile(dir, "/workspace/article.md", doc.url, page, 1);
    const candidates = [{ hit: doc, snapshot }];
    const result = await validateRanking([{ url: doc.url, snippet }], candidates, dir, signal, options.snippetChars);
    expect(result.ranked?.[0]?.hit).toEqual(doc);
    expect(result.warnings).toEqual([]);
    const item = (name: string) => ({ url: hit(name).url, snippet });
    for (const invalid of [[item("catalog")], [item("invented")], [item("source"), item("source")]]) {
      expect(await validateRanking(invalid, candidates, dir, signal, options.snippetChars)).toHaveProperty("error");
    }
  } finally {
    await rm(sessionDir, { recursive: true, force: true });
  }
});
