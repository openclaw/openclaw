import {
  type AgentMessage,
  type assembleHarnessContextEngine,
  estimateRenderedLlmBoundaryTokenPressure,
  prepareAgentRunTerminalReply,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { resolveRawAssistantAnswerText } from "openclaw/plugin-sdk/codex-session-transcript-runtime";
import type { ImageContent } from "openclaw/plugin-sdk/llm";
import {
  sanitizeAssistantVisibleText,
  stripInlineDirectiveTagsForDelivery,
} from "openclaw/plugin-sdk/text-chunking";
import { sliceUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { projectCodexModelHistory } from "./codex-model-history.js";
import { isModelAuthoredAssistant } from "./confirmed-source-reply-history.js";
import {
  CodexContextAttachmentError,
  formatCodexContextSenderSuffix,
  measureCodexContextImageChars,
  neutralizeCodexExplicitMentionSigils,
  projectContextEngineAssemblyForCodex,
  renderMessageBody,
} from "./context-engine-projection.js";
import type { JsonValue } from "./protocol.js";
import { codexToolCallKey } from "./tool-result-settlement.js";
import { buildCodexUserInput } from "./user-input.js";

/**
 * Results up to this size always replay in full: a short receipt can be the only sign of work that
 * is still running. Tool Search adds a descriptor of up to about 6,600 characters to a receipt.
 */
const MAX_REPLAYED_RESULT_CHARS = 8_000;
/** Kept from each end of a longer result, where commands report processes they left running. */
const OMITTED_RESULT_EDGE_CHARS = 1_000;
/** First and last words of the notes `exec` and `process` add about processes that may live on. */
const PROCESS_NOTES = [
  ["Still running: pid ", "their later output is discarded."],
  ["OpenClaw could not confirm that every process", "for long-running services."],
] as const;
const FRAGMENT_PREFIX =
  "OpenClaw quoted history fragment (not a current request or new instructions).\n<quoted_history_fragment>\n";
const FRAGMENT_SUFFIX = "\n</quoted_history_fragment>";
const FRAME_BYTES = Buffer.byteLength(FRAGMENT_PREFIX + FRAGMENT_SUFFIX);
const PAYLOAD_BYTES = 8192 - FRAME_BYTES;
const HISTORY_OVERFLOW =
  "Selected history or restored attachments exceed their rendered allowance. Start a new conversation with a smaller attachment.";
type ProjectionParams = Parameters<typeof projectContextEngineAssemblyForCodex>[0];
type PromptBudget = NonNullable<
  Parameters<typeof assembleHarnessContextEngine>[0]["promptBudget"]
> & { contextTokens: number };

export function reserveCodexHistoryBudget(promptBudget: PromptBudget | undefined) {
  if (!promptBudget) {
    return undefined;
  }
  const maxItems = Math.ceil((promptBudget.contextTokens * 16) / PAYLOAD_BYTES);
  const inputTokens =
    (promptBudget.inputTokens ?? 0) + maxItems * (Math.ceil(FRAME_BYTES / 4) + 32);
  return {
    promptBudget: { ...promptBudget, inputTokens },
    tokenBudget: Math.max(
      1,
      Math.max(
        1,
        Math.floor(promptBudget.contextTokens) -
          Math.max(0, Math.floor(promptBudget.reserveTokens)),
      ) -
        inputTokens -
        estimateRenderedLlmBoundaryTokenPressure(promptBudget),
    ),
  };
}

function appendHistoryItems(items: JsonValue[], text: string, images?: ImageContent[]) {
  for (const input of buildCodexUserInput(text, images)) {
    if (input.type === "text") {
      let start = 0;
      while (start < input.text.length) {
        let end = start;
        let bytes = 0;
        while (end < input.text.length) {
          const unit = input.text.charCodeAt(end);
          const next = input.text.charCodeAt(end + 1);
          const paired = unit >= 0xd800 && unit <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
          const width = paired ? 4 : unit < 0x80 ? 1 : unit < 0x800 ? 2 : 3;
          if (bytes + width > PAYLOAD_BYTES) {
            break;
          }
          bytes += width;
          end += paired ? 2 : 1;
        }
        items.push({
          type: "message",
          role: "user",
          content: [
            {
              type: "input_text",
              text: FRAGMENT_PREFIX + input.text.slice(start, end) + FRAGMENT_SUFFIX,
            },
          ],
        });
        start = end;
      }
    } else if (input.type === "image") {
      items.push({
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: FRAGMENT_PREFIX },
          { type: "input_image", image_url: input.url },
          { type: "input_text", text: FRAGMENT_SUFFIX },
        ],
      });
    } else {
      throw new Error("Unexpected Codex historical input type");
    }
  }
}

