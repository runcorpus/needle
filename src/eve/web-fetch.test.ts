import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as transport from "../../node_modules/eve/dist/src/execution/public-destination.js";
import { executeReadFileOnSandbox } from "../../node_modules/eve/dist/src/execution/sandbox/read-file.js";
import { validateRanking } from "./results";
import { writeRecord } from "./session-files";
import { webFetchTool } from "./web-fetch";

const http = "http://example.org/news?id=1";
const https = "https://example.org/news?id=1";
const snapshot = { ref: "org/news", tag: null, id: "news", uri: null, documents: 1, labels: {} };
const signal = new AbortController().signal;
let root: string;

async function setup(url = http) {
  root = await mkdtemp(join(tmpdir(), "needle-fetch-"));
  const dir = join(root, "question");
  const hit = { url, score: 1, meta: { title: "Report", description: "Indexed description." } };
  await writeRecord(join(dir, "searches"), "one", { snapshot, hits: [hit] });
  const close = mock(async () => {});
  const dispatcher = spyOn(transport, "createPublicDispatcher").mockResolvedValue({ close });
  const request = spyOn(transport, "fetchWithDispatcher").mockRejectedValue(new Error("Unexpected request"));
  const sandbox = { writeTextFile: mock(async (_file: { path: string; content: string }) => {}), writeBinaryFile: mock(async () => {}) };
  const tool = webFetchTool(root, "index");
  const open = (link = url, format: "text" | "markdown" = "text") => tool.execute({ url: link, format }, {
    session: { id: "question" }, abortSignal: signal, async getSandbox() { return sandbox; },
  } as never);
  const check = (snippet: string) => validateRanking([{ url, snippet }], [{ hit, snapshot }], dir, signal, 100);
  return { open, check, request, dispatcher, close, sandbox, dir, hit };
}

afterEach(async () => {
  mock.restore();
  await rm(root, { recursive: true, force: true });
});

test("HTTP opens as retrieved and fetched evidence stays attached to the original URL", async () => {
  const { open, check, request, dispatcher, close } = await setup();
  request.mockResolvedValueOnce(new Response("First line\nExact source text."));
  expect(await open()).toMatchObject({ url: http, status: 200, content: "First line\nExact source text." });
  expect(dispatcher).toHaveBeenCalledWith({ allowLoopback: false });
  expect(request.mock.calls[0][0].href).toBe(http);
  expect(request.mock.calls[0][1].redirect).toBe("manual");
  expect(close).toHaveBeenCalledTimes(1);
  expect((await check("Exact source text.")).ranked?.[0].hit.passage?.source)
    .toEqual({ type: "web_fetch", startLine: 2, endLine: 2 });
});

test("relative redirects and HTTP to HTTPS redirects preserve the retrieved URL", async () => {
  const { open, check, request } = await setup();
  request.mockResolvedValueOnce(new Response(null, { status: 301, headers: { location: "/article" } }))
    .mockResolvedValueOnce(Response.redirect("https://publisher.example.org/story", 308))
    .mockResolvedValueOnce(new Response("Publisher text."));
  expect(await open()).toMatchObject({ url: http, status: 200 });
  expect(request.mock.calls.map(([target]) => target.href))
    .toEqual([http, "http://example.org/article", "https://publisher.example.org/story"]);
  expect((await check("Publisher text.")).ranked?.[0].hit.passage?.source.type).toBe("web_fetch");
});

test("only an exact document URL retrieved for this question can initiate a fetch", async () => {
  const { open, request, dir, hit } = await setup();
  expect(await open(https)).toHaveProperty("error");
  await writeRecord(join(dir, "searches"), "one", { snapshot: { id: "index" }, hits: [hit] });
  expect(await open()).toHaveProperty("error");
  expect(request).not.toHaveBeenCalled();
});

test("invalid schemes and non-public hosts are rejected before dispatch", async () => {
  const { open, dir, dispatcher } = await setup();
  for (const url of ["file:///document", "http://localhost/", "https://127.0.0.1/", "http://user@example.org/"]) {
    await writeRecord(join(dir, "searches"), "one", { snapshot, hits: [{ url }] });
    await expect(open(url)).rejects.toThrow();
  }
  expect(dispatcher).not.toHaveBeenCalled();
});

