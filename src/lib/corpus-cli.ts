import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CorpusSearchHit, CorpusSnapshotRef } from "./types";
import { SocketClient, type RequestOptions } from "./corpus-socket";

class RequestQueue {
  private readonly waiting = new Set<() => void>();

  constructor(private available: number) {}

  async run<T>(signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
    signal?.throwIfAborted();
    if (this.available > 0) {
      this.available--;
    } else {
      await new Promise<void>((resolve, reject) => {
        const admit = () => {
          signal?.removeEventListener("abort", cancel);
          resolve();
        };
        const cancel = () => {
          this.waiting.delete(admit);
          reject(signal?.reason);
        };
        this.waiting.add(admit);
        signal?.addEventListener("abort", cancel, { once: true });
      });
    }
    try {
      // Cancellation can race with a slot being handed to this waiter.
      signal?.throwIfAborted();
      return await work();
    } finally {
      const next = this.waiting.values().next().value;
      if (next) {
        this.waiting.delete(next);
        next();
      } else {
        this.available++;
      }
    }
  }
}

// All questions and delegates in the Eve host share the same daemon. Each
// add job spans multiple requests, each of which also needs a data reader.
const readers = new RequestQueue(8);
const attachments = new RequestQueue(2);

function resolveCorpusBin(): string {
  if (process.env.CORPUS_BIN) return process.env.CORPUS_BIN;
  const homeBin = join(homedir(), ".corpus", "bin", "corpus");
  if (existsSync(homeBin)) return homeBin;
  return "corpus";
}

interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface SearchOptions extends RequestOptions {
  snippets?: boolean;
}

export interface CorpusSearchResult {
  hits: CorpusSearchHit[];
  snippetsUnavailable?: true;
}

/**
 * Uses standard Node.js `child_process.spawn` so CorpusClient works identically
 * under both Bun scripts and Node.js >= 24 (required by Eve 1.0.0).
 */
function execCorpus(args: string[]): Promise<ExecResult> {
  const bin = resolveCorpusBin();
  return new Promise((resolvePromise, reject) => {
    const child = spawn(bin, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        PATH: `${join(homedir(), ".corpus", "bin")}:${process.env.PATH ?? ""}`,
      },
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      resolvePromise({
        exitCode: code ?? 1,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });
  });
}

export class CorpusClient {
  private readonly registry: string;
  private readonly attachedCache = new Map<string, CorpusSnapshotRef>();
  private readonly attachingCache = new Map<string, Promise<CorpusSnapshotRef>>();
  private readonly socket = new SocketClient();

  constructor(registry = "https://library.runcorpus.com", indexSnapshot?: CorpusSnapshotRef) {
    this.registry = registry.replace(/\/+$/, "");
    if (indexSnapshot) {
      this.attachedCache.set(indexSnapshot.ref, indexSnapshot);
      this.attachedCache.set(indexSnapshot.id, indexSnapshot);
    }
  }

