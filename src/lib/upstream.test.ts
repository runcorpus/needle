import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { describeRun, fetchBatch, preflightBatch } from "./upstream";

const runId = "2026-11-22T1200Z";
const upstreamRepo = "fixture/results";
const base = { upstreamRepo, runId };

function serve(files: Record<string, unknown>) {
  const read = async (url: RequestInfo | URL) => {
    const file = files[String(url).split(runId + "/").pop()!];
    if (typeof file === "function") return file();
    if (file === undefined) return new Response(null, { status: 404 });
    return new Response(typeof file === "string" ? file : JSON.stringify(file));
  };
  spyOn(globalThis, "fetch").mockImplementation(Object.assign(read, { preconnect: fetch.preconnect }));
}

afterEach(() => mock.restore());

test("one archived run can contain multiple suites", async () => {
  serve({ [`https://huggingface.co/api/datasets/${upstreamRepo}/tree/main/runs/${runId}`]:
    ["gold.jsonl", "recall.json", "fresh.jsonl", "ndcg.json"].map(path => ({ path })) });
  expect((await describeRun(upstreamRepo, runId)).map(r => r.vertical)).toEqual(["finance", "news"]);
});

test("a scheduled refresh can defer a run that the index lists before its archive appears", async () => {
  serve({});
  expect(await describeRun(upstreamRepo, runId, { allowMissing: true })).toEqual([]);
  await expect(describeRun(upstreamRepo, runId)).rejects.toThrow("HTTP 404");
});

test("low coverage stops News and AgenticRare before fetching inputs or other providers", async () => {
  for (const [vertical, report, total, scored] of [
    ["news", "ndcg.json", 20, 0],
    ["agentic_rare", "agentic_rare.json", 100, 12],
  ] as const) {
    const engines = { ultimate: { per_query_path: "ultimate.json" }, other: { per_query_path: "other.json" } };
    serve({
      [report]: { num_queries: total, engines },
      "ultimate.json": { per_query: Array.from({ length: total }, (_, i) => ({ ndcg: i < scored ? 1 : null, dcg: 2 })) },
    });
    expect(await fetchBatch({ ...base, vertical })).toBeNull();
  }
});

test("exactly 75% coverage keeps the entire batch and reuses the Ultimate archive", async () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({
    query: String(i), query_profile: { language: "en" }, results: [{ snippet: "omit" }], ndcg: i < 15 ? 1 : null, dcg: 2,
  }));
  serve({
    "ndcg.json": { num_queries: 20, num_results: 5, engines: { ultimate: { per_query_path: "ultimate.json" }, other: { mean_ndcg: 0.4, num_scored: 15 } } },
    "ultimate.json": { per_query: rows },
    "fresh.jsonl": rows.map(r => JSON.stringify({ query_id: r.query, query_text: r.query })).join("\n"),
  });
  const batch = await fetchBatch({ ...base, vertical: "news" });
  expect(batch?.queries).toHaveLength(20);
  expect(batch?.ultimate[0]).toEqual({ score: 1, idcg: 2, profile: { language: "en" } });
  expect(batch?.ultimate[15]?.score).toBeNull();
  expect(batch?.providers.find(p => p.engine === "other")).toMatchObject({ meanNdcg: 0.4, scored: 15 });
  expect(JSON.stringify(batch)).not.toContain("omit");
  expect(fetch).toHaveBeenCalledTimes(3);
  rows[14].dcg = 0;
  expect(await preflightBatch({ ...base, vertical: "news" })).toBeNull();
});

test("a missing Ultimate provider defers a relevance batch and an incomplete file remains an error", async () => {
  const report = { num_queries: 1, engines: {} };
  serve({ "ndcg.json": report, "ultimate.json": { per_query: [] } });
  expect(await preflightBatch({ ...base, vertical: "news" })).toBeNull();
  report.engines = { ultimate: { per_query_path: "ultimate.json" } };
  await expect(preflightBatch({ ...base, vertical: "news" })).rejects.toThrow("Incomplete provider archive");
});

