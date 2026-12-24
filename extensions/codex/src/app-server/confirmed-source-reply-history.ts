import {
  isTranscriptOnlyOpenClawAssistantMessage,
  type AgentMessage,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import type { ToolCall } from "openclaw/plugin-sdk/llm";
import {
  asOptionalRecord,
  normalizeOptionalString,
  readStringValue,
} from "openclaw/plugin-sdk/string-coerce-runtime";

type Turn = { receipts: Map<string, string>; rendered: Set<string> };

function callAuthoredText({ arguments: args }: ToolCall, text: string): boolean {
  const fields =
    args.action === "poll"
      ? [args.pollQuestion, args.poll_question]
      : [args.message, args.content, args.text, args.body, args.caption];
  return fields.some((value) => typeof value === "string" && value.trim() === text);
}

export function isModelAuthoredAssistant(
  message: AgentMessage,
): message is Extract<AgentMessage, { role: "assistant" }> {
  return (
    message.role === "assistant" &&
    message.provider !== "openclaw" &&
    !isTranscriptOnlyOpenClawAssistantMessage(message)
  );
}

export function confirmedSourceReplyTexts(messages: readonly AgentMessage[]): Map<object, string> {
  const turns = new Map<string, Turn>();
  const confirmed = new Map<object, string>();
  for (const message of messages) {
    if (message.role !== "assistant") {
      continue;
    }
    const receipt = asOptionalRecord(Reflect.get(message, "openclawDeliveryMirror"));
    if (receipt?.kind !== "message-tool-source-reply" || receipt.final !== true) {
      continue;
    }
    const source = normalizeOptionalString(receipt.sourceTurnId);
    const callId = normalizeOptionalString(receipt.toolCallId);
    const block = message.content[0];
    if (!source || !callId || block?.type !== "text" || !block.text) {
      continue;
    }
    const turn = turns.get(source) ?? {
      receipts: new Map<string, string>(),
      rendered: new Set<string>(),
    };
    turn.receipts.set(callId, block.text.trim());
    turns.set(source, turn);
  }
  if (!turns.size) {
    return confirmed;
  }
  let turn: Turn | undefined;
  const matches: Array<{ turn: Turn; call: ToolCall; text: string }> = [];
  for (const message of messages) {
    if (message.role === "user") {
      const key = readStringValue(Reflect.get(message, "idempotencyKey"));
      turn = key ? turns.get(key) : undefined;
    } else if (turn && isModelAuthoredAssistant(message)) {
      for (const part of message.content) {
        if (part.type === "text") {
          turn.rendered.add(part.text.trim());
        } else if (part.type === "toolCall" && part.name === "message") {
          const text = turn.receipts.get(part.id);
          if (text && callAuthoredText(part, text)) {
            matches.push({ turn, call: part, text });
            turn.receipts.delete(part.id);
          }
        }
      }
    }
  }
  for (const match of matches) {
    if (!match.turn.rendered.has(match.text)) {
      confirmed.set(match.call, match.text);
    }
  }
  return confirmed;
}
