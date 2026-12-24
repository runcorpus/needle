import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { CorpusClient } from "../lib/corpus-cli";
import { AGENT_SEARCH_LIMIT } from "./agent-search";
import { createNeedleRetrievalAgent, defineNeedleRetrievalEvals } from "./needle-retrieval";
import { recordFetchedFile } from "./passages";
import { readAcceptedResults } from "./results";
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
const catalog = { corpus: "_/index", q: "federal regulations", k: 10, meta: true };
const question = "tank tightness site:law.cornell.edu";
const options = {
  indexSnapshot, agentMode: true, registry: "https://example.com", agentModel: "test/model",
  zeroDataRetention: true, pinnedCorpora: { [snapshot.ref]: snapshot }, k: 2, snippetChars: 100,
};
const hit = (name: string, corpus?: string) => ({
  url: "https://example.com/" + name, score: 9,
  meta: { title: name, description: "Evidence.", ...(corpus ? { corpus } : {}) },
});

test("Agent controls attachment, rewrites and ranking within one question", async () => {
  const sessionDir = await mkdtemp(join(tmpdir(), "needle-agent-"));
  const dir = join(sessionDir, "question");
  const pinned = spyOn(CorpusClient.prototype, "attachPinned").mockResolvedValue(snapshot);
  const attach = spyOn(CorpusClient.prototype, "attachAndInfo").mockResolvedValue({ ...snapshot, ref: "org/other:latest", id: "other" });
  const search = spyOn(CorpusClient.prototype, "search").mockImplementation(async (id, q) =>
    id === "index" ? [hit("catalog", "org/law"), hit("catalog2", "org/other")] : q === question ? [] : [hit(id)]);
  try {
    const { tools } = createNeedleRetrievalAgent({ ...options, sessionDir });
    if (!("corpusAdd" in tools)) throw new Error("Expected Agent tools");
    expect(tools).not.toHaveProperty("selectCollections");
    const session = { id: "question", async send(prompt: string) {
      expect(prompt).toBe(question);
      const doc = { corpus: "org/law", q: question, k: 10 };
      expect(await tools.corpusSearch.execute(doc, parent)).toHaveProperty("error");
      await tools.corpusSearch.execute(catalog, child);
      for (const corpus of ["org/unknown", "org/law:archive"]) {
        expect(await tools.corpusAdd.execute({ corpus }, parent)).toHaveProperty("error");
      }
      expect(await tools.corpusAdd.execute({ corpus: snapshot.ref }, parent)).toEqual({ corpus: snapshot.ref });
      expect(pinned).toHaveBeenCalledWith(snapshot, expect.objectContaining({ signal }));
      expect(await tools.corpusSearch.execute(doc, child)).toEqual({ hits: [] });
      const rewritten = await tools.corpusSearch.execute({ ...doc, corpus: snapshot.ref, q: "tank tightness" }, parent);
      expect(rewritten).toEqual({ hits: [{ url: hit("pinned").url, title: "pinned", description: "Evidence." }] });
      await tools.corpusAdd.execute({ corpus: "org/other" }, child);
      await tools.corpusSearch.execute({ ...doc, corpus: "org/other", q: "testing" }, parent);
      await writeRecord(join(sessionDir, "unrelated"), "phase", "research");
      expect(await tools.corpusSearch.execute(doc, context("unrelated"))).toHaveProperty("error");
      const item = (name: string) => ({ url: hit(name).url, snippet: "Evidence." });
      const results = [item("other"), item("pinned")];
      const schema = tools.recordRanking.inputSchema as z.ZodType;
      expect(schema.safeParse({ results, recovery: {} }).success).toBe(false);
      expect(schema.safeParse({ results: [...results, item("more")] }).success).toBe(false);
      expect(await tools.recordRanking.execute({ results }, child)).toHaveProperty("error");
      for (const invalid of [[item("catalog")], [item("invented")], [item("other"), item("other")]]) {
        expect(await tools.recordRanking.execute({ results: invalid }, parent)).toHaveProperty("error");
      }
      expect(await tools.recordRanking.execute({ results }, parent)).toHaveProperty("recorded");
      expect(await tools.corpusSearch.execute(doc, parent)).toHaveProperty("error");
      return { expectOk() {} };
    } };
    const [evaluation] = defineNeedleRetrievalEvals([{ queryText: question, index: 71 }], { ...options, sessionDir });
    await evaluation!.test({ async session() { return session; }, abortSignal: signal } as never);
    expect(search.mock.calls.map(([id, q, k]) => [id, q, k])).toEqual([
      ["index", catalog.q, 10], ["pinned", question, 2], ["pinned", "tank tightness", 2], ["other", "testing", 2],
    ]);
    expect((await readAcceptedResults(dir))?.map(r => r.snapshot.id)).toEqual(["other", "pinned"]);
  } finally {
    pinned.mockRestore(); attach.mockRestore(); search.mockRestore();
    await rm(sessionDir, { recursive: true, force: true });
  }
});

