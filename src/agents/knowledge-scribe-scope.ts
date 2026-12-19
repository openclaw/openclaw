import type { CronStoredJob } from "../cron/types.js";

export const KNOWLEDGE_CONVERSATION_SCRIBE = "knowledge:scribe:conversations";

export type MemoryScribeSource = "memory-md" | "lancedb" | "daily-notes" | "dreams" | "sessions";
export type MemoryScribeSelection = {
  kind: "memory";
  sources: MemoryScribeSource[];
  sourceSessionKey?: string;
};

export function isMemoryScribeSelection(value: unknown): value is MemoryScribeSelection {
  if (
    !value ||
    typeof value !== "object" ||
    !("kind" in value) ||
    value.kind !== "memory" ||
    !("sources" in value)
  ) {
    return false;
  }
  const sources = value.sources;
  return (
    Object.keys(value).every(
      (key) => key === "kind" || key === "sources" || key === "sourceSessionKey",
    ) &&
    (!("sourceSessionKey" in value) ||
      (typeof value.sourceSessionKey === "string" &&
        value.sourceSessionKey.length > 0 &&
        value.sourceSessionKey.trim() === value.sourceSessionKey)) &&
    Array.isArray(sources) &&
    sources.length > 0 &&
    sources.length <= 5 &&
    (!sources.includes("lancedb") || sources.includes("memory-md")) &&
    sources.every(
      (source) =>
        source === "memory-md" ||
        source === "lancedb" ||
        source === "daily-notes" ||
        source === "dreams" ||
        source === "sessions",
    ) &&
    new Set(sources).size === sources.length
  );
}

export function isKnowledgeScribeScope(
  value: unknown,
): value is "conversations" | "memory" | MemoryScribeSelection {
  return value === "conversations" || value === "memory" || isMemoryScribeSelection(value);
}

export function scheduledKnowledgeScribeBindings(
  job?: Pick<CronStoredJob, "declarationKey" | "payload">,
) {
  return job?.declarationKey === KNOWLEDGE_CONVERSATION_SCRIBE && job.payload.kind === "agentTurn"
    ? { knowledge_scribe: "conversations" as const }
    : undefined;
}
