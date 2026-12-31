import { fieldTypeFor } from "./needle-scorer";
import type { BenchmarkInputQuery, NeedleCompatibleProviderSummary, QueryProvenance, VerticalId } from "./types";

const HF_API_BASE = "https://huggingface.co/api/datasets";
const HF_RAW_BASE = "https://huggingface.co/datasets";

export const PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  corpus: "Corpus",
  ultimate: "Ultimate (Oracle Ceiling)",
  "keenable-realtime": "Keenable",
  keenable: "Keenable (Standard)",
  exa: "Exa",
  "exa-lite": "Exa Lite",
  "exa-instant": "Exa Instant",
  brave: "Brave",
  "brave-llmcontext": "Brave LLM Context",
  parallel: "Parallel Advanced",
  "parallel-fast": "Parallel Fast",
  "parallel-turbo": "Parallel Turbo",
  perplexity: "Perplexity",
  "perplexity-fast": "Perplexity Fast",
  tavily: "Tavily",
  linkup: "Linkup",
  you: "You.com",
  firecrawl: "Firecrawl",
  tinyfish: "TinyFish",
  kagi: "Kagi",
  jina: "Jina",
  deepseek: "DeepSeek",
  seltz: "Seltz",
  webiq: "Web IQ",
  octen: "Octen",
  "claude-search": "Claude Search",
  "chatgpt-search": "ChatGPT Search",
  google: "Google",
  bing: "Bing",
  ceramic: "Ceramic",
  context: "Context",
};

export function providerDisplayName(engine: string): string {
  return PROVIDER_DISPLAY_NAMES[engine] ?? engine;
}

export interface UpstreamRunDescriptor {
  runId: string;
  runDateIso: string;
  vertical: VerticalId;
  files: string[];
  upstreamUrl: string;
}

export const suiteFiles = {
  finance: ["gold", "recall"],
  scholar: ["scholar", "scholar"],
  legal: ["legal", "legal"],
  news: ["fresh", "ndcg"],
  agentic_rare: ["agentic_rare", "agentic_rare"],
} as const;

export function relevanceSuite(vertical: VerticalId) {
  return vertical === "news" || vertical === "agentic_rare";
}

export function runIdToIso(runId: string): string {
  // e.g. 2026-11-22T0437Z -> 2026-11-22T04:37:00Z
  const m = runId.match(/^(\d{4}-\d{2}-\d{2})T(\d{2})(\d{2})Z$/);
  if (!m) return runId;
  return `${m[1]}T${m[2]}:${m[3]}:00Z`;
}

export async function describeRun(upstreamRepo: string, runId: string, { allowMissing = false } = {}): Promise<UpstreamRunDescriptor[]> {
  if (!/^\d{4}-\d{2}-\d{2}T\d{4}Z$/.test(runId)) throw new Error(`Invalid run ID: ${runId}`);
  const url = `${HF_API_BASE}/${upstreamRepo}/tree/main/runs/${runId}`;
  const entries = await fetchJson<Array<{ path: string }>>(url, allowMissing ? [] : undefined);
  return describeFiles(upstreamRepo, runId, entries.map((e) => e.path.split("/").pop()!));
}

function describeFiles(repo: string, runId: string, files: string[]): UpstreamRunDescriptor[] {
  return (Object.keys(suiteFiles) as VerticalId[])
    .filter((id) => files.includes(suiteFiles[id][0] + ".jsonl") && files.includes(suiteFiles[id][1] + ".json"))
    .map((vertical) => ({
      runId, vertical, files, runDateIso: runIdToIso(runId),
      upstreamUrl: `https://huggingface.co/datasets/${repo}/tree/main/runs/${runId}`,
    }));
}

export async function discoverUpstreamRuns(params: {
  upstreamRepo: string;
  startDate: string;
}): Promise<UpstreamRunDescriptor[]> {
  const rows = await fetchJson<Array<{ id: string; artifacts: string[] }>>("https://keenableai.github.io/needle/data/runs.json");
  return rows.filter((row) => Date.parse(runIdToIso(row.id)) >= Date.parse(params.startDate))
    .flatMap((row) => describeFiles(params.upstreamRepo, row.id, row.artifacts))
    .sort((a, b) => a.runId.localeCompare(b.runId));
}

