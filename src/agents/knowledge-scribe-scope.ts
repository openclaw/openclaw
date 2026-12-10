import type { CronStoredJob } from "../cron/types.js";

// The declaration (not the job name or prompt) identifies existing built-in conversation Scribes.
export const KNOWLEDGE_CONVERSATION_SCRIBE = "knowledge:scribe:conversations";

export type MemoryScribeSource = "memory-md" | "daily-notes" | "dreams";
export type MemoryScribeSelection = { kind: "memory"; sources: MemoryScribeSource[] };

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
    Object.keys(value).length === 2 &&
    Array.isArray(sources) &&
    sources.length > 0 &&
    sources.length <= 3 &&
    sources.every(
      (source) => source === "memory-md" || source === "daily-notes" || source === "dreams",
    ) &&
    new Set(sources).size === sources.length
  );
}

export type KnowledgeScribeScope = "conversations" | "memory" | MemoryScribeSelection;

export function isKnowledgeScribeScope(value: unknown): value is KnowledgeScribeScope {
  return value === "conversations" || value === "memory" || isMemoryScribeSelection(value);
}

/** Both detached and in-session scheduled runs carry this binding, without altering their cap. */
export function scheduledKnowledgeScribeBindings(
  job?: Pick<CronStoredJob, "declarationKey" | "payload">,
) {
  return job?.declarationKey === KNOWLEDGE_CONVERSATION_SCRIBE && job.payload.kind === "agentTurn"
    ? { knowledge_scribe: "conversations" as const }
    : undefined;
}
