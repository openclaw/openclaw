import {
  type AgentMessage,
  type assembleHarnessContextEngine,
  estimateRenderedLlmBoundaryTokenPressure,
  prepareAgentRunTerminalReply,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import type { ImageContent } from "openclaw/plugin-sdk/llm";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { projectCodexModelHistory } from "./codex-model-history.js";
import {
  CodexContextAttachmentError,
  formatCodexContextSenderSuffix,
  measureCodexContextImageChars,
  neutralizeCodexExplicitMentionSigils,
  projectContextEngineAssemblyForCodex,
  renderMessageBody,
} from "./context-engine-projection.js";
import type { JsonValue } from "./protocol.js";
import { buildCodexUserInput } from "./user-input.js";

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

function readTextSignaturePhase(part: object): unknown {
  const signature = Reflect.get(part, "textSignature");
  if (typeof signature !== "string" || !signature.startsWith("{")) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(signature);
    return parsed && typeof parsed === "object" && Reflect.get(parsed, "v") === 1
      ? Reflect.get(parsed, "phase")
      : undefined;
  } catch {
    return undefined;
  }
}

function isTerminalAssistantAnswer(message: AgentMessage) {
  if (
    message.role !== "assistant" ||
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
  const unphased: string[] = [];
  const finals: string[] = [];
  let hasExplicitPhase = false;
  for (const part of message.content) {
    if (part.type !== "text") {
      continue;
    }
    const phase = readTextSignaturePhase(part);
    if (phase === "final_answer" || phase === "commentary") {
      hasExplicitPhase = true;
      if (phase === "final_answer") {
        finals.push(part.text);
      }
    } else {
      unphased.push(part.text);
    }
  }
  const rawText = (hasExplicitPhase ? finals : unphased).join("");
  return prepareAgentRunTerminalReply({ rawText }).terminalReply.disposition === "visible";
}

function isSettledToolResult(message: Extract<AgentMessage, { role: "toolResult" }>) {
  const details = asOptionalRecord(message.details);
  const metadata = asOptionalRecord(Reflect.get(message, "__openclaw"));
  if (
    details?.reason === "missing_tool_result" ||
    asOptionalRecord(metadata?.toolOutput)?.outcome === "unknown"
  ) {
    return false;
  }
  // Plain results have no status. A process handle or other interim receipt is not a final result.
  const status = details?.status;
  return (
    status === undefined ||
    status === "completed" ||
    status === "success" ||
    status === "ok" ||
    status === "failed" ||
    status === "error"
  );
}

export function omitCompletedCodexToolExchanges(
  messages: AgentMessage[],
): { messages: AgentMessage[]; exchanges: number } | undefined {
  const outstanding = new Set<string>();
  const seen = new Set<string>();
  const kept: AgentMessage[] = [];
  let exchanges = 0;
  let open = false;
  for (const message of messages) {
    if (message.role === "toolResult") {
      if (!isSettledToolResult(message) || !outstanding.delete(message.toolCallId)) {
        return undefined;
      }
      continue;
    }
    if (message.role !== "assistant") {
      if (open) {
        return undefined;
      }
      kept.push(message);
      continue;
    }
    const visible = message.content.filter((part) => part.type !== "toolCall");
    const calls = message.content.length - visible.length;
    if (open && outstanding.size === 0 && isTerminalAssistantAnswer(message)) {
      open = false;
    }
    for (const part of message.content) {
      if (part.type !== "toolCall") {
        continue;
      }
      if (!part.id || seen.has(part.id)) {
        return undefined;
      }
      seen.add(part.id);
      outstanding.add(part.id);
      if (!open) {
        open = true;
        exchanges++;
      }
    }
    if (visible.length) {
      kept.push(calls ? { ...message, content: visible } : message);
    }
  }
  return exchanges && !open ? { messages: kept, exchanges } : undefined;
}

export function codexToolOmissionNotice(exchanges: number) {
  return `[OpenClaw note]\nTool calls and results from ${exchanges} completed tool exchange${exchanges === 1 ? "" : "s"} were omitted to fit the history allowance. Visible messages are kept in full; the saved transcript keeps the tool details.`;
}

export async function buildCodexSelectedHistoryItems(params: {
  messages: AgentMessage[];
  tokenBudget: number | undefined;
  prepareFileContext?: ProjectionParams["prepareFileContext"];
  notice?: string;
}): Promise<JsonValue[]> {
  const maxChars = Math.floor((params.tokenBudget ?? 0) * 4);
  if (!Number.isSafeInteger(maxChars) || maxChars <= 0) {
    throw new CodexContextAttachmentError("Preserved history requires a finite positive allowance");
  }
  const items: JsonValue[] = [];
  const pending: string[] = [];
  let used = 0;
  let hasMessage = false;
  if (params.notice) {
    used = params.notice.length;
    if (used > maxChars) {
      throw new CodexContextAttachmentError(HISTORY_OVERFLOW);
    }
    pending.push(params.notice);
    hasMessage = true;
  }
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