type Origin = { bucket?: string; syntax?: string; provenance?: Record<string, unknown> };
interface Gold {
  field?: string;
  value?: string | number;
  field_type?: string;
  aliases?: string[];
  case_key?: string;
  paper_key?: string;
  case_name?: string;
  citation?: string;
  heading?: string;
  ids?: Record<string, unknown>;
  freshness_window?: string;
  tier?: string;
}
interface InputRow {
  query_id: string;
  query_text: string;
  query_origin?: string | Origin;
  gold?: string | Gold;
  hour_ts?: string;
}

export interface RawUpstreamPerQuery {
  query: string;
  field?: string;
  paper_key?: string;
  case_key?: string;
  bucket?: string;
  syntax?: string;
  hit_rank?: number | null;
  score?: number | null;
  ndcg?: number | null;
  dcg?: number | null;
  query_profile?: Record<string, unknown> | null;
  results?: Array<{ det_match?: boolean; matched?: boolean }>;
}

export interface PublishedProviderMetrics {
  recall_at_k?: number | null;
  mrr_at_k?: number | null;
  mean_ndcg?: number | null;
  num_scored?: number;
  account_errors?: number;
  service_errors?: number;
  judge_upgrades?: number;
  by_bucket?: Record<string, { n: number; recall_at_k: number | null }>;
}

// Only the suite report is needed for other providers. Its bucket rows
// publish recall and counts, but no reciprocal ranks.
function publishedProviderSummary(
  engine: string, metrics: PublishedProviderMetrics, total: number,
): NeedleCompatibleProviderSummary {
  const scored = metrics.num_scored ?? total;
  const recall = metrics.recall_at_k ?? null;
  const byBucket: NeedleCompatibleProviderSummary["byBucket"] = {};
  for (const [bucket, { n, recall_at_k }] of Object.entries(metrics.by_bucket ?? {})) {
    if (recall_at_k == null) continue;
    byBucket[bucket] = { recall: recall_at_k, hits: Math.round(n * recall_at_k), scored: n, total: n };
  }
  return {
    engine, displayName: providerDisplayName(engine), isCorpus: false, isUltimate: engine === "ultimate",
    recallAtK: recall, mrrAtK: metrics.mrr_at_k ?? null, meanNdcg: metrics.mean_ndcg,
    pctOfUltimate: null, hits: recall === null ? null : Math.round(recall * scored),
    scored, total, serviceErrors: metrics.service_errors ?? 0, accountErrors: metrics.account_errors ?? 0,
    judgeUpgrades: metrics.judge_upgrades ?? 0, testedAt: null, byBucket,
  };
}

interface Report {
  num_queries: number;
  num_results: number;
  snippet_chars?: number;
  judge_model?: string;
  engines: Record<string, PublishedProviderMetrics & { per_query_path: string }>;
}

export interface ParsedBatch {
  vertical: VerticalId;
  runId: string;
  runDateIso: string;
  upstreamUrl: string;
  snippetChars: number;
  k: number;
  judgeModel?: string;
  providers: NeedleCompatibleProviderSummary[];
  queries: BenchmarkInputQuery[];
  sourceRows: Array<{ gold: Gold; query_text: string; query_origin: Origin; hour_ts?: string }>;
  ultimate: Array<{
    score: number | null;
    idcg: number | null;
    profile: Record<string, unknown> | null;
  }>;
}

function parseOrigin(raw: InputRow["query_origin"]): {
  bucket?: string;
  syntax?: string;
  provenance: QueryProvenance;
} {
  let obj: Record<string, unknown> = {};
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      obj = {};
    }
  } else if (raw && typeof raw === "object") {
    obj = raw;
  }
  const prov = (obj.provenance && typeof obj.provenance === "object"
    ? obj.provenance
    : {}) as Record<string, unknown>;
  return {
    bucket: typeof obj.bucket === "string" ? obj.bucket : undefined,
    syntax: typeof obj.syntax === "string" ? obj.syntax : undefined,
    provenance: {
      entity: String(prov.entity ?? prov.case_name ?? prov.title ?? "") || null,
      ticker: typeof prov.ticker === "string" ? prov.ticker : null,
      cik: typeof prov.cik === "string" || typeof prov.cik === "number" ? prov.cik : null,
      qid: typeof prov.qid === "string" ? prov.qid : null,
      registry: typeof prov.registry === "string" ? prov.registry : null,
      sourceUrl: String(prov.source_url ?? prov.url ?? "") || null,
    },
  };
}

