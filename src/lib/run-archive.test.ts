import { expect, test } from "bun:test";
import { archiveBase, archiveUrl } from "./run-archive";

const base = "https://raw.githubusercontent.com/runcorpus/needle/" + "a".repeat(40) + "/public";

test("only published files use the deployed GitHub snapshot", () => {
  for (const file of ["evidence/2.json", "manifest.json", "inputs.json", "agent.json", "scores.csv"]) {
    const path = `/runs/2026-12-29T1808Z-news/${file}`;
    expect(archiveUrl(path, base)).toBe(base + path);
    expect(archiveUrl(path, "")).toBe(path);
    const local = `/local-runs/news-preview-1/${file}`;
    expect(archiveUrl(local, base)).toBe(local);
  }
});

test("the website build pins archive links to a full commit", () => {
  expect(archiveBase("a".repeat(40))).toBe(base);
  expect(archiveBase(undefined)).toBe("");
  expect(() => archiveBase("main")).toThrow("Invalid Git commit");
});
