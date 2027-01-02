import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import MarkdownIt from "markdown-it";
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
  const lines = prompt.split(/\r\n?|\n/);
  const standalone: string[] = [];
  const section: string[] = [];
  const legacy: string[] = [];
  let inSettings = false;
  for (const token of new MarkdownIt().parse(prompt, {})) {
    if (!token.map) {
      continue;
    }
    const [start, end] = token.map;
    if (token.type === "list_item_open" && token.level === 1) {
      (inSettings ? section : standalone).push(lines[start].trim());
    } else if (token.type === "paragraph_open" && token.level === 0) {
      for (const line of lines.slice(start, end)) {
        if (line.trim() === "Settings:") {
          inSettings = true;
        } else if (line.trim() === "Steps:") {
          inSettings = false;
        }
      }
    } else if (token.type === "code_block" && token.level === 0) {
      const block = token.content.trimEnd().split("\n");
      if (block.every((line) => /^- (Conversations|Each run):/.test(line) || !line.trim())) {
        legacy.push(...block.map((line) => line.trim()));
      }
    }
  }
  function entries(pattern: RegExp) {
    for (const group of [section, standalone, legacy]) {
      const matches = group.filter((line) => pattern.test(line));
      if (matches.length) {
        return matches;
      }
    }
    return [];
  }
  const scopes = [...new Set(entries(/^- Conversations:/))];
  const settings =
    /^- Conversations: (active only|active and archived), (from any time|from the last (30|90) days|from today on \(new conversations only\))\.$/.exec(
      scopes.length === 1 ? scopes[0] : "",
    );
  if (!settings) {
    throw new ConversationScribeScopeError();
  }
  const limit = /^- Each run: learn up to (\d+) pending conversations\.[ \t]*$/;
  const firstLimit = entries(limit)[0];
  return {
    activeOnly: settings[1] === "active only",
    range: settings[2],
    days: settings[3],
    batch: firstLimit ? Number(limit.exec(firstLimit)?.[1]) : 0,
  };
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
