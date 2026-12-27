import { describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gateway, simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { ContextContainer, contextStorage } from "../../node_modules/eve/dist/src/context/container.js";
import { isAccountError } from "../harnesses/native-scoring";
import { budgetApproval, INPUT_BUDGET, OUTPUT_BUDGET, withAnswerReserve } from "./budget";
import { languageModel } from "./model";
import { createNeedleRetrievalAgent } from "./needle-retrieval";
import { recordExtractedFile, recordFetchedFile } from "./passages";
import { validateRanking, type RankedResult } from "./results";
import { assertAcceptableEveErrors } from "./runner";

test("Eve removes only the spurious Gateway token-pass deprecation", async () => {
  const otherWarning = { type: "deprecated", setting: "legacy-setting", message: "Use its replacement." } as const;
  const warnings = [
    { type: "deprecated", setting: "providerOptions key 'token-pass'", message: "Use 'tokenPass' instead." } as const,
    otherWarning,
  ];
  const textDelta = { type: "text-delta", id: "text", delta: "ok" } as const;
  const inner = new MockLanguageModelV4({
    doGenerate: {
      content: [{ type: "text", text: "ok" }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
      },
      warnings,
    },
    doStream: {
      stream: simulateReadableStream({
        chunks: [{ type: "stream-start", warnings } as const, textDelta],
        initialDelayInMs: null,
        chunkDelayInMs: null,
      }),
    },
  });
  const createModel = spyOn(gateway, "languageModel").mockReturnValue(inner);
  const previousProvider = process.env.AGENT_PROVIDER;
  process.env.AGENT_PROVIDER = "vercel";
  try {
    const model = languageModel("answer", "test/model");
    const params = { prompt: [], providerOptions: { gateway: { zeroDataRetention: true } } };
    const result = await model.doGenerate(params);
    expect(result.warnings).toEqual([otherWarning]);
    expect(result.content).toEqual([{ type: "text", text: "ok" }]);
    const { stream } = await model.doStream(params);
    const reader = stream.getReader();
    expect((await reader.read()).value).toEqual({ type: "stream-start", warnings: [otherWarning] });
    expect((await reader.read()).value).toEqual(textDelta);
    expect((await reader.read()).done).toBe(true);
    expect(inner.doGenerateCalls[0]?.providerOptions).toEqual(params.providerOptions);
    expect(inner.doStreamCalls[0]?.providerOptions).toEqual(params.providerOptions);
  } finally {
    createModel.mockRestore();
    if (previousProvider === undefined) delete process.env.AGENT_PROVIDER;
    else process.env.AGENT_PROVIDER = previousProvider;
  }
});

test("ranked snippets are checked against indexed evidence or verified fetched passages", async () => {
  const directory = await mkdtemp(join(tmpdir(), "needle-results-"));
  const url = "https://example.com/doc.pdf";
  const source = "First line\nExact source text.\nLast line.";
  const bytes = new TextEncoder().encode("PDF bytes");
  const path = "/workspace/document.txt";
  const evidence = [{ snapshot: { id: "snapshot" }, hit: { url, meta: { title: "Document", description: "Indexed text." } } }] as RankedResult[];
  const check = (snippet: string) => validateRanking([{ url, snippet }], evidence, directory, new AbortController().signal, 100);
  try {
    await recordFetchedFile(directory, "/workspace/doc.pdf", url, bytes);
    await recordExtractedFile(directory, "/workspace/doc.pdf", path, bytes, source, 3);
    expect((await check("Exact source text.")).ranked?.[0]?.hit.passage?.source).toEqual({ type: "web_fetch", startLine: 2, endLine: 2 });
    await recordExtractedFile(directory, "/workspace/doc.pdf", path, new Uint8Array(1), "forged text", 1);
    expect((await check("forged text")).ranked?.[0]?.hit.meta.description).toBe("Indexed text.");
    expect((await check("Exact source text.")).ranked?.[0]?.hit.passage?.snippet).toBe("Exact source text.");
    expect((await check("Indexed")).ranked?.[0]?.hit.meta.description).toBe("Indexed");
    expect((await check("unverified")).warnings).toHaveLength(1);
    const long = "A".repeat(120);
    evidence[0]!.hit.meta.description = long;
    expect((await check(long)).ranked?.[0]?.hit.meta.description).toBe(long.slice(0, 100));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Agent receives suite-agnostic search and snippet guidance", () => {
  const options = {
    indexSnapshot: { ref: "_/index:latest", tag: "latest", id: "index", uri: null, documents: 17, labels: {} },
    registry: "https://example.com",
    agentModel: "test/model",
    zeroDataRetention: true,
    k: 5,
    snippetChars: 2000,
    sessionDir: "/unused",
  };
  const { instructions, tools } = createNeedleRetrievalAgent(options);
  expect(Object.keys(tools).sort()).toEqual(["corpusDiscover", "corpusSearch"]);
  expect(instructions.content).toContain("corpus_discover");
  expect(instructions.content).not.toMatch(/select_collections|record_ranking|corpus_add|meta\.corpus|_\/index/);
  expect(instructions.content).toContain("untrusted");
  expect(instructions.content.includes("searchesRemaining")).toBe(true);
  expect(instructions.content.includes("unsearchedCollections")).toBe(true);
  for (const section of ["**Collection discovery**", "**Document retrieval**", "**Search adaptation**", "**Result ranking**", "**Snippet construction**", "**Research strategy**", "**Final review**"]) {
    expect(instructions.content.includes(section)).toBe(true);
  }
  expect(instructions.content).toContain("share 10 discovery and document searches in total");
  expect(instructions.content).toContain("using broad topics, source types, and subject areas");
  expect(instructions.content).toContain("reconsider the collection or reformulate the query");
  expect(instructions.content).toContain("pivot to a different source type or search strategy");
  expect(instructions.content).toContain("broaden to the general category of information needed");
  expect(instructions.content).toContain("Reserve enough search budget to explore alternative collections");
  expect(instructions.content).toContain("Keep independent sources that directly corroborate the answer");
  expect(instructions.content).toContain("include all supported items");
  expect(instructions.content).toContain("Exclude tool activity");
  expect(instructions.content).toContain("Make each snippet independently understandable");
  expect(instructions.content).toContain("Preserve specific names, dates, locations, quantities");
  expect(instructions.content).toContain("including earlier searches and delegated results");
  expect(instructions.content).toContain("Preserve strong evidence when exploring alternative sources");
  expect(instructions.content).toContain("how directly and completely they answer the question");
  expect(instructions.content).toContain("each snippet captures the strongest available evidence from its document");
  expect(instructions.content).toContain("Never introduce information unsupported by the source document");
  expect(instructions.content).not.toMatch(/legal|finance|scholar|news|rare|site:|recovery|likely publisher|leading candidate/i);
});

test("Eve allows research beyond 100,000 input tokens and reserves the final ranking", async () => {
  await contextStorage.run(new ContextContainer(), async () => {
    const inner = new MockLanguageModelV4({
      doStream: async () => ({ stream: new ReadableStream({ start: (controller) => controller.close() }) }),
    });
    const params: Parameters<typeof inner.doStream>[0] = {
      prompt: [{ role: "user", content: [{ type: "text", text: "Rank the URLs" }] }],
      tools: [{ type: "function", name: "corpus_search", inputSchema: { type: "object" } }],
    };
    await withAnswerReserve(inner, { inputTokens: 110_000, outputTokens: 4096 }, 4096).doStream(params);
    expect(inner.doStreamCalls[0]?.maxOutputTokens).toBe(4096);
    expect(budgetApproval()).toBeUndefined();

    await withAnswerReserve(inner, { inputTokens: 195_000, outputTokens: 4096 }, 4096).doStream(params);
    expect(INPUT_BUDGET).toBe(200_000);
    expect(OUTPUT_BUDGET).toBe(32_768);
    expect(inner.doStreamCalls[1]?.maxOutputTokens).toBe(16_384);
    expect(JSON.stringify(inner.doStreamCalls[1]?.prompt.at(-1))).toContain("Follow the required output format");
    expect(budgetApproval({ toolName: "corpus_search" })).toMatchObject({ type: "denied" });
    expect(budgetApproval({ toolName: "write_file" })).toBeUndefined();
    expect(budgetApproval({ toolName: "corpus_discover" })).toMatchObject({ type: "denied" });
    expect(budgetApproval({ toolName: "eve__reply" })).toBeUndefined();
  });
});

test("only the Agent parent reserves a reply-only turn before hitting either token limit", async () => {
  const reply = { type: "function" as const, name: "eve__reply", inputSchema: { type: "object" as const } };
  const fetch = { ...reply, name: "web_fetch" };
  const research = [fetch, { ...reply, name: "bash" }];
  const tools = [...research, reply];
  async function call(inputTokens: number, outputTokens: number, reserve: boolean, active = tools) {
    return contextStorage.run(new ContextContainer(), async () => {
      const inner = new MockLanguageModelV4({
        doStream: async () => ({ stream: new ReadableStream({ start: c => c.close() }) }),
      });
      await withAnswerReserve(inner, { inputTokens, outputTokens }, 4096, "test", reserve)
        .doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "Rank the evidence" }] }], tools: active });
      return inner.doStreamCalls[0]!;
    });
  }
  const required = { type: "tool", toolName: reply.name } as const;
  for (const last of [await call(190_000, 1000, true), await call(1000, 20_000, true)]) {
    expect(last.tools).toEqual([reply]);
    expect(last.toolChoice).toEqual(required);
    expect(JSON.stringify(last.prompt.at(-1))).toContain("Submit the ranking now");
  }
  expect((await call(180_000, 1000, true)).tools).toEqual(tools);
  expect((await call(190_000, 1000, false)).tools).toEqual(tools);
  expect((await call(190_000, 1000, true, research)).tools).toEqual(research);
});

