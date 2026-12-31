<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Benchmark runs

- GitHub Actions requires a **Public read only** Corpus token in `CORPUS_CREDENTIAL`. Keep the refresh credential confined to daemon setup and the registry wrapper. See [registry authentication](README.md#registry-authentication-in-github-actions) for rotation and revocation.

- GitHub Actions is the publishing path. **Run Benchmarks** (`.github/workflows/refresh.yml`) checks for the latest due batch for each enabled suite in `data/config.json` every hour at minute 35 UTC. For a manual check, leave `run_id` blank and keep `upgrade_pending` enabled. Provide a published NEEDLE batch ID to rerun it. Agent records the local Corpus CLI version and Library index snapshot, then publishes its artifacts and updates the ledger and seven-day report.
- Scheduled and manual refreshes run Corpus (Agent) across Scholar, News, Finance, AgenticRare, and Legal. Local commands run the same Agent. Preserve historical Corpus evidence and aggregate scores. Keep other providers at the summary level and use only Corpus results in the question inspector. Retain each question's Ultimate score for reporting.
- Every suite saves each completed question locally and, in GitHub Actions, to the Actions cache. A retry restores completed questions with matching inputs, model settings, runtime, and snapshots, and retries missing or failed questions. The full batch is scored and published after all questions finish.
- Retrieval virtualizes corpus tools over the local Corpus daemon's Unix socket and forwards the active Eve trace context and cancellation. Install the Corpus CLI and start the daemon in benchmark jobs. Agents discover and choose published collections freely; do not supply a preselected collection list or a snapshot-file override. Resolve published tags on first attachment rather than reusing stale daemon tags. Virtual corpus attachments and evidence are isolated per question and shared with Eve's delegated agents; the daemon shares immutable snapshots and caches. Retain Surf’s default delegation and sandbox tools. Require Bubblewrap for retrieval and disable external web search.
- Agent uses `corpus_discover` with `q` and optional `k` (1–10) to get `{ collections: [{ corpus, title, description }] }`. Keep suite labels and suite-specific hints out of the prompt.
- `corpus_search` accepts a discovered `corpus`, `q`, `k` (1–10), and optional `meta`, returning `{ hits: [{ url, title, description, snippets?, meta? }], snippetsUnavailable? }` without numeric scores. Request body snippets on document searches only. Keep hits when bodies are unavailable and validate stored passages against the same URL and snapshot. The first search automatically attaches the collection. Agent's ten searches per question cover catalog, document and delegated calls.
- Give Agent the original question and published retrieval depth from each archived NEEDLE batch. Agent can rewrite queries. Validate the parent’s structured output `{ results: [{ url, snippet }] }` against retrieved documents and cap it to the published depth. Use the pinned upstream evaluators in `scripts/score-corpus.py`. Reuse published provider scores and Ultimate from the matching batch.
- For judged suites, use the judge model recorded in the batch. Configure `AI_GATEWAY_API_KEY` in GitHub Actions secrets, or in the ignored `.env.local` for local checks. Use the public JSON serializer in `src/lib/public-run-json.ts` for run artifacts so signed URLs in evidence are stripped before publication.

## Verification

- `bun run bench:refresh --dry-run --upgrade-pending` checks which batches the hourly and default manual runs would select.
- `bun run bench:run --sample 1` runs one real question per enabled suite through Agent and writes local artifacts under `.evals/local-runs/`. Seven-day reporting uses measured full batches.
- Run `node --test scripts/check-bwrap.mjs` on Linux to verify native shell isolation and session handling without model credentials.
- Run `bun test src/`, `bun run typecheck`, and `bun run build` for code changes. Use `bun run build --webpack` when the local sandbox blocks Turbopack’s worker port.

## Git commits

- At the end of each turn that changes this repository, verify and commit the completed changes from that turn. Stage only those changes, including when a file contains other edits. Push when the user asks for it.
