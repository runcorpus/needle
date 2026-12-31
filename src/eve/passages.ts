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

export async function findSnippetSource(
  directory: string, byUrl: RankedResult[], snippet: string, signal: AbortSignal,
): Promise<{ document: RankedResult; source: SnippetSource } | undefined> {
  for (const document of byUrl) {
    for (const passage of document.hit.snippets ?? []) {
      // Distant excerpts joined by Corpus are not one continuous quotation.
      if (passage.split(" … ").some(excerpt => excerpt.includes(snippet))) {
        return { document, source: { type: "body", snapshotId: document.snapshot.id } };
      }
    }
  }
  const first = byUrl[0]!;
  for await (const text of fetchedPages(directory, first.hit.url, signal)) {
    const source = passageSource(text, snippet);
    if (source) return { document: first, source };
  }
}
