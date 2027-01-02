import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { parseFenceSpans } from "../../packages/markdown-core/src/fences.js";
import { isDetachedCronSessionTarget } from "../cron/session-target.js";
import type { CronStoredJob } from "../cron/types.js";
import { AsyncContext } from "../shared/async-context.js";

export class ConversationScribeScopeError extends Error {
  constructor() {
    super(
      scheduledScribe.getStore()
        ? "Unsupported conversation scope. Open Knowledge → Scribes. If Upgrade automation… is shown, use it first. Then use Settings → Reset… or Replace with new… to restore a supported time range."
        : "Unsupported conversation scope. Open Knowledge → Scribes and choose Start again… with a supported time range.",
    );
  }
}

export function readConversationScribeScope(prompt: string) {
  const parts: string[] = [];
  let offset = 0;
  for (const fence of parseFenceSpans(prompt)) {
    parts.push(prompt.slice(offset, fence.start));
    offset = fence.end;
  }
  parts.push(prompt.slice(offset));
  const text = parts.join("\n");
  const block = /^[ \t]*Settings:[ \t]*\r?\n((?:[ \t]*\r?\n|[ \t]*-[^\r\n]*(?:\r?\n|$))*)/m.exec(
    text,
  );
  const lines = (block?.[1] ?? text)
    .split(/\r?\n/)
    .filter((line) => line.trimStart().startsWith("- Conversations:"));
  const settings =
    /^[ \t]*- Conversations: (active only|active and archived), (from any time|from the last (30|90) days|from today on \(new conversations only\))\.[ \t]*$/m.exec(
      lines.length === 1 ? lines[0] : "",
    );
  if (!settings) {
    throw new ConversationScribeScopeError();
  }
  return settings;
}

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

export const scheduledScribe = new AsyncContext<boolean>(Symbol.for("openclaw.scheduledScribe"));

export function scheduledKnowledgeScribeBindings(
  job?: Pick<CronStoredJob, "declarationKey" | "payload"> & { createdAtMs?: number },
) {
  return job?.declarationKey === KNOWLEDGE_CONVERSATION_SCRIBE && job.payload.kind === "agentTurn"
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
