import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/lib/refresh-plan";

const library = "https://library.runcorpus.com";

// Only the wrapper and the daemon need the refresh credential. The Bun and
// Node workers share short-lived public-read tokens through a private socket.
export async function withRegistry<T>(credential: string | undefined, run: (socket: string) => Promise<T>): Promise<T> {
  if (!credential?.trim()) throw new Error("Set the CORPUS_CREDENTIAL Actions secret to a public-read-only token.");

  async function auth(endpoint: "login" | "token") {
    const response = await fetch(`https://login.runcorpus.com/v1/auth/${endpoint}`, {
      method: "POST",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      body: JSON.stringify(endpoint === "login" ? {} : { resource: library, tier: "authenticated" }),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      throw new Error(`Corpus ${endpoint} failed (HTTP ${response.status}). Check CORPUS_CREDENTIAL for expiry or revocation.`);
    }
    return response.json();
  }

  const account = await auth("login") as { authenticated: boolean; grants: unknown[] };
  if (!account.authenticated || !Array.isArray(account.grants) || account.grants.length !== 0) {
    throw new Error("CORPUS_CREDENTIAL must be public-read-only with no publishing grants.");
  }

  async function exchange() {
    const start = Date.now();
    const { token, expires_in } = await auth("token") as { token: string; expires_in: number };
    if (!token || !Number.isInteger(expires_in) || expires_in <= 30 || expires_in > 300) {
      throw new Error("Invalid Library token response.");
    }
    console.log("[registry] Obtained a short-lived authenticated public-read token.");
    return { token, renewAt: start + (expires_in - 30) * 1000 };
  }

  let current = await exchange();
  let pending: ReturnType<typeof exchange> | undefined;
  let failure: Error | undefined;
  const dir = await mkdtemp(join(tmpdir(), "needle-"));
  const socket = join(dir, "auth.sock");
  let reads = 0;
  try {
    const server = Bun.serve({
      unix: socket,
      async fetch(request) {
        if (request.method !== "POST" || new URL(request.url).pathname !== "/token") return new Response(null, { status: 404 });
        try {
          if (Date.now() >= current.renewAt) {
            pending ??= exchange().finally(() => { pending = undefined; });
            current = await pending;
          }
          reads++;
          return Response.json({ token: current.token });
        } catch {
          failure = new Error("Library token renewal failed. Check CORPUS_CREDENTIAL for expiry or revocation.");
          return new Response(failure.message, { status: 503 });
        }
      },
    });
    try {
      const result = await run(socket);
      if (failure) throw failure;
      return result;
    } finally {
      await server.stop(true);
      console.log(`[registry] Supplied credentials for ${reads} direct Library reads.`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  if (process.env.CORPUS_REGISTRY !== library || (await loadConfig()).corpusRegistry !== library) {
    throw new Error("Needle and the daemon must use the Library registry.");
  }
  const credential = process.env.CORPUS_CREDENTIAL;
  delete process.env.CORPUS_CREDENTIAL;
  process.exitCode = await withRegistry(credential, async (socket) => {
    const child = Bun.spawn([process.execPath, ...process.argv.slice(2)], {
      env: { ...process.env, NEEDLE_REGISTRY_SOCKET: socket },
      stdout: "inherit",
      stderr: "inherit",
    });
    return child.exited;
  });
}
