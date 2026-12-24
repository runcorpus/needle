import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CorpusSearchHit, CorpusSnapshotRef, DiscoveryIndexHit } from "./types";
import { SocketClient, type RequestOptions } from "./corpus-socket";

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

  private async add(ref: string, options?: RequestOptions, sha256?: string): Promise<string> {
    let body: object = { ref, registry: this.registry, ...(sha256 && { sha256 }) };
    // A continuation advances one phase. The same cursor is reused across phases.
    for (let step = 0; step < 8; step++) {
      const result = await this.socket.request("POST", "/v1/corpus/add", body, options) as {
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
    return this.attach(ref, async () => {
      if (!ref.includes(":")) {
        const qualified = await this.resolveTag(ref, options);
        return this.attachAndInfo(qualified, options);
      }
      const id = await this.add(ref, options);
      const [slug, tag] = ref.split(":");
      const uri = `${this.registry}/v1/${slug}/manifests/${id}`;
      // Read labels from the immutable manifest, even if the local tag has moved.
      const response = await this.readRegistry(uri, options);
      const manifest = await response.json() as { labels?: Record<string, string> };
      return { ref, tag, id, uri, documents: null, labels: manifest.labels ?? {} };
    });
  }

  attachPinned(snapshot: CorpusSnapshotRef, options?: RequestOptions): Promise<CorpusSnapshotRef> {
    return this.attach(snapshot.id, async () => {
      await this.add(snapshot.ref, options, snapshot.id);
      return snapshot;
    });
  }

  async search(ref: string, q: string, k = 5, options?: RequestOptions): Promise<CorpusSearchHit[]> {
    const { hits } = await this.socket.request("POST", "/v1/corpus/search", { ref, q, k, meta: true }, options) as {
      hits: Array<{ url: string; score: number; meta?: Record<string, unknown> }>;
    };
    return hits.map(({ url, score, meta }) => ({
      url, score,
      meta: {
        ...meta,
        title: typeof meta?.title === "string" ? meta.title : url,
        description: typeof meta?.description === "string" ? meta.description : "",
      },
    }));
  }

  async searchIndex(indexRef: string, query: string, k = 5): Promise<DiscoveryIndexHit[]> {
    const hits = await this.search(indexRef, query, k);
    return hits
      .map((hit) => {
        const corpusMeta =
          typeof hit.meta.corpus === "string"
            ? hit.meta.corpus
            : hit.url.replace(/^https?:\/\/[^/]+\/v1\//, "").replace(/\/+$/, "");
        return {
          corpus: corpusMeta,
          title: hit.meta.title ?? corpusMeta,
          description: hit.meta.description ?? "",
          score: hit.score,
        };
      })
      .filter((h) => Boolean(h.corpus) && h.corpus !== "_/index");
  }
}
