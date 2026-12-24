import type { AgentMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import { readSessionTranscriptVisibleMessageDelta } from "openclaw/plugin-sdk/session-transcript-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  resolveCodexHistoryTarget,
  type CodexMirroredSessionHistoryTarget,
} from "./session-history.js";

type ToolResultMessage = Extract<AgentMessage, { role: "toolResult" }>;

const RECEIPT_PAGE_BYTES = 4 * 1024 * 1024;
const MAX_RECEIPT_BYTES = 64 * 1024 * 1024;
const FILE_CONTENT_TOOLS = new Set(["ls", "read"]);

export function canShortenToolResult(message: ToolResultMessage): boolean {
  const details = asOptionalRecord(message.details);
  const output = asOptionalRecord(asOptionalRecord(Reflect.get(message, "__openclaw"))?.toolOutput);
  return (
    FILE_CONTENT_TOOLS.has(message.toolName) &&
    output?.outcome !== "unknown" &&
    details?.status === undefined &&
    details?.reason === undefined &&
    details?.openclawSyntheticMissingToolResult !== true
  );
}

export function codexToolCallKey(message: AgentMessage, id: string): string {
  return `${message.timestamp}:${id}`;
}

export async function canShortenCodexToolResults(
  target: CodexMirroredSessionHistoryTarget,
  calls: ReadonlySet<string>,
): Promise<boolean> {
  const resolved = await resolveCodexHistoryTarget(target);
  if (resolved.kind !== "sqlite") {
    return false;
  }
  const open = new Map<string, string>();
  const checked = new Set<string>();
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
          if (!canShortenToolResult(message)) {
            return false;
          }
          checked.add(call);
        }
      }
    }
    if (!page.hasMore) {
      return checked.size === calls.size;
    }
    cursor = page.cursor;
    maxBytes = page.requiredBytes ?? RECEIPT_PAGE_BYTES;
  }
  return false;
}
