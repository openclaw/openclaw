import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { CronStoredJob } from "../cron/types.js";

export const KNOWLEDGE_CONVERSATION_SCRIBE = "knowledge:scribe:conversations";

export type MemoryScribeSource = "memory-md" | "lancedb" | "daily-notes" | "sessions";
export type MemoryScribeSelection = {
  kind: "memory";
  sources: MemoryScribeSource[];
  automatic?: true;
  instructionsFromInput?: true;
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
    Object.keys(value).length ===
      2 + Number("automatic" in value) + Number("instructionsFromInput" in value) &&
    Object.keys(value).every((key) =>
      ["kind", "sources", "automatic", "instructionsFromInput"].includes(key),
    ) &&
    (!Object.hasOwn(value, "automatic") || ("automatic" in value && value.automatic === true)) &&
    (!Object.hasOwn(value, "instructionsFromInput") ||
      ("instructionsFromInput" in value &&
        value.instructionsFromInput === true &&
        "automatic" in value &&
        value.automatic === true)) &&
    Array.isArray(sources) &&
    sources.length > 0 &&
    sources.length <= 4 &&
    (!sources.includes("lancedb") || sources.includes("memory-md")) &&
    sources.every(
      (source) =>
        source === "memory-md" ||
        source === "lancedb" ||
        source === "daily-notes" ||
        source === "sessions",
    ) &&
    new Set(sources).size === sources.length
  );
}

export function normalizeStoredMemoryScribeSelection(value: unknown): MemoryScribeSelection {
  const record = asOptionalRecord(value);
  const sources = record?.sources;
  const normalized = Array.isArray(sources)
    ? { ...record, sources: sources.filter((source) => source !== "dreams") }
    : value;
  if (!isMemoryScribeSelection(normalized)) {
    if (
      record?.kind === "memory" &&
      Array.isArray(sources) &&
      sources.length > 0 &&
      sources.every((source) => source === "dreams")
    ) {
      throw new Error(
        "The selected diary is no longer available. Choose another source in Knowledge.",
      );
    }
    throw new Error(
      "The saved Memory import selection is unavailable. Start again from Knowledge → Scribes.",
    );
  }
  return { ...normalized, sources: [...normalized.sources] };
}

export function readRecordedMemoryScribeSelection(
  metadata: unknown,
): MemoryScribeSelection | undefined {
  const record = asOptionalRecord(metadata);
  if (
    !record ||
    ![
      "knowledgeMemorySources",
      "knowledgeMemoryAutomatic",
      "knowledgeMemoryInstructionsFromInput",
    ].some((key) => Object.hasOwn(record, key))
  ) {
    return undefined;
  }
  const selection = {
    kind: "memory",
    sources: record.knowledgeMemorySources,
    ...(Object.hasOwn(record, "knowledgeMemoryAutomatic") && {
      automatic: record.knowledgeMemoryAutomatic,
    }),
    ...(Object.hasOwn(record, "knowledgeMemoryInstructionsFromInput") && {
      instructionsFromInput: record.knowledgeMemoryInstructionsFromInput,
    }),
  };
  return normalizeStoredMemoryScribeSelection(selection);
}

export function isAutomaticMemoryImport(value: unknown): value is MemoryScribeSelection & {
  automatic: true;
} {
  return isMemoryScribeSelection(value) && value.automatic === true;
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
