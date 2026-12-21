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
  const hits = await new CorpusClient(registry).search(firstId, "original query", 2);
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
