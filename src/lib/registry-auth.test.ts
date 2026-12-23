import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { withRegistry } from "../../scripts/with-registry";
import { CorpusClient } from "./corpus-cli";
import { SocketClient } from "./corpus-socket";

const registry = "https://library.runcorpus.com";
const originalSocket = process.env.NEEDLE_REGISTRY_SOCKET;
afterEach(() => {
  mock.restore();
  if (originalSocket === undefined) delete process.env.NEEDLE_REGISTRY_SOCKET;
  else process.env.NEEDLE_REGISTRY_SOCKET = originalSocket;
});

test("CI rejects missing, revoked and publishing credentials before running", async () => {
  const run = mock(async () => {});
  const fetcher = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response("private response", { status: 401 }))
    .mockResolvedValueOnce(Response.json({ authenticated: true, grants: [{ permission: "write" }] }));
  await expect(withRegistry("", run)).rejects.toThrow("CORPUS_CREDENTIAL");
  await expect(withRegistry("revoked", run)).rejects.toThrow("expiry or revocation");
  await expect(withRegistry("publisher", run)).rejects.toThrow("no publishing grants");
  expect(run).not.toHaveBeenCalled();
  expect(fetcher).toHaveBeenCalledTimes(2);
});

test("direct reads share a renewable Library bearer and never send the refresh credential to the registry", async () => {
  let now = 0;
  spyOn(Date, "now").mockImplementation(() => now);
  const fetcher = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ authenticated: true, grants: [] }))
    .mockResolvedValueOnce(Response.json({ token: "first", expires_in: 300 }))
    .mockResolvedValueOnce(Response.json({ tags: ["latest"] }))
    .mockResolvedValueOnce(Response.json({ labels: { name: "One" } }))
    .mockResolvedValueOnce(Response.json({ token: "second", expires_in: 300 }))
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json({}));
  const request = SocketClient.prototype.request;
  spyOn(SocketClient.prototype, "request").mockImplementation(async function (this: SocketClient, method, url, body, options) {
    if (url === "/v1/corpus/add") {
      expect(body).toEqual({ ref: expect.any(String), registry });
      return { done: true, sha256: "b".repeat(64) };
    }
    return request.call(this, method, url, body, options);
  });
  let path = "";
  await withRegistry("refresh_fake", async (socket) => {
    process.env.NEEDLE_REGISTRY_SOCKET = path = socket;
    const client = new CorpusClient();
    expect((await client.attachAndInfo("org/one")).labels.name).toBe("One");
    now = 275_000;
    await Promise.all([client.attachAndInfo("org/two:latest"), client.attachAndInfo("org/three:latest")]);
    await expect(new CorpusClient("https://other.example").attachAndInfo("org/name")).rejects.toThrow("another registry");
  });
  expect(existsSync(path)).toBe(false);
  expect(fetcher.mock.calls.map(([, init]) => new Headers(init?.headers).get("authorization")))
    .toEqual(["Bearer refresh_fake", "Bearer refresh_fake", "Bearer first", "Bearer first", "Bearer refresh_fake", "Bearer second", "Bearer second"]);
  expect(fetcher.mock.calls[1][1]?.body).toBe(JSON.stringify({ resource: registry, tier: "authenticated" }));
});

test("a failed renewal surfaces even when a worker handles its own error", async () => {
  let now = 0;
  spyOn(Date, "now").mockImplementation(() => now);
  spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ authenticated: true, grants: [] }))
    .mockResolvedValueOnce(Response.json({ token: "first", expires_in: 300 }))
    .mockResolvedValueOnce(new Response("private response", { status: 403 }));
  await expect(withRegistry("refresh_fake", async (socket) => {
    now = 301_000;
    await expect(new SocketClient(socket).request("POST", "/token", {})).rejects.toThrow("renewal failed");
  })).rejects.toThrow("renewal failed");
});
