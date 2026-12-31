import { notFound } from "next/navigation";
import { loadRunBundle, loadRunIndex, loadViewerRunIndex } from "@/lib/runs";
import { BenchmarkReport } from "../../components/benchmark-report";

export async function generateStaticParams() {
  const index = await loadRunIndex();
  return index.runs.map((run) => ({ runId: run.id }));
}

export default async function RunArchivePage({
  params,
}: {
  params: Promise<{ runId: string }>;
}) {
  const { runId } = await params;
  const [index, bundle] = await Promise.all([loadViewerRunIndex(), loadRunBundle(runId)]);
  if (!bundle) notFound();
  const runs = index.runs.filter((run) => run.vertical === bundle.manifest.vertical && (!run.slice || run.id === runId));
  return <BenchmarkReport key={runId} bundle={bundle} runs={runs} startDate={index.startDate} />;
}
