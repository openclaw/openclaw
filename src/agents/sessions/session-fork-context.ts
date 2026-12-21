import { iterateSessionContextMessages } from "../../../packages/agent-core/src/harness/session/session.js";
import type {
  SessionModelContextForkFacts,
  SessionModelContextForkRead,
  SessionModelContextTokenPressure,
} from "../../config/sessions/session-history-read.types.js";
import { findSessionForkTurn } from "../session-fork-requester.js";
import {
  estimateCompactionHistoryTokensFromFacts,
  estimateMessageTokenPressure,
} from "./context-token-pressure.js";
import { SessionManagerNavigation } from "./session-manager-navigation.js";
import type { SessionEntry } from "./session-manager-types.js";

export function measureSessionForkTokenPressure(
  branch: readonly SessionEntry[],
): SessionModelContextTokenPressure {
  if (
    branch.some((entry) => entry.type === "custom" && entry.customType === "openclaw.cache-ttl")
  ) {
    return { tokens: 0, nonToolMessages: 0, nonToolTokens: 0 };
  }
  let tokens = 0;
  let nonToolTokens = 0;
  let nonToolMessages = 0;
  for (const message of iterateSessionContextMessages(branch)) {
    const cost = estimateMessageTokenPressure(message);
    tokens += cost;
    if (message.role !== "toolResult") {
      nonToolMessages++;
      nonToolTokens += cost;
    }
  }
  // Fork estimates have no pending-message discount. Apply the margin once per total.
  return {
    tokens: estimateCompactionHistoryTokensFromFacts([{ tokens }]),
    nonToolMessages,
    nonToolTokens: estimateCompactionHistoryTokensFromFacts([{ tokens: nonToolTokens }]),
  };
}

export function prepareSessionForkContext(
  events: readonly unknown[],
  read: SessionModelContextForkRead,
): SessionModelContextForkFacts {
  const branch = new SessionManagerNavigation({ events }).getBranch();
  if (read === "token-pressure") {
    return { tokenPressure: measureSessionForkTokenPressure(branch) };
  }
  return read === "latest-message"
    ? { latestMessageId: branch.findLast((entry) => entry.type === "message")?.id }
    : { turn: findSessionForkTurn(branch) };
}
