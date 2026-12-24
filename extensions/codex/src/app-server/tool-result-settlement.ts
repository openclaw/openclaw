import type { AgentMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import { readSessionTranscriptVisibleMessageDelta } from "openclaw/plugin-sdk/session-transcript-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { sliceUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import {
  resolveCodexHistoryTarget,
  type CodexMirroredSessionHistoryTarget,
} from "./session-history.js";

type ToolResultMessage = Extract<AgentMessage, { role: "toolResult" }>;

const RECEIPT_PAGE_BYTES = 4 * 1024 * 1024;
const MAX_RECEIPT_BYTES = 64 * 1024 * 1024;
const MAX_REPLAYED_RESULT_CHARS = 8_000;
const SHORTENED_RESULT_EDGE_CHARS = 1_000;
const DISPATCH_TOOLS = new Set(["dispatch_action", "tool_call"]);
const CONTENT_TOOLS = new Set<unknown>([
  "ls",
  "memory_get",
  "memory_search",
  "pdf",
  "read",
  "skills_read",
  "web_fetch",
  "web_search",
  "x_search",
]);
const COMMAND_TOOLS = new Set<unknown>(["bash", "exec", "process"]);
const PROCESS_NOTE_TOOLS = new Set<unknown>(["exec", "process"]);
const PROCESS_NOTES = [
  ["Still running: pid ", "their later output is discarded."],
  ["OpenClaw could not confirm that every process", "for long-running services."],
] as const;

export function resolveToolResultCut(message: ToolResultMessage) {
  const text = message.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n");
  if (text.length <= MAX_REPLAYED_RESULT_CHARS) {
    return undefined;
  }
  return {
    text,
    start: sliceUtf16Safe(text, 0, SHORTENED_RESULT_EDGE_CHARS).length,
    end: text.length - sliceUtf16Safe(text, -SHORTENED_RESULT_EDGE_CHARS).length,
  };
}

function cutsProcessNote(message: ToolResultMessage): boolean {
  const cut = resolveToolResultCut(message);
  if (!cut) {
    return false;
  }
  return PROCESS_NOTES.some(([first, last]) => {
    let from = cut.text.indexOf(first);
    while (from !== -1 && from < cut.end) {
      const close = cut.text.indexOf(last, from);
      const to = close === -1 ? cut.text.length : close + last.length;
      if (to > cut.start) {
        return true;
      }
      from = cut.text.indexOf(first, to);
    }
    return false;
  });
}

function resolveReceipt(message: ToolResultMessage) {
  const details = asOptionalRecord(message.details);
  if (!DISPATCH_TOOLS.has(message.toolName)) {
    return { toolName: message.toolName, details };
  }
  return {
    toolName: asOptionalRecord(details?.tool)?.name,
    details: asOptionalRecord(asOptionalRecord(details?.result)?.details),
  };
}

export function canShortenToolResult(message: ToolResultMessage): boolean {
  const { toolName, details } = resolveReceipt(message);
  const output = asOptionalRecord(asOptionalRecord(Reflect.get(message, "__openclaw"))?.toolOutput);
  const status = details?.status;
  if (
    output?.outcome === "unknown" ||
    details?.openclawSyntheticMissingToolResult === true ||
    details?.reason !== undefined ||
    (typeof status === "string" &&
      status !== "completed" &&
      status !== "failed" &&
      !(status === "ok" && CONTENT_TOOLS.has(toolName)))
  ) {
    return false;
  }
  if (CONTENT_TOOLS.has(toolName)) {
    return true;
  }
  const detailKeys = details?.originalDetailKeys;
  return (
    COMMAND_TOOLS.has(toolName) &&
    !(details?.persistedDetailsTruncated === true && status === undefined) &&
    details?.sessions === undefined &&
    !(Array.isArray(detailKeys) && detailKeys.includes("sessions")) &&
    !(PROCESS_NOTE_TOOLS.has(toolName) && cutsProcessNote(message))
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
