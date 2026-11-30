import type { ToolResultMessage } from "@openclaw/llm-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  attachInternalToolResultContentSource,
  getInternalToolResultContentSource,
} from "./internal-hooks.js";
import type { AgentMessage, ObservedToolResultContentSource } from "./types.js";

export function messageTaintsTurn(message: AgentMessage): boolean {
  const metadata = asOptionalRecord(Reflect.get(message, "__openclaw"));
  return (
    metadata?.turnTainted === true ||
    metadata?.resultContentSource === "network" ||
    (message.role === "toolResult" && getInternalToolResultContentSource(message) !== undefined)
  );
}

export function isActiveTurnTainted(messages: readonly AgentMessage[]): boolean {
  const boundary = messages.findLast(
    (message) => message.role === "user" || messageTaintsTurn(message),
  );
  return boundary !== undefined && boundary.role !== "user";
}

export function withAssistantTurnTaint<T extends Extract<AgentMessage, { role: "assistant" }>>(
  message: T,
  tainted: boolean,
): T {
  return tainted
    ? {
        ...message,
        __openclaw: { ...asOptionalRecord(Reflect.get(message, "__openclaw")), turnTainted: true },
      }
    : message;
}

export function withToolResultContentSource<T extends ToolResultMessage>(
  message: T,
  source: ObservedToolResultContentSource | undefined,
): T {
  if (!source) {
    return message;
  }
  if (source === "untrusted-memory") {
    return attachInternalToolResultContentSource(message, source);
  }
  return {
    ...message,
    __openclaw: {
      ...asOptionalRecord(Reflect.get(message, "__openclaw")),
      resultContentSource: source,
    },
  };
}
