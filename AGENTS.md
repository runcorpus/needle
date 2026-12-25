<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Benchmark runs

- GitHub Actions requires a **Public read only** Corpus token in `CORPUS_CREDENTIAL`. Keep the refresh credential confined to daemon setup and the registry wrapper. See [registry authentication](README.md#registry-authentication-in-github-actions) for rotation and revocation.

- GitHub Actions is the publishing path. Start **Run Benchmarks** (`.github/workflows/refresh.yml`) manually. Leave `run_id` blank to select the latest due batch for each enabled suite in `data/config.json`, or provide a published NEEDLE batch ID to rerun it. Each mode records the local Corpus CLI version and Library index snapshot, then publishes its artifacts and updates the ledger and seven-day report.
- Manual refreshes default to both Corpus modes across Scholar, News, Finance, AgenticRare, and Legal. Both modes run in the suite's job, sharing the Library index and reusing recorded snapshots for collections both choose. Either mode can discover additional published collections. Local commands default to Corpus (Query). Use `--harness both` to run the two variants on the same batch.
- Every suite saves each completed question locally and, in GitHub Actions, to the Actions cache. A retry restores completed questions with matching inputs, model settings, runtime, and snapshots, and retries missing or failed questions. The full batch is scored and published after all questions finish.
- Retrieval virtualizes corpus tools over the local Corpus daemon's Unix socket and forwards the active Eve trace context and cancellation. Install the Corpus CLI and start the daemon in benchmark jobs. Agents discover and choose published collections freely; do not supply a preselected collection list or a snapshot-file override. Resolve published tags on first attachment rather than reusing stale daemon tags. Virtual corpus attachments and evidence are isolated per question and shared with Eve's delegated agents; the daemon shares immutable snapshots and caches. Retain Surf's default delegation and JustBash sandbox tools; disable external web search.
- Both modes use `corpus_discover` with `q` and optional `k` (1–10) to get `{ collections: [{ corpus, title, description }] }`. Keep suite labels and suite-specific hints out of both modes. Only Agent receives general search strategy guidance. In Query mode, Eve returns `{ refs }` as structured output and ranks the results of one verbatim search per selected snapshot in a second turn.
- Agent mode also exposes `corpus_search` for documents. It accepts a discovered `corpus`, `q`, `k` (1–10), and optional `meta`, returning `{ hits: [{ url, title, description, meta? }] }` without numeric scores. The first search automatically attaches the collection. Agent's ten searches per question cover catalog, document and delegated calls. Both modes use the parent’s structured output `{ results: [{ url, snippet }] }` for the final ranking, capped to the published retrieval depth and checked against retrieved documents.
- Give both variants the original question and published retrieval depth from each archived NEEDLE batch. Eve can discover corpora and rerank the URLs it retrieves. Corpus (Query) sends the original query to the corpus, and Corpus (Agent) can rewrite it. Both return ranked URLs and use the pinned upstream evaluators in `scripts/score-corpus.py`. Reuse the published provider scores and Ultimate from the matching batch.
- For judged suites, use the judge model recorded in the batch. Configure `AI_GATEWAY_API_KEY` in GitHub Actions secrets, or in the ignored `.env.local` for local checks. Use the public JSON serializer in `src/lib/public-run-json.ts` for run artifacts so signed URLs in evidence are stripped before publication.

## Verification

- `bun run bench:refresh --dry-run --upgrade-pending --harness both` checks which batches the default manual run would select.
- `bun run bench:run --sample 1 --harness both` runs one real question per enabled suite through both variants and writes local artifacts under `.evals/local-runs/`. Seven-day reporting uses measured full batches.
- Run `bun test src/`, `bun run typecheck`, and `bun run build` for code changes. Use `bun run build --webpack` when the local sandbox blocks Turbopack’s worker port.

## Git commits

- At the end of each turn that changes this repository, verify and commit the completed changes from that turn. Stage only those changes, including when a file contains other edits. Push when the user asks for it.
