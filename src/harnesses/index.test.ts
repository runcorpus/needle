import { expect, test } from "bun:test";
import { requireAgent } from "../lib/refresh-plan";

test("the default and explicit Agent runs are accepted", () => {
  expect(() => requireAgent(undefined)).not.toThrow();
  expect(() => requireAgent("agent")).not.toThrow();
});

test("retired or invalid modes cannot start a benchmark", () => {
  for (const name of ["needle-compatible", "both", "query", "agent,needle-compatible", true]) {
    expect(() => requireAgent(name)).toThrow("Only Corpus (Agent)");
  }
});
