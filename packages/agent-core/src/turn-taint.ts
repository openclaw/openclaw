import { providerToolResultObserver } from "@openclaw/ai/internal/shared";
import type { AssistantMessage, ToolResultMessage } from "@openclaw/llm-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  attachInternalToolResultContentSource,
  getInternalToolResultContentSource,
  isKnownCleanToolResult,
  type ObservedToolResultContentSource,
} from "./internal-hooks.js";
import type { AgentLoopConfig, AgentMessage } from "./types.js";

export function messageTaintsTurn(message: AgentMessage): boolean {
  const metadata = asOptionalRecord(Reflect.get(message, "__openclaw"));
  return (
    metadata?.turnTainted === true ||
    metadata?.resultContentSource === "network" ||
    (message.role === "toolResult" && getInternalToolResultContentSource(message) !== undefined)
  );
}

const memoryRecallTools = new Set([
  "memory_get",
  "memory_search",
  "dispatch_action",
  "tool_call",
  "exec",
  "wait",
]);

function unresolvedRecall(message: ToolResultMessage): boolean {
  if (!memoryRecallTools.has(message.toolName) || isKnownCleanToolResult(message)) {
    return false;
  }
  const details = asOptionalRecord(message.details);
  if (message.toolName === "dispatch_action" || message.toolName === "tool_call") {
    // The dispatcher records the resolved target, unlike the model's requested id.
    const target = asOptionalRecord(details?.tool)?.name;
    return typeof target !== "string" || memoryRecallTools.has(target);
  }
  if (message.toolName === "exec" || message.toolName === "wait") {
    // Shell exec and Code Mode share a name. Shell receipts and Code Mode's
    // host counters survive serialization; the guest's code/output is not evidence.
    if (
      message.toolName === "exec" &&
      ((typeof details?.durationMs === "number" && Object.hasOwn(details, "exitCode")) ||
        (details?.status === "running" &&
          typeof details.sessionId === "string" &&
          details.sessionId.trim() !== "" &&
          typeof details.startedAt === "number") ||
        ((details?.host === "gateway" || details?.host === "node") &&
          ((details.status === "approval-pending" && typeof details.approvalId === "string") ||
            (details.status === "approval-unavailable" && typeof details.reason === "string"))))
    ) {
      return false;
    }
    const key = Reflect.get(message, "idempotencyKey");
    return (
      !(typeof key === "string" && key.startsWith("shell-result:")) &&
      asOptionalRecord(details?.telemetry)?.callCount !== 0
    );
  }
  return true;
}

/** Read newest first. A later assistant has already recorded its observed input;
 * only an unsettled result tail needs conservative recovery of private facts. */
export function createTurnTaintReader() {
  let followingAssistant: Extract<AgentMessage, { role: "assistant" }> | undefined;
  let overlappingResults: Map<string, string> | undefined;
  return (message: AgentMessage): boolean | undefined => {
    if (message.role === "user") {
      return false;
    }
    if (messageTaintsTurn(message)) {
      return true;
    }
    if (message.role === "toolResult" && unresolvedRecall(message)) {
      if (!followingAssistant) {
        return true;
      }
      const response = followingAssistant.responseId || followingAssistant.turnId;
      if (response) {
        (overlappingResults ??= new Map()).set(message.toolCallId, response);
      }
    }
    if (message.role === "assistant") {
      // A streamed sibling can follow a result on disk without ever seeing it.
      // Match the async call and its response, not the order of their writes.
      for (const block of overlappingResults ? message.content : []) {
        if (block.type !== "toolCall") {
          continue;
        }
        const response = overlappingResults?.get(block.id);
        if (response && block.async && response === (message.responseId || message.turnId)) {
          return true;
        }
        overlappingResults?.delete(block.id);
      }
      if (
        message.stopReason !== "error" &&
        message.stopReason !== "aborted" &&
        !(message.api === "cli" && message.stopReason === "toolUse")
      ) {
        followingAssistant ??= message;
      }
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
  source: ObservedToolResultContentSource | undefined,
): T {
  if (!source) {
    return memoryRecallTools.has(message.toolName)
      ? attachInternalToolResultContentSource(message, "clean")
      : message;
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
