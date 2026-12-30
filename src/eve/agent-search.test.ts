import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { CorpusClient } from "../lib/corpus-cli";
import { SocketClient } from "../lib/corpus-socket";
import { AGENT_SEARCH_LIMIT } from "./agent-search";
import { createNeedleRetrievalAgent, defineNeedleRetrievalEvals } from "./needle-retrieval";
import { recordFetchedFile } from "./passages";
import { readAcceptedResults, validateRanking } from "./results";
import { readSessionSearches } from "./search-evidence";
import { checkpointReporter } from "./runner";
import { retryAfter } from "./search-state";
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
  indexSnapshot, registry: "https://example.com", agentModel: "test/model",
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
  const search = spyOn(CorpusClient.prototype, "search").mockImplementation(async (id, q) => {
    if (id === "index") return { hits: [hit("catalog", "org/law"), hit("catalog2", "org/other")] };
    if (q === "testing") return { hits: Array.from({ length: 11 }, (_, i) => hit("other-" + (i + 1))) };
    return { hits: q === question ? [] : [hit(id)] };
  });
  try {
    const { tools } = createNeedleRetrievalAgent({ ...options, sessionDir });
    if (!tools.corpusSearch) throw new Error("Expected Agent tools");
    expect(Object.keys(tools).sort()).toEqual(["corpusDiscover", "corpusSearch"]);
    const session = { id: "question", async send(prompt: string, { outputSchema }: { outputSchema: z.ZodType }) {
      expect(prompt).toBe(question);
      const doc = { corpus: "org/law", q: question, k: 10 };
      expect(await tools.corpusSearch.execute(doc, parent)).toMatchObject({ error: expect.any(String), searchesRemaining: 10 });
      expect(await tools.corpusDiscover.execute(catalog, child)).toEqual({ searchesRemaining: 9, collections: [
        { corpus: "org/law", title: "catalog", description: "Evidence." },
        { corpus: "org/other", title: "catalog2", description: "Evidence." },
      ] });
      for (const corpus of ["_/index", "_/index:latest", "org/unknown", "org/law:archive"]) {
        expect(await tools.corpusSearch.execute({ ...doc, corpus }, parent)).toHaveProperty("error");
      }
      expect(pinned).not.toHaveBeenCalled();
      expect(attach).not.toHaveBeenCalled();
      expect(await tools.corpusSearch.execute(doc, child)).toEqual({ searchesRemaining: 8, hits: [] });
      expect(pinned).toHaveBeenCalledWith(snapshot, expect.objectContaining({ signal }));
      const rewritten = await tools.corpusSearch.execute({ ...doc, corpus: snapshot.ref, q: "tank tightness" }, parent);
      expect(rewritten).toEqual({ searchesRemaining: 7, hits: [{ url: hit("pinned").url, title: "pinned", description: "Evidence." }] });
      const candidates = await tools.corpusSearch.execute({ ...doc, corpus: "org/other", q: "testing" }, parent);
      expect(candidates).toHaveProperty("hits.length", options.k);
      expect(attach).toHaveBeenCalledWith("org/other", expect.objectContaining({ signal }));
      await tools.corpusSearch.execute({ ...doc, corpus: "org/other", q: "second search", k: 1 }, child);
      await writeRecord(join(sessionDir, "unrelated"), "phase", "research");
      expect(await tools.corpusSearch.execute(doc, context("unrelated"))).toHaveProperty("error");
      const item = (name: string) => ({ url: hit(name).url, snippet: "Evidence." });
      const results = [{ ...item("other-2"), snippet: "Other evidence." }, item("pinned")];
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
      ["other", "second search", 1],
    ]);
    const accepted = await readAcceptedResults(dir);
    expect(accepted?.[0]?.hit.url).toBe(hit("other-2").url);
    expect(accepted?.map(r => r.snapshot.id)).toEqual(["other", "pinned"]);
    expect(accepted?.[0]?.hit.passage).toEqual({ snippet: "Other evidence.", source: { type: "agent" } });
  } finally {
    pinned.mockRestore(); attach.mockRestore(); search.mockRestore();
    await rm(sessionDir, { recursive: true, force: true });
  }
});

