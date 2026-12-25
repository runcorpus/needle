import { createHash } from "node:crypto";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import type { CorpusSearchHit, SnippetSource } from "../lib/types";
import { readRecords, writeRecord } from "./session-files";

interface FetchedFile {
  path: string;
  url: string;
  totalLines: number;
  digest: string;
}

function digest(content: string | Uint8Array) {
  return createHash("sha256").update(content).digest("hex");
}

export async function recordFetchedFile(directory: string, filePath: string, url: string, content: string | Uint8Array, totalLines = 0) {
  const hash = digest(content);
  // Structured replies are checked after the tool sandbox has closed.
  if (typeof content === "string") await writeRecord(join(directory, "passages"), hash, content);
  await writeRecord(join(directory, "fetched"), filePath, { path: filePath, url, totalLines, digest: hash });
}

export async function recordExtractedFile(directory: string, sourcePath: string, filePath: string, bytes: Uint8Array, text: string, totalLines: number) {
  const source = (await readRecords<FetchedFile>(join(directory, "fetched"))).find(({ path }) => path === sourcePath);
  if (source && digest(bytes) === source.digest) await recordFetchedFile(directory, filePath, source.url, text, totalLines);
}

async function* fetchedPages(
  directory: string, url: string, signal: AbortSignal,
) {
  for (const file of await readRecords<FetchedFile>(join(directory, "fetched"))) {
    if (file.url !== url || !file.totalLines) continue;
    const text: string = JSON.parse(await readFile(join(directory, "passages", file.digest + ".json"), { encoding: "utf8", signal }));
    if (digest(text) === file.digest) yield text;
  }
}

function passageSource(text: string, snippet: string): SnippetSource | undefined {
  const offset = text.indexOf(snippet);
  if (offset < 0) return;
  const startLine = text.slice(0, offset).split(/\r\n|\r|\n/).length;
  const endLine = startLine + snippet.trimEnd().split(/\r\n|\r|\n/).length - 1;
  return { type: "web_fetch", startLine, endLine };
}

// A lexical sanity check, not a factual verifier. Keep generated text distinct
// from exact passages, whose line ranges can be checked against the page.
function supportedTerms(snippet: string, evidence: string) {
  const tokens = (text: string) => text.toLowerCase().match(/\p{N}+(?:[.,]\p{N}+)*|\p{L}+/gu) ?? [];
  const available = new Set(tokens(evidence));
  const matched = new Set<string>();
  for (const token of tokens(snippet)) {
    if (/\p{N}/u.test(token)) {
      if (!available.has(token)) return false;
    } else if (token.length >= 3 && available.has(token)) {
      matched.add(token);
    }
  }
  return matched.size >= 2;
}

export async function findSnippetSource(
  directory: string,
  url: string, snippet: string, signal: AbortSignal,
  agentMetadata?: CorpusSearchHit["meta"],
): Promise<SnippetSource | undefined> {
  const metadata = agentMetadata && Object.values(agentMetadata).map(value =>
    typeof value === "string" ? value : JSON.stringify(value)).join("\n");
  let supported = !!metadata && supportedTerms(snippet, metadata);
  for await (const text of fetchedPages(directory, url, signal)) {
    const source = passageSource(text, snippet);
    if (source) return source;
    if (agentMetadata && !supported) supported = supportedTerms(snippet, metadata + "\n" + text);
  }
  if (supported) return { type: "agent" };
}