function transientReadError(error: unknown) {
  if (!(error instanceof Error) || error instanceof SyntaxError) return false;
  const transient = /\b(ECONNRESET|ETIMEDOUT|EAI_AGAIN|EPIPE|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT)\b/;
  return [error, error.cause].some(e => e instanceof Error &&
    transient.test(`${(e as NodeJS.ErrnoException).code} ${e.message}`));
}

async function fetchArchive<T>(url: string, read: (response: Response) => Promise<T>, ifMissing?: T): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": "runcorpus-needle/0.1" } });
      if (res.ok) return await read(res); // A reset can also interrupt the response body.
      await res.body?.cancel();
      if (res.status === 404 && ifMissing !== undefined) return ifMissing;
      if (attempt >= 2 || ![408, 500, 502, 503, 504].includes(res.status)) {
        throw new Error(`HTTP ${res.status} fetching ${url}`);
      }
    } catch (error) {
      if (attempt >= 2 || !transientReadError(error)) throw error;
    }
    const delay = 250 * 2 ** attempt;
    console.warn(`[upstream] Retrying ${url} in ${delay}ms.`);
    await new Promise(resolve => setTimeout(resolve, delay));
  }
}

function fetchJson<T>(url: string, ifMissing?: T): Promise<T> {
  return fetchArchive(url, res => res.json() as Promise<T>, ifMissing);
}

function fetchText(url: string): Promise<string> {
  return fetchArchive(url, res => res.text());
}

type BatchRequest = { upstreamRepo: string; runId: string; vertical: VerticalId };
const MIN_IDEAL_COVERAGE = 0.75;

// A partly judged pool can have positive DCG without a published ideal.
export function publishedIdeal(row: RawUpstreamPerQuery | undefined) {
  return row?.ndcg === 1 && typeof row.dcg === "number" && Number.isFinite(row.dcg) && row.dcg > 0
    ? row.dcg : null;
}

function ultimateScore(row: RawUpstreamPerQuery, vertical: VerticalId): number | null {
  if (row.score === null) return null;
  if (relevanceSuite(vertical)) return row.ndcg ?? null;
  if (row.hit_rank !== undefined) return Number(row.hit_rank !== null);
  return row.score ?? Number(row.results?.some(result => result.det_match ?? result.matched) ?? false);
}

async function providerRows(base: string, report: Report, engine: string) {
  const file = await fetchJson<{ per_query: RawUpstreamPerQuery[] }>(`${base}/${report.engines[engine].per_query_path}`);
  if (file.per_query.length !== report.num_queries) throw new Error(`Incomplete provider archive: ${engine}`);
  return file.per_query;
}

export async function preflightBatch({ upstreamRepo, runId, vertical }: BatchRequest) {
  const base = `${HF_RAW_BASE}/${upstreamRepo}/resolve/main/runs/${runId}`;
  const report = await fetchJson<Report>(`${base}/${suiteFiles[vertical][1]}.json`);
  if (!relevanceSuite(vertical)) return { base, report };

  const ultimate = report.engines.ultimate ? await providerRows(base, report, "ultimate") : [];
  const scored = ultimate.filter(row => publishedIdeal(row) !== null).length;
  const total = report.num_queries;
  if (!total || scored < Math.ceil(total * MIN_IDEAL_COVERAGE)) {
    const prefix = process.env.GITHUB_ACTIONS === "true" ? "::notice::" : "";
    console.log(`${prefix}[preflight] Skipping ${runId}-${vertical}: ${scored}/${total} queries have a published nDCG ideal (minimum ${MIN_IDEAL_COVERAGE * 100}%).`);
    return null;
  }
  return { base, report, ultimate };
}

