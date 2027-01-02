import { safeParseJsonRecord } from "@openclaw/normalization-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { unwrapToolCallForDisplay } from "../agents/tool-display-call.js";
import { readTranscriptDisplayPosition } from "../chat/transcript-display-position.js";
import { isDashboardSessionKey } from "../sessions/session-key-utils.js";
import { extractTextFromChatContent } from "./chat-content.js";

export type SubagentCompletion = {
  runId: string;
  sessionKey: string;
  label?: string;
  outcome?: SubagentCompletionOutcome;
};

export const SUBAGENT_COMPLETION_OUTCOMES = [
  "failed",
  "interrupted",
  "killed",
  "timeout",
  "update",
] as const;
type SubagentCompletionOutcome = (typeof SUBAGENT_COMPLETION_OUTCOMES)[number];

function readOutcome(value: unknown): SubagentCompletionOutcome | undefined {
  return SUBAGENT_COMPLETION_OUTCOMES.find((outcome) => outcome === value);
}

export function subagentCompletionForOutcome(
  child: { runId: string; sessionKey: string; label?: string },
  status: string | undefined,
): SubagentCompletion | undefined {
  const outcome =
    status === "killed"
      ? "killed"
      : status === "timeout"
        ? "timeout"
        : status === "error"
          ? "failed"
          : undefined;
  return outcome || status === "ok" ? { ...child, ...(outcome ? { outcome } : {}) } : undefined;
}

export function readSubagentCompletions(value: unknown): SubagentCompletion[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((item) => {
    const record = asOptionalRecord(item);
    const runId = normalizeOptionalString(record?.runId);
    const sessionKey = normalizeOptionalString(record?.sessionKey);
    const label = normalizeOptionalString(record?.label);
    const outcome = readOutcome(record?.outcome);
    return runId && sessionKey && !isDashboardSessionKey(sessionKey)
      ? [{ runId, sessionKey, ...(label ? { label } : {}), ...(outcome ? { outcome } : {}) }]
      : [];
  });
}

export function isWaitingSubagentNotice(message: unknown): boolean {
  const notice = asOptionalRecord(message);
  const text = extractTextFromChatContent(notice?.content) ?? "";
  const waiting = asOptionalRecord(notice?.details)?.waiting;
  return Boolean(waiting ?? / needs? your input\. (?:Its|Their) /u.test(text));
}

export function isSubagentCompletionMessage(message: unknown): message is Record<string, unknown> {
  const record = asOptionalRecord(message);
  return (
    record?.role === "assistant" &&
    Array.isArray(record.content) &&
    record.content.some((block) => asOptionalRecord(block)?.type === "subagent_completion")
  );
}

export function messageSubagentCompletions(message: unknown): SubagentCompletion[] {
  return isSubagentCompletionMessage(message)
    ? readSubagentCompletions(message.subagentCompletions)
    : [];
}

export function subagentCompletionMessage(
  source: unknown,
  completions: readonly SubagentCompletion[],
  options: { timestamp?: number; derived?: boolean } = {},
) {
  const record = asOptionalRecord(source);
  const metadata = asOptionalRecord(record?.["__openclaw"]);
  const position = options.derived
    ? undefined
    : readTranscriptDisplayPosition(metadata?.transcriptPosition);
  const runId =
    normalizeOptionalString(metadata?.steerTargetRunId) ??
    normalizeOptionalString(metadata?.runId) ??
    normalizeOptionalString(record?.runId) ??
    normalizeOptionalString(record?.idempotencyKey)?.match(/^(.+):user$/)?.[1];
  return {
    role: "assistant",
    phase: "commentary",
    display: true,
    content: [{ type: "subagent_completion" }],
    timestamp: options.timestamp ?? record?.timestamp,
    subagentCompletions: completions,
    ...(runId ? { runId } : {}),
    __openclaw: {
      ...(position ? { transcriptPosition: position } : {}),
      ...(metadata?.id ? { id: metadata.id } : {}),
      ...(runId ? { runId } : {}),
      ...(metadata?.seq !== undefined ? { seq: metadata.seq } : {}),
    },
  };
}

function readCollection(value: unknown) {
  const result = asOptionalRecord(value);
  const details = asOptionalRecord(result?.details);
  const text =
    typeof value === "string"
      ? value
      : Array.isArray(result?.content)
        ? result.content
            .flatMap((block) => {
              const item = asOptionalRecord(block);
              return item?.type === "text" && typeof item.text === "string" ? [item.text] : [];
            })
            .join("\n")
        : undefined;
  const isCollection = (record: Record<string, unknown> | undefined) =>
    Array.isArray(record?.completed) || Array.isArray(record?.errors);
  return isCollection(result)
    ? result
    : isCollection(details)
      ? details
      : text
        ? safeParseJsonRecord(text)
        : undefined;
}

export function readCollectionErrorCount(value: unknown): number {
  const errors = readCollection(value)?.errors;
  return Array.isArray(errors) ? errors.length : 0;
}

export function readCollectedSubagentCompletions(value: unknown): SubagentCompletion[] {
  const parsed = readCollection(value);
  return readSubagentCompletions(
    Array.isArray(parsed?.completed)
      ? parsed.completed.flatMap((entry) => {
          const record = asOptionalRecord(entry);
          const outcome = readOutcome(record?.status);
          return record?.status === "done" ? [record] : outcome ? [{ ...record, outcome }] : [];
        })
      : [],
  );
}

export function preserveCollectedSubagentCompletions<T>(message: T): T {
  const record = asOptionalRecord(message);
  const role = typeof record?.role === "string" ? record.role.toLowerCase() : "";
  const name = record?.toolName ?? record?.tool_name ?? record?.name;
  if (
    asOptionalRecord(record?.["__openclaw"])?.catalogSource === true ||
    !["toolresult", "tool_result", "tool", "function"].includes(role) ||
    typeof name !== "string" ||
    unwrapToolCallForDisplay({ name }).name !== "agents_wait"
  ) {
    return message;
  }
  const retained = readSubagentCompletions(record?.subagentCompletions);
  const completions = retained.length ? retained : readCollectedSubagentCompletions(record);
  const errors =
    typeof record?.subagentCollectionErrors === "number"
      ? record.subagentCollectionErrors
      : readCollectionErrorCount(record);
  if (!completions.length && !errors) {
    return message;
  }
  const preserved = {
    ...record,
    ...(completions.length ? { subagentCompletions: completions } : {}),
    ...(errors ? { subagentCollectionErrors: errors } : {}),
  };
  // SAFETY: the record is the caller's message; adding facts keeps its shape.
  return preserved as T;
}
