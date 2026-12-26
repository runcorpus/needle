import { corpusAgent } from "@/lib/report-results";

export const agentMarker = "M-3.3-3.3h6.6v6.6h-6.6Z";

export function CorpusModeMark({ labeled = false }: { labeled?: boolean }) {
  return (
    <svg className="corpus-mode-mark" viewBox="-5 -5 10 10" role={labeled ? "img" : undefined}
      aria-label={labeled ? corpusAgent : undefined} aria-hidden={labeled ? undefined : true}>
      <path d={agentMarker} />
    </svg>
  );
}