test("redirects cannot reach private hosts, change to unsupported schemes or downgrade HTTPS", async () => {
  const { open, request, close } = await setup(https);
  for (const location of ["https://127.0.0.1/", "file:///document", http]) {
    request.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location } }));
    await expect(open()).rejects.toThrow();
  }
  expect(request).toHaveBeenCalledTimes(3);
  expect(close).toHaveBeenCalledTimes(3);
});

test("redirect loops and oversized bodies stop without saving evidence", async () => {
  const { open, request, sandbox, close } = await setup();
  request.mockImplementation(async () => Response.redirect(http, 302));
  await expect(open()).rejects.toThrow("Too many document redirects");
  expect(request).toHaveBeenCalledTimes(11);
  request.mockResolvedValueOnce(new Response("oversized", { headers: { "content-length": "5242881" } }));
  await expect(open()).rejects.toThrow("Response too large");
  expect(close).toHaveBeenCalledTimes(2);
  expect(sandbox.writeTextFile).not.toHaveBeenCalled();
});

test("HTTPS challenge retries keep the original scheme and non-OK text cannot support snippets", async () => {
  const { open, check, request } = await setup(https);
  request.mockResolvedValueOnce(new Response(null, { status: 403, headers: { "cf-mitigated": "challenge" } }))
    .mockResolvedValueOnce(new Response("Only error text.", { status: 403 }));
  expect(await open()).toMatchObject({ url: https, status: 403 });
  expect(request.mock.calls.map(([target]) => target.href)).toEqual([https, https]);
  expect(request.mock.calls[1][1].headers["User-Agent"]).toBe("eve");
  expect((await check("Only error text.")).ranked?.[0].hit.passage?.source).toEqual({ type: "agent" });
});

for (const format of ["text", "markdown"] as const) {
  test(`Eve reads NUL-padded HTML saved as ${format} with matching evidence`, async () => {
    const { open, request, sandbox, check } = await setup();
    const html = "<html><body><pre>Heading\n\0Rules and Regulations\n\0\0Federal Register\0\0\n</pre></body></html>";
    request.mockResolvedValueOnce(new Response(html, { headers: { "content-type": "text/html" } }));
    const page = await open(http, format);
    const [{ path, content }] = sandbox.writeTextFile.mock.calls[0]!;
    expect(page).toMatchObject({ filePath: path, content });
    expect(path.endsWith(format === "text" ? ".txt" : ".md")).toBe(true);
    const read = await executeReadFileOnSandbox({
      resolvePath: value => value,
      readBinaryFile: async () => new TextEncoder().encode(content),
    }, { filePath: path });
    expect(read.content).toContain("Federal Register");
    const line = content.split("\n").findIndex(row => row.includes("Federal Register")) + 1;
    expect((await check("Federal Register")).ranked?.[0].hit.passage?.source)
      .toEqual({ type: "web_fetch", startLine: line, endLine: line });
  });

  test(`web_fetch preserves mislabelled binary bytes instead of writing unreadable ${format}`, async () => {
    const { open, request, sandbox } = await setup();
    const bytes = new Uint8Array([80, 75, 3, 4, 0, 255]);
    request.mockResolvedValueOnce(new Response(bytes, { headers: { "content-type": "text/plain" } }));
    expect(await open(http, format)).toMatchObject({ filePath: expect.stringMatching(/\.bin$/), content: expect.stringContaining("read_document") });
    expect(sandbox.writeBinaryFile).toHaveBeenCalledWith({ path: expect.any(String), content: bytes });
    expect(sandbox.writeTextFile).not.toHaveBeenCalled();
  });
}

test("UTF-16 responses become readable text and binary errors do not become evidence", async () => {
  const { open, request, sandbox, check } = await setup();
  request.mockResolvedValueOnce(new Response(Buffer.from("\uFEFFCourt decision", "utf16le")))
    .mockResolvedValueOnce(new Response("Denied\0access", { status: 403 }));
  expect(await open()).toMatchObject({ content: "Court decision" });
  expect(sandbox.writeTextFile).toHaveBeenCalledWith({ path: expect.stringMatching(/\.txt$/), content: "Court decision" });
  expect(await open(http, "markdown")).toMatchObject({ content: expect.stringContaining("Denied access") });
  expect((await check("Denied access")).ranked?.[0].hit.passage?.source).toEqual({ type: "agent" });
});
