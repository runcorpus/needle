import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable, Writable } from "node:stream";
import {
  defineSandboxProvider,
  SANDBOX_AGENT_ENV,
  SandboxSessionGoneError,
  type SandboxConnection,
  type SandboxProviderDefinition,
  type SandboxSessionContext,
} from "eve/sandbox/provider";

const MAX_FILE_BYTES = 16 * 1024 * 1024;
const baseEnv = { ...SANDBOX_AGENT_ENV, HOME: "/workspace", PATH: "/usr/bin:/bin", LANG: "C.UTF-8" };
const launcherEnv = { PATH: "/usr/bin:/bin", NODE_ENV: "production" as const };

// The two bind sources are provider-owned directories. Never resolve an agent's
// path on the host, even for read_file, web_fetch or a redirected file write.
function argumentsFor(root: string, cwd: string, env: Readonly<Record<string, string>>, argv: string[]) {
  return [
    "--unshare-all", "--unshare-user", "--disable-userns", "--cap-drop", "ALL",
    "--die-with-parent", "--new-session", "--hostname", "needle", "--clearenv",
    "--ro-bind", "/usr/bin", "/usr/bin", "--ro-bind", "/usr/lib", "/usr/lib",
    "--ro-bind-try", "/usr/lib64", "/usr/lib64",
    "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
    "--dev", "/dev", "--proc", "/proc",
    "--bind", join(root, "workspace"), "/workspace", "--bind", join(root, "tmp"), "/tmp",
    "--remount-ro", "/", "--chdir", cwd,
    ...Object.entries({ ...baseEnv, ...env }).flatMap(([key, value]) => ["--setenv", key, value]),
    "--", "/usr/bin/prlimit", "--core=0", "--cpu=120", "--nofile=256", `--fsize=${MAX_FILE_BYTES}`, "--",
    ...argv,
  ];
}

async function createRoot(directory: string) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(directory, "new-"));
  await mkdir(join(root, "workspace"));
  await mkdir(join(root, "tmp"));
  return root;
}

// Trusted file helpers use positional arguments, with binary payloads on stdin.
// No file contents or agent-supplied paths become shell source.
function helper(root: string, script: string, args: string[], signal?: AbortSignal, input?: Uint8Array) {
  signal?.throwIfAborted();
  const argv = argumentsFor(root, "/workspace", {}, ["/bin/bash", "-ec", script, "needle", ...args]);
  return new Promise<Buffer>((resolve, reject) => {
    const child = execFile("/usr/bin/bwrap", argv, {
      encoding: "buffer", env: launcherEnv, timeout: 10_000, killSignal: "SIGKILL",
      signal, maxBuffer: MAX_FILE_BYTES,
    }, (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin?.on("error", reject).end(input);
  });
}

export async function checkBubblewrap() {
  if (process.platform !== "linux") throw new Error("The NEEDLE Bubblewrap sandbox requires Linux.");
  const root = await createRoot(tmpdir());
  try {
    await helper(root, 'rg --version && grep --version && realpath -e /workspace', []);
  } catch (cause) {
    throw new Error("Cannot start the NEEDLE Bubblewrap sandbox. Check bwrap, ripgrep, and permission to create user and network namespaces.", { cause });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function connect(root: string): SandboxConnection {
  const running = new Set<() => Promise<void>>();
  const stop = async () => { await Promise.all([...running].map(kill => kill())); };
  return {
    async spawn({ command, workingDirectory, env, signal, stdin }) {
      signal?.throwIfAborted();
      const argv = argumentsFor(root, workingDirectory, env, ["/bin/bash", "--noprofile", "--norc", "-lc", command]);
      const child = spawn("/usr/bin/bwrap", argv, { env: launcherEnv, stdio: "pipe" });
      // A fresh PID namespace and --die-with-parent tie descendants to bwrap.
      const done = new Promise<{ exitCode: number }>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", code => resolve({ exitCode: code ?? 137 }));
      });
      const kill = async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await done;
      };
      const abort = () => { void kill().catch(() => {}); };
      running.add(kill);
      signal?.addEventListener("abort", abort, { once: true });
      const cleanup = () => {
        signal?.removeEventListener("abort", abort);
        running.delete(kill);
      };
      void done.then(cleanup, cleanup);
      if (!stdin) child.stdin.end();
      return {
        pid: child.pid,
        ...(stdin ? { stdin: Writable.toWeb(child.stdin) as WritableStream<Uint8Array> } : {}),
        stdout: Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
        stderr: Readable.toWeb(child.stderr) as unknown as ReadableStream<Uint8Array>,
        wait: () => done,
        kill,
      };
    },
    async readFile({ path, signal }) {
      try {
        return await helper(root, '[ -e "$1" ] || exit 44; [ -f "$1" ]; exec cat -- "$1"', [path], signal);
      } catch (error) {
        if ((error as { code?: number }).code === 44) return null;
        throw error;
      }
    },
    async writeFiles({ files, signal }) {
      for (const { path, content } of files) {
        await helper(root, 'mkdir -p -- "$(dirname -- "$1")"; exec cat > "$1"', [path], signal, content);
      }
    },
    async removePath({ path, force, recursive, signal }) {
      const flags = [...(force ? ["-f"] : []), ...(recursive ? ["-r"] : [])];
      await helper(root, 'exec rm "$@"', [...flags, "--", path], signal);
    },
    stop,
    close: stop,
  };
}

function sessionDirectory(ctx: SandboxSessionContext) {
  const key = createHash("sha256").update(ctx.session.id).digest("hex");
  return join(ctx.storagePath, "bwrap", key);
}

// Publish only complete directories, including when two callers start the same
// session concurrently. A prepared template is never shared as writable state.
async function createOnce(path: string, seed: (root: string) => Promise<void>) {
  const root = await createRoot(dirname(path));
  try {
    await seed(root);
    try {
      await rename(root, path);
    } catch (error) {
      if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export const bubblewrapProvider = {
  name: "needle-bwrap",
  environment() {
    return {
      async prepare(ctx) {
        const template = join(ctx.storagePath, "bwrap", "template-" + ctx.templateKey({ version: 1 }));
        await createOnce(template, async root => {
          const connection = connect(root);
          try {
            await ctx.populate(connection);
          } finally {
            await connection.stop();
          }
        });
        return { template };
      },
      async start(ctx, _options, { template }) {
        const root = sessionDirectory(ctx);
        await createOnce(root, dir => cp(template, dir, { recursive: true, verbatimSymlinks: true }));
        return { connection: connect(root), state: { version: 1 } };
      },
      async resume(ctx) {
        const root = sessionDirectory(ctx);
        if (!await stat(root).catch(error => {
          if (error.code === "ENOENT") return null;
          throw error;
        })) throw new SandboxSessionGoneError("Bubblewrap session has ended.");
        return connect(root);
      },
      async onSessionEnd(ctx) {
        await rm(sessionDirectory(ctx), { recursive: true, force: true });
      },
    };
  },
} satisfies SandboxProviderDefinition<{}, undefined, { template: string }, { version: number }, {}>;

export const BubblewrapSandbox = defineSandboxProvider(bubblewrapProvider);
