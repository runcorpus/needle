// Run with Node 24 on a Linux host that supports unprivileged Bubblewrap.
// No provider credentials, benchmark data, or network requests are needed.
import assert from "node:assert/strict";
import { mkdtemp, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { SandboxSessionGoneError } from "eve/sandbox/provider";
import { BubblewrapSandbox, bubblewrapProvider, checkBubblewrap } from "../src/eve/bubblewrap.ts";
import { runSandboxCommand } from "../src/eve/bash.ts";

const bytes = value => new TextEncoder().encode(value);
const text = value => new TextDecoder().decode(value);
const command = (connection, command, timeout = 10) => runSandboxCommand(
  async () => connection, { command, workingDirectory: "/workspace" }, timeout,
);

test("Bubblewrap runs native Eve tools with isolated persistent sessions", async t => {
  await checkBubblewrap();
  assert.equal(BubblewrapSandbox.environment().provider, "needle-bwrap");
  const storagePath = await mkdtemp(join(tmpdir(), "needle-bwrap-test-"));
  const ctx = { storagePath, session: { id: "one" } };
  const other = { storagePath, session: { id: "two" } };
  const provider = bubblewrapProvider.environment();
  t.after(() => rm(storagePath, { recursive: true, force: true }));
  const artifact = await provider.prepare({
    storagePath,
    templateKey: () => "seed",
    populate: c => c.writeFiles({ files: [{ path: "/workspace/seed", content: bytes("seed") }] }),
  });
  const { connection, state } = await provider.start(ctx, undefined, artifact);
  t.after(() => connection.close());

  await t.test("native search, working directory, and binary file operations", async () => {
    const path = "/workspace/docs/file ' $(touch unexpected)";
    const payload = Uint8Array.of(0, 255, 10, 7);
    await connection.writeFiles({ files: [
      { path, content: payload },
      { path: "/workspace/docs/data", content: bytes("Heading\nA matching line\nTail\n") },
    ] });
    assert.deepEqual([...await connection.readFile({ path })], [...payload]);
    assert.equal(await connection.readFile({ path: "/workspace/unexpected" }), null);
    const search = await runSandboxCommand(async () => connection, {
      command: "grep -F Heading data && rg -F -C1 matching data",
      workingDirectory: "/workspace/docs",
    }, 10);
    assert.equal(search.exitCode, 0, search.stderr);
    assert.equal(search.stdout, "Heading\nHeading\nA matching line\nTail\n");
    await connection.removePath({ path });
    assert.equal(await connection.readFile({ path }), null);
    await assert.rejects(connection.readFile({ path: "/workspace/docs" }));
  });

  await t.test("stdin and command output use Eve's streams and limits", async () => {
    const proc = await connection.spawn({
      command: "cat > stdin", stdin: true, env: {}, workingDirectory: "/workspace",
    });
    const writer = proc.stdin.getWriter();
    await writer.write(bytes("through a pipe"));
    await writer.close();
    assert.equal((await proc.wait()).exitCode, 0);
    assert.equal(text(await connection.readFile({ path: "/workspace/stdin" })), "through a pipe");
    const result = await command(connection, "head -c 30000 /dev/zero");
    assert.equal(result.truncated, true);
    assert.equal(result.stdout.length, 16 * 1024);
  });

  await t.test("the host environment, host files, and network namespace stay outside", async t => {
    const sentinel = join(storagePath, "host-only");
    await writeFile(sentinel, "private");
    process.env.NEEDLE_BWRAP_SENTINEL = "host-only";
    t.after(() => { delete process.env.NEEDLE_BWRAP_SENTINEL; });
    const result = await command(connection, 'test -z "$NEEDLE_BWRAP_SENTINEL" && test "$AI_AGENT" = eve && readlink /proc/self/ns/net');
    assert.equal(result.exitCode, 0, result.stderr);
    assert.notEqual(result.stdout.trim(), await readlink("/proc/self/ns/net"));
    const linked = await runSandboxCommand(async () => connection, {
      command: 'ln -s "$TARGET" /workspace/link', workingDirectory: "/workspace", env: { TARGET: sentinel },
    }, 10);
    assert.equal(linked.exitCode, 0, linked.stderr);
    assert.equal(await connection.readFile({ path: "/workspace/link" }), null);
    await assert.rejects(connection.writeFiles({ files: [{ path: "/workspace/link", content: bytes("changed") }] }));
    assert.equal(await readFile(sentinel, "utf8"), "private");
  });

  await t.test("session resume preserves files, separate sessions start clean", async () => {
    await connection.stop();
    const resumed = await provider.resume(ctx, artifact, state);
    const second = await provider.start(other, undefined, artifact);
    assert.match(text(await resumed.readFile({ path: "/workspace/docs/data" })), /matching/);
    assert.equal(await second.connection.readFile({ path: "/workspace/docs/data" }), null);
    assert.equal(text(await second.connection.readFile({ path: "/workspace/seed" })), "seed");
    await resumed.close();
    await second.connection.close();
    await provider.onSessionEnd(other, second.state, { reason: "completed" });
    await assert.rejects(provider.resume(other, artifact, second.state), SandboxSessionGoneError);
  });

  await t.test("aborting kills descendants and the next command can still run", async () => {
    const abort = new AbortController();
    const child = await connection.spawn({
      command: "(sleep 1; touch leaked) & echo ready; wait",
      signal: abort.signal, env: {}, workingDirectory: "/workspace",
    });
    assert.equal(text((await child.stdout.getReader().read()).value).trim(), "ready");
    abort.abort();
    assert.notEqual((await child.wait()).exitCode, 0);
    await assert.rejects(command(connection, "sleep 10", 0.2), /deadline/);
    await delay(1100);
    assert.equal((await command(connection, "test ! -e leaked && test -f seed")).exitCode, 0);
  });

  await provider.onSessionEnd(ctx, state, { reason: "completed" });
});
