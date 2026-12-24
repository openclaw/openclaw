import type { AgentMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import { readSessionTranscriptVisibleMessageDelta } from "openclaw/plugin-sdk/session-transcript-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  resolveCodexHistoryTarget,
  type CodexMirroredSessionHistoryTarget,
} from "./session-history.js";

const RECEIPT_PAGE_BYTES = 4 * 1024 * 1024;
const MAX_RECEIPT_BYTES = 64 * 1024 * 1024;
/** Truncated details list at most this many of their original keys. */
const MAX_LISTED_DETAIL_KEYS = 40;
const DISPATCH_TOOLS = new Set(["dispatch_action", "tool_call"]);
const UNSETTLED_REASONS = new Set<unknown>(["missing_tool_result", "outcome-unknown"]);
const UNSETTLED_STATUSES = new Set<unknown>([
  "running",
  "started",
  "queued",
  "pending",
  "approval-pending",
  "skipped",
  "waiting",
  "inProgress",
  "in_progress",
  "interrupted",
  "unknown",
  "accepted",
  "yielded",
  "already_pending",
]);

/** Fields that mark a receipt unfinished and are lost when its details are saved truncated. */
const UNSETTLED_KEYS = ["reason", "sentBeforeError", "pending"];

function isUnsettled(details: Record<string, unknown> | undefined): boolean {
  return (
    UNSETTLED_STATUSES.has(details?.status) ||
    UNSETTLED_REASONS.has(details?.reason) ||
    details?.sentBeforeError === true ||
    (Array.isArray(details?.pending) && details.pending.length > 0)
  );
}

/** Takes the saved result: model history has already dropped its details. */
export function isSettledToolResult(
  message: Extract<AgentMessage, { role: "toolResult" }>,
): boolean {
  const details = asOptionalRecord(message.details);
  const output = asOptionalRecord(asOptionalRecord(Reflect.get(message, "__openclaw"))?.toolOutput);
  if (
    isUnsettled(details) ||
    details?.openclawSyntheticMissingToolResult === true ||
    output?.outcome === "unknown"
  ) {
    return false;
  }
  const dispatched = DISPATCH_TOOLS.has(message.toolName);
  if (details?.persistedDetailsTruncated === true) {
    // Oversized details are saved without these fields or the dispatched target's receipt.
    const keys = details.originalDetailKeys;
    return (
      !dispatched &&
      Array.isArray(keys) &&
      keys.length < MAX_LISTED_DETAIL_KEYS &&
      !UNSETTLED_KEYS.some((key) => keys.includes(key))
    );
  }
  return !(dispatched && isUnsettled(asOptionalRecord(asOptionalRecord(details?.result)?.details)));
}

/** Ids can be reused by other turns, so a call is its id and the time of the message that made it. */
export function codexToolCallKey(message: AgentMessage, id: string): string {
  return `${message.timestamp}:${id}`;
}

/**
 * Whether every saved result of these calls is final. Replay keeps one result per call, so a
 * later conflicting one is only visible here.
 */
export async function areCodexToolCallsSettled(
  target: CodexMirroredSessionHistoryTarget,
  calls: ReadonlySet<string>,
): Promise<boolean> {
  const resolved = await resolveCodexHistoryTarget(target);
  if (resolved.kind !== "sqlite") {
    return false;
  }
  const open = new Map<string, string>();
  const settled = new Set<string>();
  let cursor: string | undefined;
  let maxBytes = RECEIPT_PAGE_BYTES;
  while (maxBytes <= MAX_RECEIPT_BYTES) {
    const page = await readSessionTranscriptVisibleMessageDelta({
      ...resolved.target,
      cursor,
      maxBytes,
    });
    if (page.kind !== "page") {
      return false;
    }
    for (const { message } of page.entries) {
      if (message.role === "assistant") {
        for (const part of message.content) {
          if (part.type !== "toolCall") {
            continue;
          }
          const call = codexToolCallKey(message, part.id);
          if (calls.has(call)) {
            open.set(part.id, call);
          } else {
            open.delete(part.id);
          }
        }
      } else if (message.role === "toolResult") {
        const call = open.get(message.toolCallId);
        if (call) {
          if (!isSettledToolResult(message)) {
            return false;
          }
          settled.add(call);
        }
      }
    }
    if (!page.hasMore) {
      return settled.size === calls.size;
    }
    cursor = page.cursor;
    maxBytes = page.requiredBytes ?? RECEIPT_PAGE_BYTES;
  }
  return false;
}
