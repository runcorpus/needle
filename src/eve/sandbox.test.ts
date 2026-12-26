import { expect, test } from "bun:test";
import { sandboxModule, selectedSandbox } from "./sandbox";

test("Bubblewrap is the default and unknown providers fail closed", () => {
  expect(selectedSandbox("")).toBe("bwrap");
  expect(selectedSandbox("  ")).toBe("bwrap");
  expect(() => selectedSandbox("host")).toThrow("NEEDLE_SANDBOX");
  const module = sandboxModule(selectedSandbox(""), "/test/bubblewrap.ts");
  expect(module).toContain('import { BubblewrapSandbox } from "/test/bubblewrap.ts"');
  expect(module).toContain("BubblewrapSandbox.environment()");
  expect(module).not.toContain("JustBashSandbox");
});

test("JustBash requires explicit selection", () => {
  const module = sandboxModule(selectedSandbox(" just-bash "), "/test/bubblewrap.ts");
  expect(module).toContain("JustBashSandbox.environment({ autoInstall: false })");
  expect(module).not.toContain("bubblewrap");
});
