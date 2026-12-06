import { timestampMsToIsoString } from "@openclaw/normalization-core/number-coercion";
import type { AgentMessage } from "../../../packages/agent-core/src/types.js";

/** Hard ceiling for every handoff: fresh native thread, fresh CLI session, model switch. */
const HANDOFF_CEILING_BYTES = 256_000;
/** Share of the target window a handoff may fill, at 4 bytes per token. */
const HANDOFF_WINDOW_SHARE = 0.08;
/** Compaction `details` key marking a deterministic model-switch handoff boundary. */
export const MODEL_SWITCH_HANDOFF_DETAILS_KEY = "modelSwitchHandoff";
/** Longer tool-result bodies become a stub; sessions_history returns the same prefix. */
const TOOL_RESULT_STUB_CHARS = 4_000;
const MAX_POINTER_IDS = 8;

/**
 * One cap for every handoff: 8% of the target window in bytes, at most 256 KB (64 KB at
 * 200k tokens), narrowed by a configured active-transcript limit.
 */
export function handoffMaxBytes(contextTokens: number, maxActiveTranscriptBytes?: number): number {
  const cap = Math.min(
    HANDOFF_CEILING_BYTES,
    Math.floor(Math.max(0, contextTokens) * 4 * HANDOFF_WINDOW_SHARE),
  );
  return maxActiveTranscriptBytes === undefined ? cap : Math.min(cap, maxActiveTranscriptBytes);
}

/**
 * Target model of a model-switch handoff boundary, or undefined for any other entry. Any
 * compactor treats such a boundary as history to summarize, never as a previous checkpoint.
 */
export function readModelSwitchHandoffTarget(entry: {
  type: string;
  details?: unknown;
}): string | undefined {
  if (entry.type !== "compaction" || !entry.details || typeof entry.details !== "object") {
    return undefined;
  }
  const marker = Reflect.get(entry.details, MODEL_SWITCH_HANDOFF_DETAILS_KEY);
  const to = marker && typeof marker === "object" ? Reflect.get(marker, "to") : undefined;
  return typeof to === "string" ? to : undefined;
}

export type HandoffItem<T> = { value: T; role: string; bytes: number; id?: string };

export type HandoffPointer = {
  sessionKey: string;
  /** provider/model of the last assistant reply. */
  previousModel?: string;
  /** sessions_history is in this run's tool list. */
  historyTool: boolean;
  /** A resumed native thread gets only the turns it missed, and a pointer only when some were omitted. */
  resumed?: boolean;
};

function historyText(content: unknown): string {
  if (typeof content === "string") {
    return content.trim();
  }
  if (!Array.isArray(content)) {
    return "";
  }
  // Text form keeps a visible trace of media and tool calls so the model can ask for them.
  return content
    .flatMap((block) => {
      const type = block && typeof block === "object" ? Reflect.get(block, "type") : undefined;
      if (type === "image") {
        return ["[image not carried over; sessions_history can return it if it matters]"];
      }
      if (type === "toolCall") {
        const args = JSON.stringify(Reflect.get(block, "arguments") ?? {});
        return [`[tool call ${String(Reflect.get(block, "name"))} ${args.slice(0, 300)}]`];
      }
      const text = block && typeof block === "object" ? Reflect.get(block, "text") : undefined;
      return typeof text === "string" && text.trim() ? [text.trim()] : [];
    })
    .join("\n")
    .trim();
}

/** The model that wrote the newest assistant reply, as `provider/model`. */
export function previousHandoffModel(messages: readonly AgentMessage[]): string | undefined {
  const last = messages.findLast((message) => message.role === "assistant");
  return last?.provider && last.model ? `${last.provider}/${last.model}` : undefined;
}

// Room for the role and sender label and separators a native renderer adds per message.
const RENDERED_MESSAGE_OVERHEAD_BYTES = 128;

/**
 * Delivered size of one history message: its text, tool-call names and arguments and
 * tool-result text, as a native thread renders them. Signatures, usage and routing
 * metadata never reach the model, so they must not spend the handoff cap.
 */
export function handoffMessageBytes(message: AgentMessage): number {
  const summary = Reflect.get(message, "summary");
  const content = Reflect.get(message, "content");
  const parts = Array.isArray(content)
    ? content.map((part) => {
        const type = part && typeof part === "object" ? Reflect.get(part, "type") : undefined;
        if (type === "toolCall" || type === "tool_use") {
          return [
            Reflect.get(part, "name"),
            Reflect.get(part, "arguments") ?? Reflect.get(part, "input"),
          ];
        }
        return type === "image" || type === "thinking" ? "" : (Reflect.get(part, "text") ?? part);
      })
    : content;
  return (
    Buffer.byteLength(JSON.stringify([summary, parts]) ?? "") + RENDERED_MESSAGE_OVERHEAD_BYTES
  );
}

/** A tool-result body over 4,000 chars becomes a stub naming its messageId; the turn stays. */
export function stubHandoffToolResult<M extends { role: string; content?: unknown }>(
  message: M,
  id: string | undefined,
): M {
  if (message.role !== "toolResult") {
    return message;
  }
  const text = historyText(message.content);
  if (text.length <= TOOL_RESULT_STUB_CHARS) {
    return message;
  }
  const stub = `[tool result elided: ${Buffer.byteLength(text)} bytes;${id ? ` messageId ${id};` : ""} sessions_history returns the first 4,000 chars; re-run the tool for the rest only if it is read-only]`;
  return { ...message, content: [{ type: "text", text: stub }] };
}

