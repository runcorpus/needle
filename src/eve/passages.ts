import { createHash } from "node:crypto";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import type { SnippetSource } from "../lib/types";
import type { RankedResult } from "./results";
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
  directory: string, byUrl: RankedResult[], snippet: string, signal: AbortSignal,
): Promise<{ document: RankedResult; source: SnippetSource } | undefined> {
  // Different searches can expose different parts of one document. A URL
  // shared by two snapshots must not let their stored evidence mix.
  const documents = new Map<string, { document: RankedResult; metadata: string; body: Set<string> }>();
  for (const document of byUrl) {
    const { hit, snapshot } = document;
    let entry = documents.get(snapshot.id);
    if (!entry) {
      const metadata = Object.values(hit.meta).map(value =>
        typeof value === "string" ? value : JSON.stringify(value)).join("\n");
      entry = { document, metadata, body: new Set() };
      documents.set(snapshot.id, entry);
    }
    for (const passage of hit.snippets ?? []) {
      // Corpus joins distant excerpts with a gap. Only a contiguous quote is verbatim.
      for (const excerpt of passage.split(" … ")) {
        if (excerpt.includes(snippet)) return { document, source: { type: "body", snapshotId: snapshot.id } };
        entry.body.add(excerpt);
      }
    }
  }

  function support(page = "") {
    for (const { document, metadata, body } of documents.values()) {
      const evidence = metadata + "\n" + page;
      if (supportedTerms(snippet, evidence)) return { document, source: { type: "agent" as const } };
      if (body.size && supportedTerms(snippet, evidence + "\n" + [...body].join("\n"))) {
        return { document, source: { type: "agent" as const, bodySnapshotId: document.snapshot.id } };
      }
    }
  }

  let supported = support();
  const first = byUrl[0]!;
  for await (const text of fetchedPages(directory, first.hit.url, signal)) {
    const source = passageSource(text, snippet);
    if (source) return { document: first, source };
    supported ??= support(text);
  }
  return supported;
}
