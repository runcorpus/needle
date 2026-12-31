# Corpus NEEDLE Benchmark

[needle.corpusd.dev](https://needle.corpusd.dev/)

This benchmark compares Corpus against live web search APIs on queries from Keenable’s
[NEEDLE](https://keenableai.github.io/needle/). For each question, an [Eve](https://eve.dev/)
agent running DeepSeek V4.1 Flash 1214 checks the Library index (`_/index`) to pick a relevant
corpus and searches it through the local Corpus daemon. This gives us a fast-model baseline.

**Corpus (Agent)** chooses collections and search terms, then ranks retrieved URLs.
Each suite uses NEEDLE’s published retrieval depth and scoring rules. The report compares
Agent with the provider scores from the same batch.

The question inspector shows Corpus searches, rankings, snippets and grades.
Other providers appear in the score tables only. Follow **Published NEEDLE batch**
on a run page to inspect the original provider results upstream.

NEEDLE is Keenable’s public benchmark; this mirror exists solely to track Corpus performance and
guide development priorities.

## Run archive

GitHub Actions publishes run files under `public/runs/`. Run `bun run dev`
to view published and local runs, or `bun run build` followed by `bun run start`
to preview the static site. The preview serves original downloads from the
checkout. The build leaves the archive in place.

Vercel serves only `out/`. Each report includes scores and token totals in
its HTML. Suite and run pages share one compressed question file per run,
loaded as the question inspector approaches the viewport. Evidence and
downloads use GitHub at the deployed commit. Existing archive file URLs
under `/runs/` redirect to the same snapshot.

## Website deployment

GitHub Actions builds and tests the site once on pushes to `main` and after
benchmark refreshes publish their batches. The checked-out commit pins the
archive links. Pull requests verify the export without deploying it. To
redeploy the current version, run **CI** on `main`.

The production job downloads the verified static artifact and uses GitHub
OIDC to run `vercel deploy --prebuilt --prod`. Vercel's policy trusts only
the repository's `.github/workflows/deploy.yml` on `main` for this project.
`VERCEL_ORG_ID` and `VERCEL_PROJECT_ID` are Actions variables. No Vercel
token is stored. Keep Git builds disabled in `vercel.json` to avoid a second
build for each push. Static routes are defined in `scripts/package-site.ts`.

## Benchmark schedule

[Run Benchmarks](https://github.com/runcorpus/needle/actions/workflows/refresh.yml)
checks the published NEEDLE index every hour at minute 35 UTC. For each enabled
suite it selects the latest available batch if the Agent result is missing,
pending or outdated. Each suite rechecks the ledger before starting and
publishes its completed results to the seven-day report.

News and AgenticRare require a published nDCG ideal for at least 75% of the
batch (15 of 20 or 75 of 100). The preflight counts Ultimate rows with
nDCG equal to 1 and positive DCG. It checks the full batch before sampling
or starting Agent, including manual and force-fresh runs. Below the threshold,
the planner logs the counts and skips that suite without writing results or
updating the ledger. A later check can pick up a corrected or newer batch.
Eligible batches keep all questions and use the usual NEEDLE scoring rules.

To run the same check manually, leave `run_id` blank and keep
`upgrade_pending` enabled. To rerun a specific batch, enter its published
NEEDLE batch ID.

To get new Agent answers for the same questions, enter the batch ID in
`run_id` and check **Force fresh answers** (`force_fresh`). Each new dispatch
starts with empty question checkpoints and resolves the Library index again.
Retrying a failed job within that dispatch can still resume its own progress.
With `run_id` blank, the option applies only to due batches. It defaults to
off and leaves dependency and Corpus data caches intact.

## Appendix

### How Corpus searches

Agent starts with the original question and the Library catalog in an isolated Eve
session. It receives general guidance on finding collections, searching documents
and ranking evidence. The suite label stays outside the prompt.

`corpus_discover` returns collection references, titles and descriptions.
Only document searches produce URLs eligible for ranking.

Agent passes a discovered reference to `corpus_search` to search documents
with its own query. The first search attaches the collection automatically. Later
searches reuse its snapshot. The ten searches per question include catalog lookups,
document searches and delegated searches. An empty result counts. After each lookup,
`searchesRemaining` shows how many searches the Agent and its delegates can
still make, accounting for calls already in progress.

Document searches request body snippets in the same call. Starting with
Corpus 1.10.0, each hit's `snippets` array contains at most one snippet of up
to 480 characters, even when Agent omits `meta`. A spaced ellipsis (` … `)
marks a gap between excerpts from the same document. An empty array means
that hit has no extractable passage. If the collection has no stored bodies,
the search returns `snippetsUnavailable: true` alongside its usual hits. Agent
can still use descriptions, metadata and retrieved pages. Catalog searches
do not request passages.

While searches remain, `corpus_search` can also return up to two references in
`unsearchedCollections`. These collections ranked first in discovery or appeared
in the top three for at least two distinct discovery queries. The Agent considers
them when evidence is weak. The reminder itself uses no searches.

When the parent Agent nears its input or output token limit, the harness
reserves a turn for the final ranking. On that turn, the only available tool
is `eve__reply`, so further research cannot use the remaining answer budget.

The parent Agent returns ranked URLs and snippets in one structured reply.
The controller checks the ranking depth and requires distinct document URLs
retrieved for that question. A missing reply or invalid ranking can still
prompt one correction. Agent checks each claim against the cited document
before submitting. The controller caps snippet length and preserves the
submitted text without a separate snippet repair turn or a fallback description.

An exact quote from a single stored excerpt carries `snippetSource.type`
of `body` and the matching `snapshotId`. Exact fetched quotes retain their
line references. A snippet taken from the indexed description uses the
description field. Other text is labeled `agent` and may include factual
errors. Earlier runs may also include a `bodySnapshotId` for generated text.
The artifact records the catalog queries, document queries and snapshots.

Agent limits each document search and final ranking to the published depth.
Eve can use `web_fetch` only on HTTP or HTTPS document URLs retrieved for that
question. It opens the original URL, checks each redirect for a public destination
and rejects redirects from HTTPS to HTTP. The original URL remains the citation
even when the publisher redirects the request. Earlier runs may include
suite context, a first ranking or a recovery search in their recorded evidence.

GitHub Actions installs the [latest stable Corpus release](https://github.com/runcorpus/corpus/releases/latest)
for each benchmark job. NEEDLE checks that the V1 daemon and CLI versions match
and records the installed version in `manifest.json` under `corpus.cliVersion`.
To reproduce a run locally, use the version shown in its appendix. Set
`CORPUS_BIN` to the absolute path of that executable and `CORPUS_HOME` to a
dedicated directory to keep it separate from another installation.

```sh
export CORPUS_HOME="$PWD/.evals/corpus-v1"
bun run bench:run --sample 1
```

The benchmark starts the daemon when needed. Previews stay in `.evals/local-runs/`.
On first attachment, NEEDLE resolves a published V1 tag and records its manifest
digest. Subsequent searches and retries use that digest. Both the CLI and
GitHub Actions run Agent only. Existing scripts can still specify `--harness agent`.

In GitHub Actions, `runcorpus/setup-corpus` restores the public V1 store before
starting the daemon. Each suite shares its store across compatible V1 releases.
The action trims resident chunks to a 1 GiB target before saving a new daily
entry after a successful job. The benchmark still resolves published tags on
first attachment. Question checkpoints use a separate cache keyed by the
installed CLI version, so a new release starts with fresh answers.

Eve's default `agent` delegation is available. Delegated tasks share their question's
virtual attachments, evidence, and sandbox. Other questions have separate workspaces.
Socket requests forward Eve's active trace context and cancellation.

Each suite runs up to 16 questions concurrently in GitHub Actions and eight
locally. Set `EVE_MAX_CONCURRENCY` to a positive integer to override either default.
Within one Eve host, all questions and delegates share a queue for eight
simultaneous daemon reads and two collection attachments. Each attachment
keeps its slot across all steps and uses one reader per daemon request.
Waiting does not spend an additional search. Cancelling a question removes
its pending requests from the queue.

Eve traces remain in `.evals/traces/`. The daemon records detailed search traces in
`$CORPUS_HOME/traces/corpusd.jsonl` by default; matching trace IDs link the two.
Actions saves both in a `needle-traces-<suite>-agent` artifact for 14 days,
including failed runs, with signed URL parameters removed.

### Eve sandbox

NEEDLE requires Bubblewrap for retrieval. Shell commands run native Bash, grep and
ripgrep inside a Linux sandbox with a per-question workspace, a private
temporary directory and no external network access. File operations run in
the same isolation boundary. Each file is limited to 16 MiB. The host-side
`web_fetch` tool still checks URLs against the documents retrieved for the question.

On a Linux host with a merged `/usr`, install `bubblewrap`, `ripgrep` and
`util-linux`. The host must allow Bubblewrap to create user and network namespaces.
Run `node --test scripts/check-bwrap.mjs` with Node.js 24 to test the sandbox
without model credentials. GitHub Actions runs this check before starting Corpus.

If the preflight fails, NEEDLE stops before launching Eve. Run artifacts and
question checkpoint keys record the sandbox as `bwrap`.

### Registry authentication in GitHub Actions

In [Account Settings](https://runcorpus.com/settings/account), create a token
named `needle` with **Public read only** selected. Store it as the repository
Actions secret `CORPUS_CREDENTIAL`. Keep the refresh credential out of the
checkout and command arguments. Local previews can still run anonymously.

The benchmark job binds the daemon credential to `https://library.runcorpus.com`
using `CORPUS_REGISTRY`. The daemon authenticates attachments and lazy reads.
For direct tag and manifest reads, `scripts/with-registry.ts` checks for zero
publishing grants and shares short-lived public-read tokens over a private
Unix socket. It renews them on demand before expiry. Eve receives only the
socket path. Publication uses GitHub's separate repository permissions.

Rotate before the 90-day expiry. Create a replacement, update the secret,
verify a manual run and revoke the old token in Account Settings. If a token
is exposed, revoke it immediately. Issued registry tokens expire within five
minutes. For a Legal-only run, use **Run Benchmarks** with a Legal-only batch
ID. Leaving the batch ID empty checks every enabled suite.

### Evidence and checkpoints

The controller checks the parent’s ranking against the question's retrieved documents,
validates copied snippets against indexed or fetched evidence, and sends titles, URLs,
snippets and available publication dates to the upstream evaluator.

The importer reads provider scores from the batch summary. It aligns questions
using Ultimate and keeps one `ultimateScore` per question for the seven-day
report. News and AgenticRare also use the published ideal and query profile
for scoring. If a recall batch lacks Ultimate, the first provider archive
supplies the question order only. Partial previews omit full-batch comparisons.

An interrupted archive download gets two retries after 250 ms and 500 ms.
Invalid JSON, incomplete reference archives and misaligned inputs stop the batch.

Each completed question is checkpointed immediately. Repeating the same local command
or retrying the Actions job restores matching completed questions and retries missing
or failed ones. Checkpoints pin the Library index and searched collections; changes to
questions, model settings, or retrieval code invalidate incompatible results. Actions
uploads checkpoints while the run is in progress, so completed work can survive a
runner timeout.

An explicit empty ranking is valid. If Eve returns no structured answer and the
session is still open, the parent can use its one correction turn to submit it.
Every reserved discovery or document search must have a recorded response,
including searches by delegates and searches with zero hits. A failed search
invalidates that attempt even if the parent submits a valid ranking.

The runner retries incomplete questions once in fresh sessions before scoring.
During a registry cooldown the runner defers new questions and searches.
It waits up to ten minutes before retrying. If the wait would be longer or a question
still fails, scoring and publication stop. Resume from checkpoints after the
problem clears. Completed questions retain their original answers.

Eve uses a 64,000-token context window and cumulative limits of 200,000 input and 32,768
output tokens per attempt. It allows up to 4,096 output tokens per research call and
reserves up to 16,384 for the final ranking. When Eve switches to the final ranking, it
ends new searches and allows evidence inspection and submission. Each attempt has a five-minute timeout.

### How each suite is scored

Each suite uses its pinned upstream NEEDLE evaluator.

- **Finance** checks for answer evidence in the top results, using NEEDLE’s fallback judge
  when the batch enables it.
- **Scholar** checks whether the results include the target paper.
- **Legal** checks whether the results include the target case or regulation.
- **News and AgenticRare** grade ranking quality with nDCG@5, using the batch’s recorded judge
  model and query profile and normalizing against its *Ultimate* ranking.

Ultimate pools results from the original providers. The report compares Agent with
the published provider scores.

### How seven-day results are calculated

Corpus averages scored questions from measured full batches in the seven-day window. A
suite’s 95% confidence interval requires at least two distinct batches and two distinct
questions. Overall averages the five suites’ shares of Ultimate, with zero for suites
without results. Its interval requires at least two batches in all five suites.

### Latest full runs

The [homepage appendix](https://needle.corpusd.dev/#appendix) and
[Markdown report](https://needle.corpusd.dev/results.md) link to the latest published full
run for each suite. Each run includes per-question results and downloadable artifacts.

### Data attribution

The [NEEDLE benchmark results](https://huggingface.co/datasets/keenable-ai/needle-results)
from Keenable AI are licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
Corpus selects published batches, adds its own retrieval results and scores, and computes
seven-day summaries. This repository’s code is licensed under [MIT](./LICENSE).
