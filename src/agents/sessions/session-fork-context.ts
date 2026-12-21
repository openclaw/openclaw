import { buildSessionContext } from "../../../packages/agent-core/src/harness/session/session.js";
import type {
  SessionModelContextForkFacts,
  SessionModelContextForkRead,
  SessionModelContextTokenPressure,
} from "../../config/sessions/session-history-read.types.js";
import { createToolResultPromptProjectionState } from "../embedded-agent-runner/session-prompt-state.js";
import {
  reconcileToolResultPromptProjectionState,
  restoreCacheTtlToolResultProjections,
  truncateOversizedToolResultsInMessages,
} from "../embedded-agent-runner/tool-result-truncation.js";
import { findSessionForkTurn } from "../session-fork-requester.js";
import { estimateCompactionHistoryTokens } from "./context-token-pressure.js";
import { SessionManagerNavigation } from "./session-manager-navigation.js";
import type { SessionEntry } from "./session-manager-types.js";

export function measureSessionForkTokenPressure(
  branch: readonly SessionEntry[],
): SessionModelContextTokenPressure {
  if (
    branch.some((entry) => entry.type === "custom" && entry.customType === "openclaw.cache-ttl")
  ) {
    return { tokens: 0, nonToolMessages: 0 };
  }
  const { messages } = buildSessionContext(branch);
  return {
    tokens: estimateCompactionHistoryTokens(messages),
    nonToolMessages: messages.filter((message) => message.role !== "toolResult").length,
  };
}

export function prepareSessionForkContext(
  events: readonly unknown[],
  read: SessionModelContextForkRead,
): SessionModelContextForkFacts {
  const branch = new SessionManagerNavigation({ events }).getBranch();
  if (typeof read === "object") {
    if (branch.length >= read.maxEvents) {
      return { historyFits: false };
    }
    const { messages } = buildSessionContext(branch);
    if (read.requireUser && !messages.some((message) => message.role === "user")) {
      return { historyFits: false };
    }
    if (estimateCompactionHistoryTokens(messages) <= read.maxTokens) {
      return { historyFits: true };
    }
    if (
      !messages.some((message) => message.role === "toolResult") ||
      estimateCompactionHistoryTokens(messages.filter((message) => message.role !== "toolResult")) >
        read.maxTokens
    ) {
      return { historyFits: false };
    }
    const projectionState = createToolResultPromptProjectionState();
    restoreCacheTtlToolResultProjections(projectionState, branch);
    reconcileToolResultPromptProjectionState(messages, projectionState);
    const projected = truncateOversizedToolResultsInMessages(
      messages,
      read.contextWindowTokens,
      undefined,
      undefined,
      projectionState,
      true,
    ).messages;
    return {
      historyFits:
        projected !== messages && estimateCompactionHistoryTokens(projected) <= read.maxTokens,
    };
  }
  if (read === "token-pressure") {
    return { tokenPressure: measureSessionForkTokenPressure(branch) };
  }
  return read === "latest-message"
    ? { latestMessageId: branch.findLast((entry) => entry.type === "message")?.id }
    : { turn: findSessionForkTurn(branch) };
}