test("document searches request snippets and distinguish absent bodies from empty passages in one call", async () => {
  const sessionDir = await mkdtemp(join(tmpdir(), "needle-body-"));
  const dir = join(sessionDir, "question");
  const doc = { corpus: snapshot.ref, q: "water quality", k: 2 };
  const snippets = ["The water quality survey included 36 towns."];
  const request = spyOn(SocketClient.prototype, "request")
    .mockResolvedValueOnce({ hits: [{ ...hit("river"), snippets }, { ...hit("lake"), snippets: [] }] })
    .mockResolvedValueOnce({ hits: [hit("bay")], warnings: [{ type: "snippets_unavailable" }] });
  try {
    const { tools } = createNeedleRetrievalAgent({ ...options, sessionDir });
    await writeRecord(dir, "phase", "research");
    await writeRecord(join(dir, "attachments"), snapshot.ref, snapshot);
    await writeRecord(join(dir, "attachments"), "org/other:latest", { ...snapshot, ref: "org/other:latest", id: "other" });
    expect(await tools.corpusSearch.execute(doc, child)).toEqual({
      searchesRemaining: 9, hits: [
        { url: hit("river").url, title: "river", description: "Evidence.", snippets },
        { url: hit("lake").url, title: "lake", description: "Evidence.", snippets: [] },
      ],
    });
    expect(await tools.corpusSearch.execute({ ...doc, corpus: "org/other" }, parent)).toEqual({
      searchesRemaining: 8, snippetsUnavailable: true,
      hits: [{ url: hit("bay").url, title: "bay", description: "Evidence." }],
    });
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[0][2]).toEqual({ ref: snapshot.id, q: doc.q, k: 2, meta: true, snippets: true });
    const searches = await readSessionSearches(dir);
    expect(searches[0].hits[0].snippets).toEqual(snippets);
    expect(searches[1].snippetsUnavailable).toBe(true);
  } finally {
    request.mockRestore();
    await rm(sessionDir, { recursive: true, force: true });
  }
});

