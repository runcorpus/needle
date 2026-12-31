import { useEffect, useRef, useState } from "react";
import { readQuestions, type ViewerQuestion } from "@/lib/run-questions";
import type { RunManifest } from "@/lib/types";

export function useRunQuestions(manifest: RunManifest, initial?: ViewerQuestion[]) {
  const section = useRef<HTMLElement>(null);
  const [questions, setQuestions] = useState(initial);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const { id, corpusRunDate, queryCount } = manifest;

  useEffect(() => {
    const target = section.current;
    if (initial || !target) return;
    const controller = new AbortController();
    async function load() {
      try {
        const url = `/questions/${id}.gz?v=${encodeURIComponent(corpusRunDate)}`;
        const response = await fetch(url, { signal: controller.signal });
        const rows = await readQuestions(response, { id, corpusRunDate, queryCount });
        if (!controller.signal.aborted) setQuestions(rows);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    }
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      void load();
    }, { rootMargin: "400px" });
    observer.observe(target);
    return () => {
      observer.disconnect();
      controller.abort();
    };
  }, [initial, id, corpusRunDate, queryCount, attempt]);

  function retry() {
    setFailed(false);
    setAttempt(n => n + 1);
  }
  return { section, questions: initial ?? questions, failed, retry };
}
