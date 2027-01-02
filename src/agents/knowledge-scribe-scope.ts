import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { type FenceScanState, scanFenceSpans } from "../../packages/markdown-core/src/fences.js";
import { isDetachedCronSessionTarget } from "../cron/session-target.js";
import type { CronStoredJob } from "../cron/types.js";
import { AsyncContext } from "../shared/async-context.js";
import { findCodeRegions } from "../shared/text/code-ranges.js";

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
  const text: string[] = [];
  const indented: string[] = [];
  let cursor = 0;
  for (const region of findCodeRegions(prompt, { includeFenceBounds: true })) {
    if (region.block && (!region.fence || region.fence.closeStart !== undefined)) {
      if (!region.fence) {
        indented.push(prompt.slice(region.start, region.end));
      }
      text.push(prompt.slice(cursor, region.start));
      cursor = region.end;
    }
  }
  text.push(prompt.slice(cursor));
  function outsideFences(input: string) {
    const lines: string[] = [];
    let fence: FenceScanState = {};
    let base = "";
    for (const line of input.split(/\r?\n/)) {
      if (!fence.open) {
        const indent = line.slice(0, line.length - line.trimStart().length);
        base = indent.length > 3 || indent.includes("\t") ? indent : "";
      }
      const relative = line.startsWith(base) ? line.slice(base.length) : line;
      const scan = scanFenceSpans(relative + "\n", fence);
      if (!fence.open && !scan.state.open) {
        lines.push(line);
      }
      fence = scan.state;
    }
    return lines;
  }
  const lines = outsideFences(text.join("\n"));
  const fallback = indented.flatMap(outsideFences);
  // A list item can contain its own Settings and Steps example. Prefer the
  // outer block and only let Steps at its level close it.
  const outer = lines.findIndex((line) => /^Settings:\s*$/.test(line));
  const start = outer >= 0 ? outer : lines.findIndex((line) => /^ {1,3}Settings:\s*$/.test(line));
  const steps = outer >= 0 ? /^Steps:\s*$/ : /^ {0,3}Steps:\s*$/;
  const end = lines.findIndex((line, i) => i > start && steps.test(line));
  const section = start < 0 ? lines : lines.slice(start + 1, end < 0 ? undefined : end);
  function entries(pattern: RegExp) {
    const matches = (line: string) => pattern.test(line.trimStart());
    const local = section.filter(matches);
    const candidates = local.length ? local : lines.filter(matches);
    const topLevel = candidates.filter((line) => pattern.test(line));
    const selected = topLevel.length ? topLevel : candidates;
    return (selected.length ? selected : fallback.filter(matches)).map((line) => line.trim());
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