test("parallel parent and child searches share one budget, including zero-hit searches", async () => {
  const sessionDir = await mkdtemp(join(tmpdir(), "needle-budget-"));
  const search = spyOn(CorpusClient.prototype, "search").mockResolvedValue([]);
  try {
    const { tools } = createNeedleRetrievalAgent({ ...options, sessionDir });
    const dir = join(sessionDir, "question");
    await writeRecord(dir, "phase", "research");
    const attempts = await Promise.all(Array.from({ length: AGENT_SEARCH_LIMIT + 2 }, (_, i) =>
      tools.corpusSearch.execute({ ...catalog, q: String(i) }, i % 2 ? parent : child)));
    expect(attempts.filter(result => "error" in result)).toHaveLength(2);
    expect(search).toHaveBeenCalledTimes(AGENT_SEARCH_LIMIT);
    expect(await readSessionSearches(dir)).toHaveLength(AGENT_SEARCH_LIMIT);
  } finally {
    search.mockRestore();
    await rm(sessionDir, { recursive: true, force: true });
  }
});

test("Agent's submitted snippet stays verbatim even when a longer passage is available", async () => {
  const sessionDir = await mkdtemp(join(tmpdir(), "needle-submit-"));
  const dir = join(sessionDir, "question");
  const snippet = "A new study tracked water quality across eight towns…";
  const page = snippet.slice(0, -1) + " and found concentrations fell by half in six months.";
  const doc = { ...hit("source"), meta: { title: "source", description: snippet } };
  const search = spyOn(CorpusClient.prototype, "search").mockImplementation(async id =>
    id === "index" ? [hit("catalog", "org/law")] : [doc]);
  const pinned = spyOn(CorpusClient.prototype, "attachPinned").mockResolvedValue(snapshot);
  try {
    const { tools } = createNeedleRetrievalAgent({ ...options, sessionDir });
    if (!("corpusAdd" in tools)) throw new Error("Expected Agent tools");
    await writeRecord(dir, "phase", "research");
    await tools.corpusSearch.execute(catalog, parent);
    await tools.corpusAdd.execute({ corpus: snapshot.ref }, parent);
    await tools.corpusSearch.execute({ corpus: snapshot.ref, q: "source", k: 2 }, parent);
    await recordFetchedFile(dir, "/workspace/article.md", doc.url, page, 1);
    const ctx = { session: { id: "question" }, abortSignal: signal,
      getSandbox: async () => ({ readBinaryFile: async () => new TextEncoder().encode(page) }) };
    const result = await tools.recordRanking.execute({ results: [{ url: doc.url, snippet }] }, ctx as never);
    expect(result).toEqual({ recorded: true, warnings: [] });
    const { ranked } = await Bun.file(join(dir, "research-decision.json")).json();
    expect(ranked[0].hit).toEqual(doc);
  } finally {
    pinned.mockRestore();
    search.mockRestore();
    await rm(sessionDir, { recursive: true, force: true });
  }
});
