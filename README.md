# Corpus NEEDLE Benchmark

[needle.corpusd.dev](https://needle.corpusd.dev/)

This benchmark compares Corpus against live web search APIs on queries from Keenable’s
[NEEDLE](https://keenableai.github.io/needle/). For each question, an [Eve](https://eve.dev/)
agent running DeepSeek V4.1 Flash checks the Library index (`_/index`) to pick a relevant
corpus and searches it through the local Corpus daemon. This gives us a fast-model baseline.

**Corpus (Query)** searches with the original query verbatim at the published depth, then
ranks the URLs it finds. We use NEEDLE’s metrics to compare the ranking with the published
provider scores.

**Corpus (Agent)** chooses its own collections and search terms from the first search
onward. It returns the same ranked URL format and uses the same
retrieval depth and NEEDLE scoring as Corpus (Query).

NEEDLE is Keenable’s public benchmark; this mirror exists solely to track Corpus performance and
guide development priorities.

## Appendix

### How Corpus searches

Both modes start with the original question and the Library catalog attached in an
isolated Eve session. Neither receives the suite label. Only Agent receives general
guidance on finding collections, searching documents and ranking evidence.

Both modes use `corpus_discover` to find collections. It returns collection references,
titles and descriptions. Only document searches produce URLs eligible for ranking.

**Corpus (Query)** keeps the CLI identifier `needle-compatible`. Eve returns one set of
collection references as structured output. The controller searches each selected
snapshot once with the original question verbatim. Eve ranks the combined candidates
in a second turn.

**Corpus (Agent)** passes a discovered reference to `corpus_search` to search documents
with its own query. The first search attaches the collection automatically. Later
searches reuse its snapshot. The ten searches per question include catalog lookups,
document searches and delegated searches. An empty result counts. After each lookup,
`searchesRemaining` shows how many searches the Agent and its delegates can
still make, accounting for calls already in progress.

When the parent Agent nears its input or output token limit, the harness
reserves a turn for the final ranking. On that turn, the only available tool
is `eve__reply`, so further research cannot use the remaining answer budget.

In both modes, the parent returns ranked URLs and snippets as structured output.
The controller accepts only distinct URLs retrieved for that question. Query snippets
must be verbatim. Agent can write a snippet from the same document's title, description,
metadata and fetched text during ranking. Generated snippets carry `snippetSource.type`
of `agent` in the evidence. Exact fetched passages retain their line references.
The controller checks lexical overlap and numbers before accepting generated text.
These checks cannot verify every claim. If a generated snippet fails validation,
Agent can retry the rejected snippets once with the ranking fixed and Corpus
searches closed. The indexed description is the fallback for an unsuccessful repair. The artifact records the catalog queries,
document queries and snapshots.

Both modes limit each document search and final ranking to the published depth.
Eve can use `web_fetch` only on retrieved document URLs. Earlier runs may include
suite context, a first ranking or a recovery search in their recorded evidence.

Use [Corpus 1.0.0](https://github.com/runcorpus/corpus/releases/tag/v1.0.0)
to match CI. NEEDLE uses the V1 daemon API and checks that the daemon and CLI versions
match. To keep another installation separate, set `CORPUS_BIN` to the absolute path
of the 1.0.0 binary and `CORPUS_HOME` to a dedicated directory.

```sh
export CORPUS_HOME="$PWD/.evals/corpus-v1"
bun run bench:run --sample 1 --harness both
```

The benchmark starts the daemon when needed. Previews stay in `.evals/local-runs/`.
On first attachment, NEEDLE resolves a published V1 tag and records its manifest
digest. Subsequent searches, retries and paired runs use that digest. Historical
results remain readable. Use `--harness both` when rerunning a pre-V1 batch.

In GitHub Actions, `runcorpus/setup-corpus` restores the public V1 store before
starting the daemon. Query and Agent share a cache per suite, such as
`needle-legal`. The action trims resident chunks to a 1 GiB target before
saving a new daily entry after a successful job. The benchmark still resolves
published tags on first attachment. Question checkpoints use a separate cache.

Eve's default `agent` delegation is available. Delegated tasks share their question's
virtual attachments, evidence, and sandbox. Other questions have separate workspaces.
Socket requests forward Eve's active trace context and cancellation.
Eve traces remain in `.evals/traces/`. The daemon records detailed search traces in
`$CORPUS_HOME/traces/corpusd.jsonl` by default; matching trace IDs link the two.
Actions saves both in a `needle-traces-<suite>-<mode>` artifact for 14 days,
including failed runs, with signed URL parameters removed.

### Eve sandbox

NEEDLE uses Bubblewrap by default. Shell commands run native Bash, grep and
ripgrep inside a Linux sandbox with a per-question workspace, a private
temporary directory and no external network access. File operations run in
the same isolation boundary. Each file is limited to 16 MiB. The host-side
`web_fetch` tool still checks URLs against the documents retrieved for the question.

On a Linux host with a merged `/usr`, install `bubblewrap`, `ripgrep` and
`util-linux`. The host must allow Bubblewrap to create user and network namespaces.
Run `node --test scripts/check-bwrap.mjs` with Node.js 24 to test the sandbox
without model credentials. GitHub Actions runs this check before starting Corpus.

If the preflight fails, NEEDLE stops before launching Eve. For an explicit
local comparison, set `NEEDLE_SANDBOX=just-bash`. Runs record the sandbox and
keep completed question checkpoints separate for each provider.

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
ID and `both`. Leaving the batch ID empty checks every enabled suite.

### Paired runs and evidence

Paired runs use the same model and Library index snapshot and reuse the same snapshot for every corpus both
variants search. Either variant can discover and attach additional published collections.

The controller checks the parent’s ranking against the question's retrieved documents,
validates copied snippets against indexed or fetched evidence, and sends titles, URLs,
snippets and available publication dates to the upstream evaluator.

Each completed question is checkpointed immediately. Repeating the same local command
or retrying the Actions job restores matching completed questions and retries missing
or failed ones. Checkpoints pin the Library index and searched collections; changes to
questions, model settings, or retrieval code invalidate incompatible results. Actions
uploads checkpoints while the run is in progress, so completed work can survive a
runner timeout. A full batch is published only after the run finishes.

Eve uses a 64,000-token context window and cumulative limits of 200,000 input and 32,768
output tokens per question. It allows up to 4,096 output tokens per research call and
reserves up to 16,384 for the final ranking. When Eve switches to the final ranking, it
ends new searches and allows evidence inspection and submission. Each question has a five-minute timeout.

### How each suite is scored

Both variants use the same pinned upstream NEEDLE evaluator for each suite.

- **Finance** checks for answer evidence in the top results, using NEEDLE’s fallback judge
  when the batch enables it.
- **Scholar** checks whether the results include the target paper.
- **Legal** checks whether the results include the target case or regulation.
- **News and AgenticRare** grade ranking quality with nDCG@5, using the batch’s recorded judge
  model and query profile and normalizing against its *Ultimate* ranking.

Ultimate pools results from the original providers. Both Corpus variants are compared with
the same published provider scores.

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