test("Scholar joins the evaluated sample to string-encoded gold by item identity", async () => {
  const input = (id: string) => ({
    query_text: "same title", query_id: id, gold: JSON.stringify({ paper_key: id, ids: { arxiv: id } }),
    query_origin: JSON.stringify({ bucket: "title", provenance: { title: "Paper " + id } }),
  });
  const result = (id: string) => ({ query: "same title", bucket: "title", paper_key: id, results: [], hit_rank: null });
  const report = { num_queries: 2, num_results: 10, engines: { exa: { per_query_path: "scholar/exa.json" } } };
  serve({
    "scholar.jsonl": [input("A"), input("B"), input("C")].map(r => JSON.stringify(r)).join("\n"),
    "scholar.json": report, "scholar/exa.json": { per_query: [result("C"), result("A")] },
  });
  const batch = await fetchBatch({ ...base, vertical: "scholar" });
  if (!batch) throw new Error("Unexpected Scholar skip");
  expect(batch.k).toBe(10);
  expect(batch.queries.map(q => q.queryId)).toEqual(["C", "A"]);
  expect(batch.queries[0].goldValue).toContain("Paper C");
});

test("Finance aligns fields with Ultimate and uses only the report for provider scores", async () => {
  const fields = ["lei", "ticker"];
  const inputs = fields.map((field) => ({
    query_id: field, query_text: `Find ${field}`, gold: { field, value: field.toUpperCase() },
  }));
  const results = fields.map((field) => ({ query: `Find ${field}`, field, results: [], hit_rank: null, search_error: null }));
  const metrics = {
    per_query_path: "finance/exa.json", recall_at_k: 0.5, mrr_at_k: 0.25, num_scored: 2,
    by_bucket: { finance: { n: 2, recall_at_k: 0.5 } },
  };
  serve({
    "gold.jsonl": inputs.toReversed().map(row => JSON.stringify(row)).join("\n"),
    "recall.json": { num_queries: 2, num_results: 5, engines: { exa: metrics, ultimate: { per_query_path: "ultimate.json" } } },
    "ultimate.json": { per_query: [{ ...results[0], hit_rank: 1 }, results[1]] },
  });

  const batch = await fetchBatch({ ...base, vertical: "finance" });
  if (!batch) throw new Error("Unexpected Finance skip");
  expect(batch.queries.map(query => query.field)).toEqual(fields);
  expect(batch.sourceRows.map(row => row.gold.field)).toEqual(fields);
  expect(batch.ultimate.map(row => row.score)).toEqual([1, 0]);
  expect(batch.providers.find(p => p.engine === "exa")).toMatchObject({
    recallAtK: 0.5, mrrAtK: 0.25, scored: 2, hits: 1,
    byBucket: { finance: { hits: 1, scored: 2 } },
  });
  expect(fetch).toHaveBeenCalledTimes(3);
});

test("Scholar retries only the interrupted provider, including resets during the body", async () => {
  const provider = { per_query: [{ query: "paper", results: [], search_error: null }] };
  const kagi = mock()
    .mockRejectedValueOnce(new TypeError("ECONNRESET: The socket connection was closed unexpectedly."))
    .mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller) { controller.error(Object.assign(new Error("read failed"), { code: "ECONNRESET" })); },
    })))
    .mockResolvedValueOnce(Response.json(provider));
  serve({
    "scholar.json": { num_queries: 1, engines: { kagi: { per_query_path: "scholar/kagi.json" } } },
    "scholar.jsonl": JSON.stringify({ query_id: "1", query_text: "paper" }),
    "scholar/kagi.json": kagi,
  });
  expect((await fetchBatch({ ...base, vertical: "scholar" }))?.queries[0].queryText).toBe("paper");
  expect(fetch).toHaveBeenCalledTimes(5);
});

test("transient upstream failures stop after three reads", async () => {
  const file = mock(() => new Response(null, { status: 503 }));
  serve({ "scholar.json": file });
  await expect(fetchBatch({ ...base, vertical: "scholar" })).rejects.toThrow("HTTP 503");
  expect(file).toHaveBeenCalledTimes(3);
});

test("invalid JSON and misaligned reference questions fail without retrying", async () => {
  const kagi = mock(() => Response.json({ per_query: [{ query: "wrong" }] }));
  const report = mock()
    .mockResolvedValueOnce(new Response("{"))
    .mockResolvedValueOnce(Response.json({ num_queries: 1, engines: {
      ultimate: { per_query_path: "ultimate.json" }, kagi: { per_query_path: "kagi.json" },
    } }));
  serve({
    "scholar.json": report, "scholar.jsonl": JSON.stringify({ query_id: "1", query_text: "correct" }),
    "ultimate.json": kagi,
  });
  const batch = () => fetchBatch({ ...base, vertical: "scholar" });
  await expect(batch()).rejects.toThrow(SyntaxError);
  await expect(batch()).rejects.toThrow("No matching published input");
  expect(kagi).toHaveBeenCalledTimes(1);
});
