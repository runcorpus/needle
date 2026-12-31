import { expect, test } from "bun:test";
import { siteConfig } from "../../scripts/package-site";

const sha = "a".repeat(40);
const { routes } = siteConfig(sha);
function route(path: string) {
  for (const rule of routes) {
    if (rule.handle === "filesystem") return "static";
    const regex = new RegExp(rule.src!);
    if (regex.test(path)) return path.replace(regex, rule.headers?.Location ?? rule.dest!);
  }
}

test("prebuilt routes keep pages and navigation local and pin raw downloads to the build commit", () => {
  expect(() => siteConfig(undefined)).toThrow();
  const run = "/runs/2026-12-29T1808Z-news";
  expect(route("/")).toBe("/index.html");
  expect(route("/suites/agentic_rare")).toBe("/suites/agentic_rare.html");
  expect(route(run)).toBe(run + ".html");
  expect(route(run + "/")).toBe(run);
  for (const path of [run + ".txt", run + "/__next._tree.txt", "/questions/news.gz", "/results.md"]) {
    expect(route(path)).toBe("static");
  }
  for (const path of ["/runs/index.json", run + "/manifest.json", run + "/evidence/0.json", run + "/scores.csv", run + "/agent.retrieval.jsonl"]) {
    expect(route(path)).toBe(`https://raw.githubusercontent.com/runcorpus/needle/${sha}/public${path}`);
  }
});
