import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { isDetachedCronSessionTarget } from "../cron/session-target.js";
import type { CronStoredJob } from "../cron/types.js";
import { AsyncContext } from "../shared/async-context.js";

export const memoryImportResult = new AsyncContext<(complete: boolean, refusal?: string) => void>(
  Symbol.for("openclaw.memoryImportResult"),
);

export type LearningProgress = {
  report?: string;
  advanced?: boolean;
  remaining?: number;
  incomplete?: number;
};
export const learningProgress = new AsyncContext<LearningProgress>(
  Symbol.for("openclaw.learningProgress"),
);

export const conversationReadActivity = new WeakMap<
  object,
  { scan: object; activity: number | null; bounded?: boolean; timestamps?: number[] }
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

export function keepsLearning(job: {
  declarationKey?: unknown;
  sessionTarget?: unknown;
  payload?: unknown;
  schedule?: unknown;
  trigger?: unknown;
  pacing?: unknown;
}) {
  if (
    job.declarationKey !== KNOWLEDGE_CONVERSATION_SCRIBE ||
    typeof job.sessionTarget !== "string" ||
    !isDetachedCronSessionTarget(job.sessionTarget) ||
    job.trigger ||
    job.pacing ||
    asOptionalRecord(job.schedule)?.kind !== "cron"
  ) {
    return false;
  }
  const payload = asOptionalRecord(job.payload);
  const message = payload?.kind === "agentTurn" ? payload.message : undefined;
  return (
    typeof message === "string" &&
    message.includes(
      "\n- Keep caught up: continue while work remains and wake on new chat activity.\n",
    ) &&
    /\n- Conversations: (?:active only|active and archived), from any time\.\n/.test(message)
  );
}

export const KNOWLEDGE_CONVERSATION_SCRIBE = "knowledge:scribe:conversations";

export type MemoryScribeSource = "memory-md" | "lancedb" | "daily-notes";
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
    (!sources.includes("lancedb") || sources.includes("memory-md")) &&
    sources.every(
      (source) => source === "memory-md" || source === "lancedb" || source === "daily-notes",
    ) &&
    new Set(sources).size === sources.length
  );
}

export function isMemoryImportRequest(value: unknown): value is {
  selection: MemoryScribeSelection;
  onResult: (complete: boolean, refusal?: string) => void;
} {
  return Boolean(
    value &&
    typeof value === "object" &&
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

type PluginScribe = {
  pluginId: string;
  connections: string[];
  reading?: boolean;
  readSucceeded?: boolean;
  readings: Set<string>;
  pending: Set<string>;
};

export const scheduledScribe = new AsyncContext<{ plugin?: PluginScribe }>(
  Symbol.for("openclaw.scheduledScribe"),
);

export function scheduledKnowledgeScribeBindings(
  job?: Pick<CronStoredJob, "declarationKey" | "payload"> & { createdAtMs?: number },
) {
  if (job?.payload.kind !== "agentTurn") {
    return undefined;
  }
  const prefix = "knowledge:scribe:plugin-";
  if (job.declarationKey?.startsWith(prefix)) {
    const [pluginId = "", connections = "", ...store] = job.declarationKey
      .slice(prefix.length)
      .split(":");
    return {
      knowledge_plugin_corrections: {
        pluginId,
        connections: connections.split(","),
        binding: store.join(":"),
        readSucceeded: false,
        readings: new Set<string>(),
        pages: new Map<string, { sha256: string; attribution: string; source?: string }>(),
        refs: new Map<string, string>(),
        pending: new Set<string>(),
      },
    };
  }
  return job.declarationKey === KNOWLEDGE_CONVERSATION_SCRIBE
    ? {
        knowledge_scribe: "conversations" as const,
        ...(keepsLearning(job) ? { knowledge_adaptive_read: true } : {}),
        ...(typeof job.createdAtMs === "number" &&
        Number.isFinite(job.createdAtMs) &&
        job.payload.message.includes("from today on (new conversations only)")
          ? { knowledge_scribe_started_at: job.createdAtMs }
          : {}),
      }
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
