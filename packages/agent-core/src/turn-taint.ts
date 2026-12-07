import { providerToolResultObserver } from "@openclaw/ai/internal/shared";
import type { AssistantMessage, ToolResultMessage } from "@openclaw/llm-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { getInternalToolResultContentSource } from "./internal-hooks.js";
import type { AgentLoopConfig, AgentMessage, ToolResultContentSource } from "./types.js";

export function messageTaintsTurn(message: AgentMessage): boolean {
  const metadata = asOptionalRecord(Reflect.get(message, "__openclaw"));
  return (
    metadata?.turnTainted === true ||
    metadata?.resultContentSource === "network" ||
    (message.role === "toolResult" && getInternalToolResultContentSource(message) !== undefined)
  );
}

export function createTurnTaintReader() {
  return (message: AgentMessage): boolean | undefined => {
    if (message.role === "user") {
      return false;
    }
    if (messageTaintsTurn(message)) {
      return true;
    }
    return undefined;
  };
}

export function isActiveTurnTainted(messages: readonly AgentMessage[]): boolean {
  const read = createTurnTaintReader();
  let tainted: boolean | undefined;
  messages.findLast((message) => (tainted = read(message)) !== undefined);
  return tainted === true;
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

export function createLoopTurnTaint(messages: readonly AgentMessage[]) {
  let tainted = isActiveTurnTainted(messages);
  return {
    reset() {
      tainted = false;
    },
    observeTools(results: readonly ToolResultMessage[]) {
      tainted ||= results.some(messageTaintsTurn);
    },
    markAssistant: (message: AssistantMessage) => withAssistantTurnTaint(message, tainted),
    streamConfig(config: AgentLoopConfig): AgentLoopConfig {
      const observe = providerToolResultObserver.get(config);
      return providerToolResultObserver.set({ ...config }, (result) => {
        tainted = true;
        observe?.(result);
      });
    },
  };
}

export function withToolResultContentSource<T extends ToolResultMessage>(
  message: T,
  source: ToolResultContentSource | undefined,
): T {
  if (!source) {
    return message;
  }
  return {
    ...message,
    __openclaw: {
      ...asOptionalRecord(Reflect.get(message, "__openclaw")),
      resultContentSource: source,
    },
  };
}
