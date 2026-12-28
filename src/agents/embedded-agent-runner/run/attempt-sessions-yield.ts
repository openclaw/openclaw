import type { AssistantMessage, AssistantMessageEventStreamLike } from "../../../llm/types.js";
import { readToolTurnHandoff } from "../../agent-tools.abort.js";
import type { AgentMessage } from "../../runtime/index.js";
import type { SessionManager } from "../../sessions/index.js";
import { keepLateNotices } from "../../sessions/session-manager-late-notices.js";
import { buildUsageWithNoCost } from "../../stream-message-shared.js";
import { isRunnerAbortError } from "../abort.js";
import { preserveTrailingTranscriptMetadata } from "./transcript-tail-metadata.js";

const SESSIONS_YIELD_INTERRUPT_CUSTOM_TYPE = "openclaw.sessions_yield_interrupt";

export function createYieldAbortedResponse(model: {
  api?: string;
  provider?: string;
  id?: string;
}): AssistantMessageEventStreamLike {
  const message: AssistantMessage = {
    role: "assistant",
    content: [{ type: "text", text: "" }],
    stopReason: "aborted",
    api: model.api ?? "",
    provider: model.provider ?? "",
    model: model.id ?? "",
    usage: buildUsageWithNoCost({}),
    timestamp: Date.now(),
  };
  return {
    async *[Symbol.asyncIterator]() {},
    result: async () => message,
  };
}

export const SESSIONS_YIELD_ABORT_REASON = { code: "sessions_yield", turnHandoff: true } as const;

export function isAcceptedTurnHandoff(reason: unknown): boolean {
  return reason === SESSIONS_YIELD_ABORT_REASON || readToolTurnHandoff(reason) !== undefined;
}

export function isSessionsYieldAbortError(err: unknown): boolean {
  return isRunnerAbortError(err) && err instanceof Error && isSessionsYieldAbortReason(err.cause);
}

export function isSessionsYieldAbortReason(reason: unknown): boolean {
  return (
    typeof reason === "object" &&
    reason !== null &&
    (reason as { code?: unknown }).code === "sessions_yield"
  );
}

export function queueSessionsYieldInterruptMessage(activeSession: {
  agent: { steer: (message: AgentMessage) => void };
}) {
  activeSession.agent.steer({
    role: "custom",
    customType: SESSIONS_YIELD_INTERRUPT_CUSTOM_TYPE,
    content: "[sessions_yield interrupt]",
    display: false,
    details: { source: "sessions_yield" },
    timestamp: Date.now(),
  });
}

export async function stripSessionsYieldArtifacts(activeSession: {
  messages: AgentMessage[];
  agent: { state: { messages: AgentMessage[] } };
  sessionManager: Pick<SessionManager, "removeTrailingEntriesAsync">;
}): Promise<boolean> {
  const strippedMessages = activeSession.messages.slice();

  strippedMessages.length =
    strippedMessages.findLastIndex(
      (message) =>
        message?.role !== "assistant" &&
        !(
          message?.role === "custom" && message.customType === SESSIONS_YIELD_INTERRUPT_CUSTOM_TYPE
        ),
    ) + 1;

  const removedMessages = activeSession.messages.slice(strippedMessages.length);
  if (removedMessages.length === 0) {
    return false;
  }

  let remainingAssistantCount = removedMessages.filter(
    (message) => message.role === "assistant",
  ).length;
  const removedEntries = await activeSession.sessionManager.removeTrailingEntriesAsync(
    (entry) => {
      if (
        entry.type === "custom_message" &&
        entry.customType === SESSIONS_YIELD_INTERRUPT_CUSTOM_TYPE
      ) {
        return true;
      }
      if (
        entry.type !== "message" ||
        entry.message.role !== "assistant" ||
        remainingAssistantCount === 0
      ) {
        return false;
      }
      remainingAssistantCount -= 1;
      return true;
    },
    keepLateNotices({ preserveTrailing: preserveTrailingTranscriptMetadata }),
  );
  activeSession.agent.state.messages = strippedMessages;
  return removedEntries > 0;
}
