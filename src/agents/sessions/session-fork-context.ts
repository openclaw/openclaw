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
  if (read === "history") {
    return {};
  }
  const branch = new SessionManagerNavigation({ events }).getBranch();
  if (typeof read === "object") {
    const { messages } = buildSessionContext(branch);
    const firstBudgeted = read.recentHistory
      ? messages.findLastIndex((message) => message.role === "user" && !message.operatorMessage)
      : 0;
    if (messages.length >= read.maxEvents || firstBudgeted < 0) {
      return { historyFits: false };
    }
    const budgeted = firstBudgeted === 0 ? messages : messages.slice(firstBudgeted);
    if (estimateCompactionHistoryTokens(budgeted) <= read.maxTokens) {
      return { historyFits: true };
    }
    if (
      !budgeted.some((message) => message.role === "toolResult") ||
      estimateCompactionHistoryTokens(budgeted.filter((message) => message.role !== "toolResult")) >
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
        projected !== messages &&
        estimateCompactionHistoryTokens(projected.slice(firstBudgeted)) <= read.maxTokens,
    };
  }
  if (read === "token-pressure") {
    return { tokenPressure: measureSessionForkTokenPressure(branch) };
  }
  return read === "latest-message"
    ? { latestMessageId: branch.findLast((entry) => entry.type === "message")?.id }
    : { turn: findSessionForkTurn(branch.toReversed()) };
}
