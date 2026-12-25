import { truncateUtf16Safe } from "openclaw/plugin-sdk/string-coerce-runtime";
import { hash, terminal, type ResearchJob } from "./job-state.js";
import type { ResearchList, ResearchView, ResearchViewSource } from "./view-contract.js";

export function projectResearchJobSummary(job: ResearchJob): ResearchList["jobs"][number] {
  const result = job.result;
  return {
    jobId: job.id,
    title: truncateUtf16Safe(job.request.question, 160),
    state: job.state,
    phase: terminal(job) ? job.state : (job.observation?.phase ?? job.state),
    summary: job.progress,
    createdAt: job.createdAt,
    counts:
      result?.engine === "portable"
        ? {
            searches: result.usage.searches,
            fetches: result.usage.fetches,
            modelCalls: result.usage.modelCalls,
            sources: result.sources.length,
          }
        : job.observation?.counts,
  };
}

export function projectResearchJob(job: ResearchJob): ResearchView {
  const result = job.result;
  const sources: ResearchViewSource[] = (result?.sources ?? job.observation?.sources ?? []).map(
    (source) => ({
      id: source.id,
      title: source.title,
      url: source.url,
      provenance: source.extraction === "supplied-text-v1" ? "supplied-document" : "retrieved-text",
      retrievalStatus: "retained",
      retrievedAt: source.retrievedAt,
      excerpt: source.text,
    }),
  );
  const citations: ResearchView["citations"] = [];
  let reportBytes: Buffer | undefined;
  for (const [index, citation] of (result?.providerCitations ?? []).entries()) {
    const id = `P${index + 1}`;
    sources.push({
      id,
      title: citation.title ?? citation.url,
      url: citation.url,
      provenance: "provider-cited",
      retrievalStatus: "not-fetched",
    });
    const { startByte, endByte } = citation;
    if (
      !result ||
      startByte === undefined ||
      endByte === undefined ||
      !Number.isInteger(startByte) ||
      !Number.isInteger(endByte) ||
      startByte < 0 ||
      endByte <= startByte
    ) {
      continue;
    }
    reportBytes ??= Buffer.from(result.report, "utf8");
    if (validByteRange(reportBytes, startByte, endByte)) {
      citations.push({ sourceId: id, startByte, endByte });
    }
  }
  citations.push(...(result?.reportCitations ?? []));
  const { jobId, title, state, phase, summary, createdAt, counts } = projectResearchJobSummary(job);
  const projection = {
    version: 1 as const,
    jobId,
    question: job.request.question,
    title,
    state,
    phase,
    summary,
    createdAt,
    updatedAt: job.updatedAt ?? job.createdAt,
    cancelRequested: !terminal(job) && (job.cancelRequested ?? false),
    actions: terminal(job)
      ? []
      : [
          ...(!job.cancelRequested ? ["cancel" as const] : []),
          ...(job.state === "paused" && !job.cancelRequested ? ["resume" as const] : []),
        ],
    ...(counts ? { counts } : {}),
    sources,
    findings: result?.findings ?? [],
    gaps: result?.gaps ?? [],
    limitations: result?.limitations ?? [],
    ...(result ? { report: result.report } : {}),
    citations,
  };
  return { ...projection, revision: hash(JSON.stringify(projection)) };
}

function validByteRange(bytes: Buffer, start: number, end: number): boolean {
  if (end > bytes.length) {
    return false;
  }
  return (bytes[start]! & 0xc0) !== 0x80 && (end === bytes.length || (bytes[end]! & 0xc0) !== 0x80);
}
