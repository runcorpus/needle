import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { CorpusClient } from "./corpus-cli";
import { SocketClient } from "./corpus-socket";

afterEach(() => mock.restore());

const registry = "https://example.com";
const firstId = "a".repeat(64);
const secondId = "b".repeat(64);
const ref = "org/news:latest";

test("V1 attachment continues by cursor and freezes the published snapshot per client", async () => {
  let publishedId = firstId;
  const request = spyOn(SocketClient.prototype, "request").mockImplementation(async (_method, _path, body) =>
    (body as { cursor?: string }).cursor
      ? { done: true, sha256: publishedId }
      : { done: false, cursor: "next", sha256: null });
  const read = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ labels: { name: "News" } }))
    .mockResolvedValueOnce(Response.json({}));
  const client = new CorpusClient(registry);
  const options = { signal: new AbortController().signal, traceContext: { traceparent: "trace" } };
  const [first, concurrent] = await Promise.all([client.attachAndInfo(ref, options), client.attachAndInfo(ref)]);
  expect(first).toEqual({
    ref, tag: "latest", id: firstId, uri: registry + "/v1/org/news/manifests/" + firstId,
    documents: null, labels: { name: "News" },
  });
  expect(concurrent).toEqual(first);
  expect(request.mock.calls).toEqual([
    ["POST", "/v1/corpus/add", { ref, registry }, options],
    ["POST", "/v1/corpus/add", { cursor: "next" }, options],
  ]);
  expect(read).toHaveBeenCalledWith(first.uri, expect.objectContaining({ signal: options.signal }));
  publishedId = secondId;
  expect(await client.attachAndInfo(ref)).toEqual(first);
  expect(request).toHaveBeenCalledTimes(2);
  expect((await new CorpusClient(registry).attachAndInfo(ref)).id).toBe(secondId);
});

test("pinned attachment sends the exact digest and rejects drift before caching", async () => {
  const pin = { ref, id: firstId, tag: "latest", uri: null, documents: null, labels: {} };
  const request = spyOn(SocketClient.prototype, "request")
    .mockResolvedValueOnce({ done: true, sha256: secondId })
    .mockResolvedValueOnce({ done: true, sha256: firstId });
  const client = new CorpusClient(registry);
  await expect(client.attachPinned(pin)).rejects.toThrow("mismatched snapshot");
  expect(await client.attachPinned(pin)).toEqual(pin);
  expect(request.mock.calls[0]).toEqual(["POST", "/v1/corpus/add", { ref, registry, sha256: firstId }, undefined]);
  expect(await client.attachAndInfo(ref)).toEqual(pin);
  expect(request).toHaveBeenCalledTimes(2);
});

test("untagged V1 discovery accepts a sole named tag and refuses an ambiguous default", async () => {
  const read = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ tags: ["today"] }))
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json({ tags: ["a", "b"] }));
  spyOn(SocketClient.prototype, "request").mockResolvedValue({ done: true, sha256: firstId });
  const client = new CorpusClient(registry);
  expect((await client.attachAndInfo("org/news")).ref).toBe("org/news:today");
  expect(read.mock.calls[0][0]).toBe(registry + "/v1/org/news/tags?n=100");
  await expect(client.attachAndInfo("org/other")).rejects.toThrow("ambiguous");
});

test("V1 search preserves catalog metadata and handles hits without metadata", async () => {
  const url = registry + "/v1/org/news";
  const request = spyOn(SocketClient.prototype, "request").mockResolvedValue({ hits: [
    { url, score: 2, meta: { title: "News", corpus: "org/news", language: "en" } },
    { url: "https://example.com/doc", score: 1 },
  ] });
  const { hits } = await new CorpusClient(registry).search(firstId, "original query", 2);
  expect(request.mock.calls[0]).toEqual([
    "POST", "/v1/corpus/search", { ref: firstId, q: "original query", k: 2, meta: true }, undefined,
  ]);
  expect(hits[0].meta).toEqual({ title: "News", description: "", corpus: "org/news", language: "en" });
  expect(hits[1].meta).toEqual({ title: hits[1].url, description: "" });
});