export async function fetchBatch(params: BatchRequest): Promise<ParsedBatch | null> {
  const ready = await preflightBatch(params);
  if (!ready) return null;
  const { upstreamRepo, runId, vertical } = params;
  const [inputName, reportName] = suiteFiles[vertical];
  const { base, report, ultimate } = ready;
  const input = await fetchText(`${base}/${inputName}.jsonl`);
  const rows = input.trim().split(/\r?\n/).map((line) => {
    const raw: InputRow = JSON.parse(line);
    const gold: Gold = typeof raw.gold === "string" ? JSON.parse(raw.gold) : raw.gold ?? {};
    const origin: Origin = typeof raw.query_origin === "string" ? JSON.parse(raw.query_origin) : raw.query_origin ?? {};
    return { ...raw, gold, query_origin: origin };
  });
  const engines = Object.keys(report.engines).sort();
  // Some early recall batches only have a provider archive to identify
  // which questions were evaluated and in what order.
  const referenceEngine = report.engines.ultimate ? "ultimate" : engines[0];
  if (!referenceEngine) throw new Error(`No published engines in ${runId}/${reportName}`);
  const reference = ultimate ?? await providerRows(base, report, referenceEngine);
  if (!reference?.length) throw new Error(`No published questions in ${runId}/${reportName}`);
  const key = (text: string, item: string, bucket: string) => JSON.stringify([text, item, bucket]);
  const sourceGroups = new Map<string, typeof rows>();
  for (const row of rows) {
    const id = key(row.query_text, String(row.gold.field ?? row.gold.paper_key ?? row.gold.case_key ?? ""), relevanceSuite(vertical) ? "" : row.query_origin.bucket ?? "");
    const group = sourceGroups.get(id) ?? [];
    group.push(row);
    sourceGroups.set(id, group);
  }
  const sourceRows: typeof rows = [];
  const queries: BenchmarkInputQuery[] = [];
  for (const [i, ref] of reference.entries()) {
    const id = key(ref.query, ref.field ?? ref.paper_key ?? ref.case_key ?? "", relevanceSuite(vertical) ? "" : ref.bucket ?? "");
    const row = sourceGroups.get(id)?.shift();
    if (!row) throw new Error(`No matching published input for ${vertical} query ${i}: ${ref.query}`);
    sourceRows.push(row);
    const origin = parseOrigin(row.query_origin);
    const field = ref.field ?? (vertical === "scholar" ? "paper" : vertical === "legal" ? "legal item" : "relevance");
    const { gold } = row;
    const referenceAnswer = vertical === "finance" ? String(gold.value ?? "") :
      relevanceSuite(vertical) ? "" : [gold.case_name ?? gold.citation ?? origin.provenance.entity,
        gold.heading, gold.ids && JSON.stringify(gold.ids)].filter(Boolean).join(" · ");
    queries.push({
      index: queries.length, queryId: row.query_id, queryText: ref.query, field,
      fieldType: gold.field_type ?? fieldTypeFor(field), bucket: ref.bucket ?? origin.bucket ?? vertical,
      syntax: ref.syntax ?? origin.syntax ?? "plain", tier: gold.tier ?? "",
      freshnessWindow: gold.freshness_window ?? "", goldValue: referenceAnswer,
      goldAliases: gold.aliases ?? [], provenance: origin.provenance,
    });
  }
  return {
    runId, vertical, queries, sourceRows, k: report.num_results,
    providers: engines.map(engine =>
      publishedProviderSummary(engine, report.engines[engine], report.num_queries)),
    ultimate: referenceEngine !== "ultimate" ? [] : reference.map(row => ({
      score: ultimateScore(row, vertical),
      idcg: publishedIdeal(row),
      profile: row.query_profile ?? null,
    })),
    snippetChars: report.snippet_chars ?? 2000, judgeModel: report.judge_model,
    runDateIso: runIdToIso(runId), upstreamUrl: `https://huggingface.co/datasets/${upstreamRepo}/tree/main/runs/${runId}`,
  };
}