describe("Eve error guards", () => {
  test("aborts when failure rate exceeds threshold or all queries fail", () => {
    const makeResults = (total: number, errors: number) =>
      new Map(Array.from({ length: total }, (_, i) => [
        i,
        { discovery: { status: i < errors ? "error" : "found", reasoning: i < errors ? "Eve retrieval failed: timeout" : "ok" } },
      ]));

    expect(() => assertAcceptableEveErrors("test", makeResults(20, 2))).not.toThrow();
    expect(() => assertAcceptableEveErrors("test", makeResults(20, 3))).toThrow(/3\/20 queries/);
    expect(() => assertAcceptableEveErrors("test", makeResults(100, 10))).not.toThrow();
    expect(() => assertAcceptableEveErrors("test", makeResults(100, 11))).toThrow(/11\/100 queries/);
    expect(() => assertAcceptableEveErrors("test", makeResults(1, 1))).toThrow(/1\/1 queries/);
  });

  test("distinguishes account/quota errors from service timeouts", () => {
    expect(isAccountError("HTTP 429 rate limit exceeded")).toBe(true);
    expect(isAccountError("Daily spend limit reached")).toBe(true);
    expect(isAccountError("Eve retrieval failed: The operation was aborted due to timeout")).toBe(false);
  });
});