test("Agent rejects a catalog URL and accepts a corrected empty ranking", async () => {
  const sessionDir = await mkdtemp(join(tmpdir(), "needle-catalog-"));
  const dir = join(sessionDir, "question");
  const entry = hit("catalog", "org/law");
  const search = spyOn(CorpusClient.prototype, "search").mockResolvedValue({ hits: [entry, hit("index", "_/index")] });
  const { tools } = createNeedleRetrievalAgent({ ...options, sessionDir });
  let turns = 0;
  const session = { id: "question", async send(prompt: string) {
    turns++;
    if (turns === 1) {
      const discovery = await tools.corpusDiscover.execute(catalog, child);
      expect(discovery).toEqual({ searchesRemaining: 9, collections: [{ corpus: "org/law", title: "catalog", description: "Evidence." }] });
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

test("Agent reminds delegates about high-ranked unsearched collections only while searches remain", async () => {
  const sessionDir = await mkdtemp(join(tmpdir(), "needle-reminder-"));
  const pinned = spyOn(CorpusClient.prototype, "attachPinned").mockResolvedValue(snapshot);
  const attach = spyOn(CorpusClient.prototype, "attachAndInfo").mockResolvedValue({
    ...snapshot, ref: "org/other:today", tag: "today", id: "other",
  });
  const search = spyOn(CorpusClient.prototype, "search").mockImplementation(async (id, q) => {
    if (id !== "index") return { hits: [] };
    const refs = q === "topic"
      ? ["org/first", "org/other", "org/once", "org/low"]
      : ["org/law", "org/third", "org/other", "org/low"];
    return { hits: refs.map(ref => hit(ref, ref)) };
  });
  try {
    const { tools } = createNeedleRetrievalAgent({ ...options, sessionDir });
    if (!tools.corpusSearch) throw new Error("Expected Agent tools");
    await writeRecord(join(sessionDir, "question"), "phase", "research");
    const doc = { corpus: "org/law:latest", q: "details", k: 2 };
    await tools.corpusDiscover.execute({ q: "topic" }, parent);
    await tools.corpusDiscover.execute({ q: "topic" }, child);
    await tools.corpusDiscover.execute({ q: "subject" }, child);
    expect(await tools.corpusSearch.execute(doc, parent)).toEqual({
      searchesRemaining: 6, unsearchedCollections: ["org/other", "org/first"], hits: [],
    });
    expect(attach).not.toHaveBeenCalled();
    await tools.corpusSearch.execute({ ...doc, corpus: "org/other" }, child);
    expect(await tools.corpusSearch.execute(doc, parent)).toEqual({
      searchesRemaining: 4, unsearchedCollections: ["org/first"], hits: [],
    });
    for (let i = 0; i < 3; i++) await tools.corpusSearch.execute(doc, child);
    expect(await tools.corpusSearch.execute(doc, child)).toEqual({ searchesRemaining: 0, hits: [] });
    expect(search).toHaveBeenCalledTimes(AGENT_SEARCH_LIMIT);
  } finally {
    pinned.mockRestore(); attach.mockRestore(); search.mockRestore();
    await rm(sessionDir, { recursive: true, force: true });
  }
});

test("Agent omits a collection while a delegate is still attaching it", async () => {
  const sessionDir = await mkdtemp(join(tmpdir(), "needle-attaching-"));
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const pinned = spyOn(CorpusClient.prototype, "attachPinned").mockImplementation(async () => {
    started.resolve();
    await finish.promise;
    return snapshot;
  });
  const attach = spyOn(CorpusClient.prototype, "attachAndInfo").mockResolvedValue({
    ...snapshot, ref: "org/other:latest", id: "other",
  });
  const search = spyOn(CorpusClient.prototype, "search")
    .mockResolvedValueOnce({ hits: [hit("first", "org/law"), hit("second", "org/other")] })
    .mockResolvedValue({ hits: [] });
  try {
    const { tools } = createNeedleRetrievalAgent({ ...options, sessionDir });
    if (!tools.corpusSearch) throw new Error("Expected Agent tools");
    await writeRecord(join(sessionDir, "question"), "phase", "research");
    await tools.corpusDiscover.execute(catalog, parent);
    const doc = { corpus: "org/law:latest", q: "details", k: 2 };
    const slow = tools.corpusSearch.execute(doc, child);
    await started.promise;
    const fast = await tools.corpusSearch.execute({ ...doc, corpus: "org/other" }, parent);
    finish.resolve();
    await slow;
    expect(fast).toEqual({ searchesRemaining: 7, hits: [] });
  } finally {
    finish.resolve();
    pinned.mockRestore(); attach.mockRestore(); search.mockRestore();
    await rm(sessionDir, { recursive: true, force: true });
  }
});

test("a slow discovery reports searches reserved by a delegate before it returns", async () => {
  const sessionDir = await mkdtemp(join(tmpdir(), "needle-parallel-"));
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const search = spyOn(CorpusClient.prototype, "search").mockImplementation(async (_, q) => {
    if (q === "slow") {
      started.resolve();
      await finish.promise;
    }
    return { hits: [] };
  });
  try {
    const { tools } = createNeedleRetrievalAgent({ ...options, sessionDir });
    await writeRecord(join(sessionDir, "question"), "phase", "research");
    const slow = tools.corpusDiscover.execute({ q: "slow" }, parent);
    await started.promise;
    const fast = await tools.corpusDiscover.execute(catalog, child);
    finish.resolve();
    expect(await slow).toEqual({ collections: [], searchesRemaining: 8 });
    expect(fast).toEqual({ collections: [], searchesRemaining: 8 });
  } finally {
    finish.resolve();
    search.mockRestore();
    await rm(sessionDir, { recursive: true, force: true });
  }
});

test("parallel searches share a budget and an exhausted budget prevents first attachment", async () => {
  const sessionDir = await mkdtemp(join(tmpdir(), "needle-budget-"));
  const search = spyOn(CorpusClient.prototype, "search").mockResolvedValueOnce({ hits: [hit("catalog", "org/law")] }).mockResolvedValue({ hits: [] });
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
    expect(blocked).toMatchObject({ searchesRemaining: 0, error: expect.stringContaining("budget exhausted") });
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

test("body evidence follows the URL and snapshot across searches and stays out of ranked metadata", async () => {
  const dir = await mkdtemp(join(tmpdir(), "needle-body-validation-"));
  const river = hit("river");
  const candidates = [
    { snapshot: { ...snapshot, id: "other" }, hit: { ...river, snippets: ["Water quality in 1999."] } },
    { snapshot, hit: { ...river, snippets: ["Water quality measured in 12 towns."] } },
    { snapshot, hit: { ...river, snippets: ["Results published in 2025."] } },
    { snapshot, hit: { ...hit("lake"), snippets: ["Water quality in 42 towns."] } },
  ];
  const check = (snippet: string) => validateRanking([{ url: river.url, snippet }], candidates, dir, signal, 100);
  try {
    const exact = (await check("measured in 12 towns")).ranked?.[0];
    expect(exact?.snapshot.id).toBe(snapshot.id);
    expect(exact?.hit.passage?.source).toEqual({ type: "body", snapshotId: snapshot.id });
    expect(exact?.hit).not.toHaveProperty("snippets");
    const composed = (await check("River water quality in 12 towns, published in 2025.")).ranked?.[0];
    expect(composed?.hit.passage?.source).toEqual({ type: "agent", bodySnapshotId: snapshot.id });
    expect(composed?.hit.meta).toEqual(river.meta);
    for (const snippet of ["Water quality in 12 towns in 1999.", "Water quality in 42 towns.", "Water quality in 72 towns."]) {
      const result = await check(snippet);
      expect(result.rejected).toEqual([0]);
      expect(result.ranked?.[0].hit).toEqual(river);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a joined body snippet supports facts across gaps but only quotes within each excerpt", async () => {
  const dir = await mkdtemp(join(tmpdir(), "needle-body-gap-"));
  const river = hit("river");
  const first = "Water quality measured in 12 towns.";
  const last = "Results published in 2025.";
  const joined = "Survey notes. ".repeat(18) + first + " … " + last;
  const source = async (snippet: string) => {
    const result = await validateRanking([{ url: river.url, snippet }],
      [{ snapshot, hit: { ...river, snippets: [joined] } }], dir, signal, 480);
    return result.ranked?.[0].hit.passage?.source;
  };
  try {
    expect(await source(first)).toEqual({ type: "body", snapshotId: snapshot.id });
    expect(await source(last)).toEqual({ type: "body", snapshotId: snapshot.id });
    expect(await source(joined)).toEqual({ type: "agent", bodySnapshotId: snapshot.id });
    expect(await source("Water quality in 12 towns, published in 2025."))
      .toEqual({ type: "agent", bodySnapshotId: snapshot.id });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Agent composes snippets only from the ranked document's evidence", async () => {
  const dir = await mkdtemp(join(tmpdir(), "needle-synthesis-"));
  const meta = { title: "River survey", description: "Water quality improved.", year: 2025 };
  const doc = { ...hit("river"), meta };
  const candidates = [{ hit: doc, snapshot }];
  const check = (snippet: string) =>
    validateRanking([{ url: doc.url, snippet }], candidates, dir, signal, 100);
  try {
    const snippet = "The 2025 river survey reports improved water quality.";
    const composed = (await check(snippet)).ranked?.[0]?.hit;
    expect(composed?.meta).toEqual(meta);
    expect(composed?.passage).toEqual({ snippet, source: { type: "agent" } });

    await recordFetchedFile(dir, "other", hit("other").url, "Water quality improved in 30 towns.", 1);
    for (const unsupported of ["Water quality improved in 30 towns.", "Unrelated claims.", "River river confirmed an acquisition."]) {
      const result = await check(unsupported);
      expect(result.ranked?.[0]?.hit).toEqual(doc);
      expect(result.warnings).toHaveLength(1);
    }
    await recordFetchedFile(dir, "page", doc.url, "Researchers sampled 12 towns.", 1);
    expect((await check("The river survey covered 12 towns.")).ranked?.[0]?.hit.passage?.source)
      .toEqual({ type: "agent" });
    expect((await check("Researchers sampled 12 towns.")).ranked?.[0]?.hit.passage?.source)
      .toEqual({ type: "web_fetch", startLine: 1, endLine: 1 });
    expect((await check("")).ranked?.[0]?.hit.meta.description).toBe("");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

for (const outcome of ["fixed", "unsupported", "ended", "failed"] as const) {
  test(`Agent freezes ranking and retries rejected snippets at most once (${outcome})`, async () => {
    const sessionDir = await mkdtemp(join(tmpdir(), "needle-repair-"));
    const dir = join(sessionDir, "question");
    const first = hit("first"), second = hit("second");
    const fixed = "Second evidence.";
    let turns = 0;
    const prompts: string[] = [];
    const session = { id: "question", async send(prompt: string) {
      prompts.push(prompt);
      turns++;
      if (turns === 1) {
        await writeRecord(join(dir, "searches"), "catalog", { snapshot: indexSnapshot, hits: [] });
        await writeRecord(join(dir, "searches"), "documents", { snapshot, hits: [first, second] });
        return { expectOk() {}, sessionEnded: outcome === "ended", data: { results: [
          { url: first.url, snippet: "First evidence." },
          { url: second.url, snippet: "Second evidence. Fetch failed with 403." },
        ] } };
      }
      if (outcome === "failed") throw new Error("Session unavailable");
      return { expectOk() {}, data: { results: [
        { url: second.url, snippet: outcome === "fixed" ? fixed : "Second evidence 404." },
        { url: first.url, snippet: "Evidence." },
      ] } };
    } };
    try {
      const [evaluation] = defineNeedleRetrievalEvals([{ queryText: question, index: 0 }], { ...options, sessionDir });
      await evaluation!.test({ async session() { return session; }, abortSignal: signal } as never);
      expect(turns).toBe(outcome === "ended" ? 1 : 2);
      if (turns === 2) {
        expect(prompts[1]).toContain("eve__reply");
        expect(prompts[1]).toContain(second.url);
        expect(prompts[1]).not.toContain(first.url);
      }
      const accepted = await readAcceptedResults(dir);
      expect(accepted?.map(r => r.hit.url)).toEqual([first.url, second.url]);
      expect(accepted?.[0]?.hit.passage?.snippet).toBe("First evidence.");
      expect(accepted?.[1]?.hit.passage?.snippet).toBe(outcome === "fixed" ? fixed : undefined);
      expect(accepted?.[1]?.hit.meta.description).toBe("Evidence.");
    } finally {
      await rm(sessionDir, { recursive: true, force: true });
    }
  });
}

for (const failure of ["catalog", "attach", "document"] as const) {
  test(`a failed delegated ${failure} call invalidates an otherwise valid ranking and checkpoint`, async () => {
    const sessionDir = await mkdtemp(join(tmpdir(), "needle-degraded-"));
    const dir = join(sessionDir, "question");
    const busy = new Error('corpusd returned 429: {"error":{"type":"busy","message":"V1 data readers are busy"}}');
    const cooldown = new Error("corpusd returned 429: V1 registry returned HTTP 429; retry in 300 seconds.");
    const pinned = spyOn(CorpusClient.prototype, "attachPinned").mockResolvedValue(snapshot);
    const search = spyOn(CorpusClient.prototype, "search")
      .mockResolvedValueOnce({ hits: [hit("catalog", "org/law"), hit("other", "org/other")] })
      .mockResolvedValueOnce({ hits: [hit("source")] })
      .mockRejectedValue(failure === "catalog" ? busy : cooldown);
    const attach = spyOn(CorpusClient.prototype, "attachAndInfo").mockRejectedValue(cooldown);
    try {
      const { tools } = createNeedleRetrievalAgent({ ...options, sessionDir });
      const doc = { corpus: "org/law", q: "facts", k: 1 };
      const cases = [{ index: 47, queryText: question }];
      const session = { id: "question", async send() {
        await tools.corpusDiscover.execute(catalog, parent);
        await tools.corpusSearch.execute(doc, parent);
        const failed = failure === "catalog" ? tools.corpusDiscover.execute(catalog, child)
          : tools.corpusSearch.execute({ ...doc, corpus: failure === "attach" ? "org/other" : doc.corpus }, child);
        await expect(failed).rejects.toThrow("429");
        return { expectOk() {}, data: { results: [{ url: hit("source").url, snippet: "Evidence." }] } };
      } };
      const [evaluation] = defineNeedleRetrievalEvals(cases, { ...options, sessionDir });
      const start = Date.now();
      const run = () => evaluation!.test({ async session() { return session; }, abortSignal: signal } as never);
      await expect(run()).rejects.toThrow("Incomplete Corpus search");
      expect(await readAcceptedResults(dir)).toBeNull();

      // Even a passed Eve report with an accepted result cannot bypass the slot check.
      await writeRecord(dir, "accepted-results", [{ snapshot, hit: hit("source") }]);
      await writeRecord(dir, "turn-ms", 100);
      const reporter = checkpointReporter({ ...options, suite: "legal", cases }, sessionDir, dir, { 47: "saved" });
      await reporter.onEvalComplete({ id: "legal/0000", verdict: "passed", result: { sessionId: session.id } } as never);
      expect(await Bun.file(join(dir, "saved.json")).exists()).toBe(false);
      if (failure === "catalog") {
        expect(await retryAfter(sessionDir)).toBe(0);
      } else {
        expect(await retryAfter(sessionDir)).toBeGreaterThanOrEqual(start + 300_000);
        await expect(run()).rejects.toThrow("deferred during registry cooldown");
      }
    } finally {
      pinned.mockRestore(); search.mockRestore(); attach.mockRestore();
      await rm(sessionDir, { recursive: true, force: true });
    }
  });
}

for (const outcome of ["corrected", "missing", "ended", "invalid URL"] as const) {
  test(`a missing parent ranking uses at most one correction turn (${outcome})`, async () => {
    const sessionDir = await mkdtemp(join(tmpdir(), "needle-scout-"));
    const dir = join(sessionDir, "question");
    const prompts: string[] = [];
    const session = { id: "question", async send(prompt: string) {
      prompts.push(prompt);
      if (prompts.length === 1 || outcome === "missing") {
        return { expectOk() {}, data: undefined, sessionEnded: outcome === "ended" };
      }
      const results = outcome === "invalid URL" ? [{ url: "https://example.com/unknown", snippet: "" }] : [];
      return { expectOk() {}, data: { results } };
    } };
    try {
      await writeRecord(join(dir, "searches"), "catalog", { snapshot: indexSnapshot, hits: [] });
      const [evaluation] = defineNeedleRetrievalEvals([{ index: 0, queryText: question }], { ...options, sessionDir });
      const run = evaluation!.test({ async session() { return session; }, abortSignal: signal } as never);
      if (outcome === "corrected") await run;
      else await expect(run).rejects.toThrow(outcome === "invalid URL" ? "retrieved documents" : "No structured ranking");
      expect(prompts).toHaveLength(outcome === "ended" ? 1 : 2);
      if (outcome !== "ended") expect(prompts[1]).toContain("eve__reply");
      expect(await readAcceptedResults(dir)).toEqual(outcome === "corrected" ? [] : null);
    } finally {
      await rm(sessionDir, { recursive: true, force: true });
    }
  });
}