  async ensureDaemonStarted(): Promise<string> {
    const version = await execCorpus(["--version"]);
    const cli = version.stdout.trim();
    if (version.exitCode !== 0 || !/^corpus 1\./.test(cli)) {
      throw new Error(`NEEDLE requires Corpus V1 (found ${cli || version.stderr.trim()}). Set CORPUS_BIN to the Corpus V1 executable.`);
    }
    const status = () => this.socket.request("POST", "/v1/daemon/status", {}) as Promise<{ version: string }>;
    const daemon = await status().catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" && error.code !== "ECONNREFUSED") throw error;
      const start = await execCorpus(["daemon", "start"]);
      if (start.exitCode !== 0) {
        throw new Error(`corpus daemon start failed: ${start.stderr.trim() || start.stdout.trim()}`);
      }
      return status();
    });
    if (cli !== `corpus ${daemon.version}`) {
      throw new Error(`Expected a daemon matching ${cli}, got ${daemon.version}. Check CORPUS_HOME.`);
    }
    return cli;
  }

  private async readRegistry(url: string, options?: RequestOptions) {
    const socket = process.env.NEEDLE_REGISTRY_SOCKET;
    const headers: Record<string, string> = { "User-Agent": "runcorpus-needle/0.1", ...options?.traceContext };
    if (socket) {
      if (this.registry !== "https://library.runcorpus.com" || new URL(url).origin !== this.registry) {
        throw new Error("Refusing to send Library credentials to another registry.");
      }
      const { token } = await new SocketClient(socket).request("POST", "/token", {}, options) as { token: string };
      headers.authorization = `Bearer ${token}`;
    }
    const res = await fetch(url, {
      headers,
      redirect: "error",
      signal: options?.signal,
    });
    if (!res.ok) throw new Error(`Failed to read ${url} (${res.status})`);
    return res;
  }

  private async resolveTag(slug: string, options?: RequestOptions): Promise<string> {
    // Match the V1 index's default for collections published with a single named tag.
    let last = "";
    do {
      const query = new URLSearchParams({ n: "100", ...(last && { last }) });
      const res = await this.readRegistry(`${this.registry}/v1/${slug}/tags?${query}`, options);
      const { tags } = await res.json() as { tags: string[] };
      if (tags.includes("latest")) return `${slug}:latest`;
      if (!res.headers.get("link")?.includes('rel="next"')) {
        if (!last && tags.length === 1) return `${slug}:${tags[0]}`;
        break;
      }
      const next = tags.at(-1);
      if (!next || next <= last) throw new Error(`Invalid tag cursor for ${slug}`);
      last = next;
    } while (true);
    throw new Error(`No unambiguous published tag for ${slug}`);
  }

  private read(path: "/v1/corpus/add" | "/v1/corpus/search", body: unknown, options?: RequestOptions) {
    return readers.run(options?.signal, () => this.socket.request("POST", path, body, options));
  }

  private async add(ref: string, options?: RequestOptions, sha256?: string): Promise<string> {
    let body: object = { ref, registry: this.registry, ...(sha256 && { sha256 }) };
    // A continuation advances one phase. The same cursor is reused across phases.
    for (let step = 0; step < 8; step++) {
      const result = await this.read("/v1/corpus/add", body, options) as {
        cursor: string; done: boolean; sha256: string | null;
      };
      if (result.done) {
        if (!result.sha256 || !/^[a-f0-9]{64}$/.test(result.sha256) || (sha256 && result.sha256 !== sha256)) {
          throw new Error(`Invalid or mismatched snapshot for ${ref}`);
        }
        return result.sha256;
      }
      if (!result.cursor) break;
      body = { cursor: result.cursor };
    }
    throw new Error(`Incomplete V1 attachment for ${ref}`);
  }

  private async attach(key: string, load: () => Promise<CorpusSnapshotRef>): Promise<CorpusSnapshotRef> {
    const cached = this.attachedCache.get(key);
    if (cached) return cached;
    const pending = this.attachingCache.get(key);
    if (pending) return pending;
    const promise = load();
    this.attachingCache.set(key, promise);
    try {
      const snapshot = await promise;
      this.attachedCache.set(key, snapshot);
      this.attachedCache.set(snapshot.ref, snapshot);
      this.attachedCache.set(snapshot.id, snapshot);
      return snapshot;
    } finally {
      this.attachingCache.delete(key);
    }
  }

  attachAndInfo(ref: string, options?: RequestOptions): Promise<CorpusSnapshotRef> {
    if (!ref.includes(":")) {
      return this.attach(ref, async () => {
        // Release the slot before joining or starting the qualified attachment.
        const qualified = await attachments.run(options?.signal, () => this.resolveTag(ref, options));
        return this.attachAndInfo(qualified, options);
      });
    }
    return this.attach(ref, () => attachments.run(options?.signal, async () => {
      const id = await this.add(ref, options);
      const [slug, tag] = ref.split(":");
      const uri = `${this.registry}/v1/${slug}/manifests/${id}`;
      // Read labels from the immutable manifest, even if the local tag has moved.
      const response = await this.readRegistry(uri, options);
      const manifest = await response.json() as { labels?: Record<string, string> };
      return { ref, tag, id, uri, documents: null, labels: manifest.labels ?? {} };
    }));
  }

  attachPinned(snapshot: CorpusSnapshotRef, options?: RequestOptions): Promise<CorpusSnapshotRef> {
    return this.attach(snapshot.id, () => attachments.run(options?.signal, async () => {
      await this.add(snapshot.ref, options, snapshot.id);
      return snapshot;
    }));
  }

  async search(ref: string, q: string, k = 5, options?: SearchOptions): Promise<CorpusSearchResult> {
    const request = { ref, q, k, meta: true, ...(options?.snippets && { snippets: true }) };
    const { hits, warnings } = await this.read("/v1/corpus/search", request, options) as {
      hits: Array<{ url: string; score: number; meta?: Record<string, unknown>; snippets?: string[] }>;
      warnings?: Array<{ type: string }>;
    };
    return {
      ...(warnings?.some(w => w.type === "snippets_unavailable") && { snippetsUnavailable: true }),
      hits: hits.map(({ url, score, meta, snippets }) => ({
        url, score,
        ...(snippets && { snippets }),
        meta: {
          ...meta,
          title: typeof meta?.title === "string" ? meta.title : url,
          description: typeof meta?.description === "string" ? meta.description : "",
        },
      })),
    };
  }
}