test("a bare reference and its explicit tag share an in-flight attachment", async () => {
  spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ tags: ["archive"] }, { headers: { link: '</tags>; rel="next"' } }))
    .mockResolvedValueOnce(Response.json({ tags: ["latest"] }))
    .mockResolvedValueOnce(Response.json({}));
  let finish!: () => void;
  const waiting = new Promise<void>(resolve => { finish = resolve; });
  const request = spyOn(SocketClient.prototype, "request").mockImplementation(async () => {
    await waiting;
    return { done: true, sha256: firstId };
  });
  const client = new CorpusClient(registry);
  const tagged = client.attachAndInfo(ref);
  const bare = client.attachAndInfo("org/news");
  await new Promise(resolve => setImmediate(resolve));
  finish();
  expect(await bare).toEqual(await tagged);
  expect(request).toHaveBeenCalledTimes(1);
});

test("all clients share eight readers across searches and every attachment step", async () => {
  let active = 0, peak = 0, jobs = 0, peakJobs = 0;
  const started: string[] = [];
  const request = spyOn(SocketClient.prototype, "request").mockImplementation(async (_method, path, body) => {
    const { ref, cursor, q } = body as { ref: string; cursor?: string; q?: string };
    const add = path === "/v1/corpus/add";
    if (add && !cursor) peakJobs = Math.max(peakJobs, ++jobs);
    peak = Math.max(peak, ++active);
    started.push(cursor ?? q ?? ref);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    if (!add) return { hits: [] };
    if (!cursor) return { done: false, cursor: "continue " + ref };
    jobs--;
    return { done: true, sha256: firstId };
  });
  const read = async () => Response.json({});
  spyOn(globalThis, "fetch").mockImplementation(Object.assign(read, { preconnect: fetch.preconnect }));
  const clients = Array.from({ length: 32 }, () => new CorpusClient(registry));
  const results = await Promise.all(clients.map((client, i) => {
    const ref = "org/item" + i + ":latest";
    if (i % 4 === 0) return client.attachPinned({ ref, id: firstId, tag: "latest", uri: null, documents: null, labels: {} });
    if (i % 4 === 1) return client.attachAndInfo(ref);
    return client.search(firstId, "search" + i);
  }));
  expect(results).toHaveLength(32);
  expect(peak).toBe(8);
  expect(peakJobs).toBe(2);
  expect(jobs).toBe(0);
  expect(request).toHaveBeenCalledTimes(48);
  expect(started.filter(s => s.startsWith("search"))).toEqual(
    clients.flatMap((_, i) => i % 4 >= 2 ? ["search" + i] : []),
  );
});

test("queued cancellations never reach the daemon and failed calls free their slots", async () => {
  const gate = Promise.withResolvers<void>();
  const request = spyOn(SocketClient.prototype, "request").mockImplementation(async (_method, _path, body) => {
    const { q } = body as { q: string };
    if (q === "fail") throw new Error("reader failed");
    await gate.promise;
    return { hits: [] };
  });
  const client = new CorpusClient(registry);
  const active = Array.from({ length: 8 }, () => client.search(firstId, "running"));
  const cancel = new AbortController();
  const pending = client.search(firstId, "cancelled", 5, { signal: cancel.signal });
  const error = client.search(firstId, "fail");
  const options = { traceContext: { traceparent: "waiting-trace" } };
  const next = client.search(firstId, "next", 5, options);
  cancel.abort(new Error("question expired"));
  await expect(pending).rejects.toThrow("question expired");
  expect(request).toHaveBeenCalledTimes(8);
  gate.resolve();
  await expect(error).rejects.toThrow("reader failed");
  await Promise.all([...active, next]);
  expect(request).toHaveBeenCalledTimes(10);
  expect(request.mock.calls.at(-1)?.[3]).toBe(options);
});

test("queued tag lookups release slots before qualified adds and recover from failed attachments", async () => {
  let lookups = 0, peak = 0;
  const read = async () => {
    peak = Math.max(peak, ++lookups);
    await new Promise(resolve => setImmediate(resolve));
    lookups--;
    return Response.json({ tags: ["latest"] });
  };
  spyOn(globalThis, "fetch").mockImplementation(Object.assign(read, { preconnect: fetch.preconnect }));
  const request = spyOn(SocketClient.prototype, "request")
    .mockRejectedValueOnce(new Error("add failed"))
    .mockRejectedValueOnce(new Error("add failed"))
    .mockResolvedValue({ done: true, sha256: firstId });
  const client = new CorpusClient(registry);
  const results = await Promise.allSettled(["a", "b", "c", "d"].map(name => client.attachAndInfo("org/" + name)));
  expect(peak).toBe(2);
  expect(results.map(r => r.status)).toEqual(["rejected", "rejected", "fulfilled", "fulfilled"]);
  expect((await client.attachAndInfo("org/a")).id).toBe(firstId);
  expect(request).toHaveBeenCalledTimes(5);
});
