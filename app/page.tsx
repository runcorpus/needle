import Link from "next/link";
import { type PublishedReport } from "@/lib/published-report";
import { latestFullRunsBySuite, loadCorpusWeeklyReport, loadReportRunLinks, loadViewerRunIndex } from "@/lib/runs";
import publishedReport from "../data/needle-report.json";
import { HomeBenchmarkReport } from "./components/home-benchmark-report";
import { suites } from "./components/suite-nav";
import { LocalTime } from "./components/local-time";

export default async function HomePage() {
  const [{ runs }, weekly] = await Promise.all([loadViewerRunIndex(), loadCorpusWeeklyReport()]);
  const latestLocal = runs.filter(run => run.sampleSize).sort((a, b) => Date.parse(b.corpusRunDate) - Date.parse(a.corpusRunDate))[0];
  const latestRuns = latestFullRunsBySuite(runs);
  const lastFull = latestRuns[0];
  const cliVersion = lastFull?.corpusCliVersion?.trim().replace(/^corpus\s+/i, "").replace(/^(\d)/, "v$1");
  const runLinks = await loadReportRunLinks(latestRuns, null);

  return (
    <div className="report-column">
      <main>
        <section id="overview" className="report-overview">
          <h1 className="report-title report-home-title">Corpus NEEDLE Benchmark</h1>
          <p className="report-run-date">
            <strong>{lastFull ? <>Latest full batch · <LocalTime iso={lastFull.upstreamRunDate} /></> : "Full batches pending"}</strong>
            {latestLocal && <> · <Link href={`/runs/${latestLocal.id}`} prefetch={false}>
              Latest local run · {suites.find(suite => suite.id === latestLocal.vertical)?.label} ({latestLocal.queryCount} questions)
            </Link></>}
          </p>
          <p>
            This benchmark compares Corpus against live web search APIs on queries from Keenable’s{" "}
            <a href="https://keenableai.github.io/needle/">NEEDLE</a>. For each question, a small{" "}
            <a href="https://eve.dev/">Eve</a> agent running DeepSeek V4.1 Flash checks the Library index{" "}
            (<code>_/index</code>) to pick relevant collections and searches them through the local Corpus daemon.
            {cliVersion && ` The latest full batch used Corpus CLI ${cliVersion}.`}
          </p>
          <p>
            <strong>Corpus (Query)</strong> searches each selected collection with the exact wording of the
            question. Eve ranks the retrieved URLs.
          </p>
          <p>
            <strong>Corpus (Agent)</strong> chooses which collections to
            search, how to phrase each query, and when to stop. Both modes use the same result limit and NEEDLE scoring.
          </p>
          <p>
            <small>
              NEEDLE is Keenable’s public benchmark; this mirror exists solely to track Corpus performance and guide
              development priorities.
            </small>
          </p>
        </section>

        <HomeBenchmarkReport report={publishedReport as PublishedReport} runs={runLinks} weekly={weekly} />

        <section id="appendix" className="report-section report-appendix">
          <h2 className="report-section-heading">Appendix</h2>

          <section>
            <h3>How Corpus searches</h3>
            <p>
              Both modes start with the original question and the Library catalog (<code>_/index</code>).
              Neither mode receives the suite label. Only Agent receives general guidance on discovery, retrieval and ranking.
              Paired runs share the model, catalog snapshot and snapshots of any collections they both use.
              Each question has its own attachments and evidence.
            </p>
            <p>
              In <strong>Corpus (Query)</strong>, Eve uses <code>corpus_discover</code> to select collections.
              The benchmark searches each selected collection once with the question verbatim.
              Eve ranks the combined results.
            </p>
            <p>
              In <strong>Corpus (Agent)</strong>, Eve uses <code>corpus_discover</code> to find collections
              and <code>corpus_search</code> to search their documents. The first search attaches the collection automatically. Eve can revise queries or
              switch collections within ten searches per question, including catalog lookups and delegated work.
            </p>
            <p>
              Both modes return a structured list of up to <var>K</var> distinct retrieved URLs in
              relevance order. The grader receives the original question and the ranked evidence, including titles,
              snippets, and publication dates when available.
            </p>
            <p>
              Both use Eve’s 64,000-token context window, with cumulative limits of 200,000 input and 32,768 output
              tokens per question. Eve allows up to 4,096 output tokens per research call and reserves up to 16,384 for
              the final ranking. When Eve switches to the final ranking, it can still verify retrieved evidence
              and submit the ranked URLs. Each question has a five-minute timeout.
            </p>
          </section>

          <section>
            <h3>How each suite is scored</h3>
            <p>Both variants use the same pinned upstream NEEDLE evaluator for each suite.</p>
            <p>
              <strong>Finance</strong> checks for answer evidence in the top results, using NEEDLE’s fallback judge when
              the batch enables it. <strong>Scholar</strong> checks for the target paper. <strong>Legal</strong> checks for
              the target case or regulation.
            </p>
            <p>
              <strong>News and AgenticRare</strong> grade ranking quality with nDCG@5. They use the published batch’s judge
              model and query profile and normalize against its <em>Ultimate</em> ranking. Ultimate pools results from
              the original providers. Both variants are compared with the same published provider scores.
            </p>
          </section>

          <section>
            <h3>How seven-day results are calculated</h3>
            <p>
              Corpus averages scored questions from measured full batches in the seven-day window. A suite’s 95% confidence
              interval requires at least two distinct batches and two distinct questions. Overall averages the five suites’
              shares of Ultimate, with zero for suites without results. Its interval requires at least two batches in all five suites.
            </p>
          </section>

          {lastFull ? (
            <section>
              <h3>Latest full runs</h3>
              <ul className="panel-box" role="list">
                {latestRuns.map((run) => (
                  <li key={run.id} className="border-b border-(--ui-border) px-3 py-2 last:border-b-0">
                    <Link className="text-(--corpus-ink) hover:underline" href={`/runs/${run.id}`} prefetch={false}>
                      {suites.find(({ id }) => id === run.vertical)?.label ?? run.vertical}
                    </Link>
                    <span className="ml-3 text-sm text-(--ui-muted-foreground)">
                      <LocalTime iso={run.upstreamRunDate} /> · {run.queryCount} questions
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </section>
      </main>
    </div>
  );
}
