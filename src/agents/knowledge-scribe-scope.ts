import type { CronStoredJob } from "../cron/types.js";

// The declaration (not the job name or prompt) identifies existing built-in conversation Scribes.
export const KNOWLEDGE_CONVERSATION_SCRIBE = "knowledge:scribe:conversations";

export function isKnowledgeScribeScope(
  value: unknown,
): value is "conversations" | "memory" | "memory-saved" {
  return value === "conversations" || value === "memory" || value === "memory-saved";
}

/** Both detached and in-session scheduled runs carry this binding, without altering their cap. */
export function scheduledKnowledgeScribeBindings(
  job?: Pick<CronStoredJob, "declarationKey" | "payload">,
) {
  return job?.declarationKey === KNOWLEDGE_CONVERSATION_SCRIBE && job.payload.kind === "agentTurn"
    ? { knowledge_scribe: "conversations" as const }
    : undefined;
}