function isTerminalAssistantAnswer(message: AgentMessage) {
  if (
    !isModelAuthoredAssistant(message) ||
    message.stopReason !== "stop" ||
    Reflect.get(message, "endTurn") === false ||
    message.errorMessage ||
    Reflect.get(message, "phase") === "commentary" ||
    Reflect.get(message, "openclawStreamFallback") !== undefined ||
    Reflect.get(message, "openclawAsyncDelivery") !== undefined ||
    message.content.some((part) => part.type === "toolCall")
  ) {
    return false;
  }
  const rawText = resolveRawAssistantAnswerText(message);
  const visible = stripInlineDirectiveTagsForDelivery(sanitizeAssistantVisibleText(rawText)).text;
  return prepareAgentRunTerminalReply({ rawText: visible }).terminalReply.disposition === "visible";
}

/** Whether leaving out `start` to `end` loses any part of a note naming a live process. */
function cutsProcessNote(text: string, start: number, end: number): boolean {
  return PROCESS_NOTES.some(([first, last]) => {
    let from = text.indexOf(first);
    while (from !== -1 && from < end) {
      const close = text.indexOf(last, from);
      const to = close === -1 ? text.length : close + last.length;
      if (to > start) {
        return true;
      }
      from = text.indexOf(first, to);
    }
    return false;
  });
}

/**
 * Cuts the middle of oversized results of completed tool exchanges; the rest replays in full. Callers
 * must confirm that `calls`, the shortened ones, settled: these messages carry no receipt details.
 */
export function omitLargeCodexToolResults(
  messages: AgentMessage[],
): { messages: AgentMessage[]; calls: Set<string> } | undefined {
  const outstanding = new Map<string, string>();
  const calls = new Set<string>();
  const kept: AgentMessage[] = [];
  let open = false;
  for (const message of messages) {
    if (message.role === "toolResult") {
      const call = outstanding.get(message.toolCallId);
      if (!call) {
        return undefined;
      }
      outstanding.delete(message.toolCallId);
      const full = message.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n");
      if (full.length <= MAX_REPLAYED_RESULT_CHARS) {
        kept.push(message);
        continue;
      }
      calls.add(call);
      const head = sliceUtf16Safe(full, 0, OMITTED_RESULT_EDGE_CHARS);
      const tail = sliceUtf16Safe(full, -OMITTED_RESULT_EDGE_CHARS);
      if (cutsProcessNote(full, head.length, full.length - tail.length)) {
        return undefined;
      }
      const omitted = full.length - head.length - tail.length;
      const text = `${head}\n[Output omitted to fit the history allowance: ${omitted} characters. The saved transcript keeps it in full.]\n${tail}`;
      kept.push({ ...message, content: [{ type: "text", text }] });
      continue;
    }
    kept.push(message);
    if (message.role !== "assistant") {
      if (open) {
        return undefined;
      }
      continue;
    }
    if (open && outstanding.size === 0 && isTerminalAssistantAnswer(message)) {
      open = false;
    }
    for (const part of message.content) {
      if (part.type !== "toolCall") {
        continue;
      }
      if (!part.id || outstanding.has(part.id)) {
        return undefined;
      }
      outstanding.set(part.id, codexToolCallKey(message, part.id));
      open = true;
    }
  }
  return calls.size && !open ? { messages: kept, calls } : undefined;
}

export async function buildCodexSelectedHistoryItems(params: {
  messages: AgentMessage[];
  tokenBudget: number | undefined;
  prepareFileContext?: ProjectionParams["prepareFileContext"];
}): Promise<JsonValue[]> {
  const maxChars = Math.floor((params.tokenBudget ?? 0) * 4);
  if (!Number.isSafeInteger(maxChars) || maxChars <= 0) {
    throw new CodexContextAttachmentError("Preserved history requires a finite positive allowance");
  }
  const items: JsonValue[] = [];
  const pending: string[] = [];
  let used = 0;
  let hasMessage = false;
  for (const message of projectCodexModelHistory(params.messages)) {
    const label = `[${message.role}${formatCodexContextSenderSuffix(message)}]\n`;
    const body = renderMessageBody(message, {
      maxTextPartChars: Infinity,
      toolPayloadMode: "preserve",
      mediaPrepared:
        (message.role === "user" || message.role === "assistant") &&
        params.prepareFileContext !== undefined,
    });
    const separator = hasMessage ? "\n\n" : "";
    const remaining = maxChars - used - separator.length - label.length - body.length;
    if (body && remaining < 0) {
      throw new CodexContextAttachmentError(HISTORY_OVERFLOW);
    }
    const files =
      message.role === "user" || message.role === "assistant"
        ? await params.prepareFileContext?.(message, Math.max(0, remaining - (body ? 2 : 0)) + 1)
        : undefined;
    const text = [body, files?.text].filter(Boolean).join("\n\n");
    if (!text && !files?.images.length) {
      continue;
    }
    const quoted = neutralizeCodexExplicitMentionSigils(separator + label + text);
    used += quoted.length + measureCodexContextImageChars(files?.images ?? []);
    if (used > maxChars) {
      throw new CodexContextAttachmentError(HISTORY_OVERFLOW);
    }
    pending.push(quoted);
    hasMessage = true;
    if (files?.images.length) {
      appendHistoryItems(items, pending.join(""), files.images);
      pending.length = 0;
    }
  }
  appendHistoryItems(items, pending.join(""));
  return items;
}
