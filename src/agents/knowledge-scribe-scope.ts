import type { CronStoredJob } from "../cron/types.js";
import { AsyncContext } from "../shared/async-context.js";

export const memoryImportResult = new AsyncContext<(complete: boolean, refusal?: string) => void>(
  Symbol.for("openclaw.memoryImportResult"),
);

export const conversationReadActivity = new WeakMap<
  object,
  { scan: object; activity: number | null }
>();

export function transferConversationReadActivity(source: unknown, target: unknown) {
  if (
    source &&
    typeof source === "object" &&
    target &&
    typeof target === "object" &&
    source !== target
  ) {
    const read = conversationReadActivity.get(source);
    if (read) {
      conversationReadActivity.set(target, read);
    }
  }
}

export const KNOWLEDGE_CONVERSATION_SCRIBE = "knowledge:scribe:conversations";

export type MemoryScribeSource = "memory-md" | "lancedb" | "daily-notes" | "sessions";
export type MemoryScribeSelection = {
  kind: "memory";
  sources: MemoryScribeSource[];
  privateOnly?: boolean;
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
  const keys = Object.keys(value);
  return (
    keys.length === (keys.includes("privateOnly") ? 3 : 2) &&
    (!("privateOnly" in value) || typeof value.privateOnly === "boolean") &&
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

export function isMemoryImportRequest(value: unknown): value is {
  requestId?: string;
  selection: MemoryScribeSelection;
  onResult: (complete: boolean, refusal?: string) => void;
} {
  return Boolean(
    value &&
    typeof value === "object" &&
    (!("requestId" in value) ||
      (typeof value.requestId === "string" &&
        value.requestId.length > 0 &&
        value.requestId.length <= 256)) &&
    "selection" in value &&
    isMemoryScribeSelection(value.selection) &&
    "onResult" in value &&
    typeof value.onResult === "function",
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

export function scribeStatusLine(text: string) {
  return text
    .split(/\n|(?<=[.!?])\s+(?=[*_`>]*scribe status\b)/i)
    .map((line) =>
      line
        .replace(/[*\x60>]/g, "")
        .trim()
        .replace(/^_+|_+$/g, ""),
    )
    .findLast((line) => /^Scribe status\s*:\s*(?:on|done|failed|needs[ -]attention)\b/i.test(line));
}