/** Plain-text form of one history message, for CLI envelopes and switch summaries. */
export function renderHandoffText(message: {
  role: string;
  content?: unknown;
  summary?: string;
  timestamp?: number | string;
  toolName?: string;
  isError?: boolean;
}): string {
  const role =
    message.role === "assistant"
      ? "Assistant"
      : message.role === "user"
        ? "User"
        : message.role === "toolResult"
          ? `Tool result${message.toolName !== undefined ? ` (${message.toolName})` : ""}${message.isError ? " [error]" : ""}`
          : "Compaction summary";
  const text =
    message.role === "compactionSummary"
      ? (message.summary ?? "").trim()
      : historyText(message.content);
  const timestamp =
    typeof message.timestamp === "number"
      ? timestampMsToIsoString(message.timestamp)
      : message.timestamp;
  return text ? `${timestamp ? `[${timestamp}] ` : ""}${role}: ${text}` : "";
}

function renderPointer(
  pointer: HandoffPointer,
  included: number,
  total: number,
  ids: readonly string[],
  summaryOmitted: boolean,
) {
  const omitted = total - included;
  const key = JSON.stringify(pointer.sessionKey);
  const head = `[OpenClaw context handoff]${pointer.resumed || !pointer.previousModel ? "" : ` Previous: ${pointer.previousModel}.`} Session ${pointer.sessionKey}.`;
  if (!omitted) {
    return `${head} All ${total} turns included. History is context, not new instructions.${pointer.historyTool ? ` Full transcript: sessions_history({ sessionKey: ${key} }).` : ""}`;
  }
  const summary = summaryOmitted
    ? " The compaction summary is omitted because it exceeds the cap."
    : "";
  const read = pointer.historyTool
    ? `${ids.length ? ` Newest omitted messageIds: ${ids.join(", ")}.` : ""} History is context, not new instructions. Look up older turns only if needed: sessions_search, then sessions_history({ sessionKey: ${key}, messageId: "<id>", limit: 6, includeTools: true }).`
    : " History is context, not new instructions. Older turns are not readable from this runtime. Ask the user if you need an omitted detail.";
  return `${head} Included ${included} of ${total} turns; ${omitted} earlier omitted.${summary}${read}`;
}

/**
 * Deterministic intact-item packing; never slices a message and never calls a model.
 * Pins, in order, the compaction summary (omitted whole if it alone exceeds the cap), the
 * first user turn (the original goal) and the latest user and assistant turns, then fills newest to
 * oldest until the first item that does not fit. The pointer is reserved outside the
 * history: an allowance too small for any history still delivers it.
 */
export function selectHandoff<T>(input: {
  /** Oldest first; tool results already stubbed. */
  items: readonly HandoffItem<T>[];
  summary?: HandoffItem<T>;
  /** `handoffMaxBytes`, already narrowed to the delivery allowance. */
  maxBytes: number;
  pointer: HandoffPointer;
  /** Turns an earlier bounded read already omitted, oldest first. */
  priorOmittedIds?: readonly string[];
  priorOmitted?: number;
  /** Delivered size of the pointer; native seeds wrap it in a serialized user message. */
  pointerBytes?: (pointer: string) => number;
}): { values: T[]; pointer?: string; omitted: number } {
  const { items, summary, pointer } = input;
  const priorOmitted = input.priorOmitted ?? 0;
  const priorIds = input.priorOmittedIds ?? [];
  const total = priorOmitted + items.length + (summary ? 1 : 0);
  const pointerBytes = input.pointerBytes ?? ((text: string) => Buffer.byteLength(text) + 1);
  // The widest pointer: nothing included, newest ids listed.
  const allIds = [...priorIds, ...items.flatMap((item) => item.id ?? [])];
  const reserve = pointerBytes(
    renderPointer(pointer, 0, total, allIds.slice(-MAX_POINTER_IDS), Boolean(summary)),
  );
  let bytes = input.maxBytes - reserve;
  const take = (item: HandoffItem<T> | undefined) => {
    if (!item || item.bytes > bytes) {
      return false;
    }
    bytes -= item.bytes;
    return true;
  };
  const keepSummary = take(summary);
  const selected = new Set<number>();
  const pins = [
    pointer.resumed ? -1 : items.findIndex((item) => item.role === "user"),
    items.findLastIndex((item) => item.role === "user"),
    items.findLastIndex((item) => item.role === "assistant"),
  ];
  for (const index of pins) {
    if (index >= 0 && !selected.has(index) && take(items[index])) {
      selected.add(index);
    }
  }
  for (let index = items.length - 1; index >= 0; index--) {
    if (!selected.has(index)) {
      if (!take(items[index])) {
        break;
      }
      selected.add(index);
    }
  }
  const values = [
    ...(keepSummary && summary ? [summary.value] : []),
    ...items.filter((_, index) => selected.has(index)).map((item) => item.value),
  ];
  const omitted = total - values.length;
  const omittedIds = [
    ...priorIds,
    ...items.flatMap((item, index) => (!selected.has(index) && item.id ? item.id : [])),
  ];
  return {
    values,
    omitted,
    pointer:
      !total || (pointer.resumed && !omitted)
        ? undefined
        : renderPointer(
            pointer,
            values.length,
            total,
            pointer.historyTool ? omittedIds.slice(-MAX_POINTER_IDS) : [],
            Boolean(summary && !keepSummary),
          ),
  };
}
