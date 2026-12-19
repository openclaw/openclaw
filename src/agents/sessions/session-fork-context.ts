import { buildSessionContext } from "../../../packages/agent-core/src/harness/session/session.js";
import type {
  SessionModelContextForkFacts,
  SessionModelContextForkRead,
  SessionModelContextTokenPressure,
} from "../../config/sessions/session-history-read.types.js";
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
  if (read === "token-pressure") {
    return { tokenPressure: measureSessionForkTokenPressure(branch) };
  }
  return read === "latest-message"
    ? { latestMessageId: branch.findLast((entry) => entry.type === "message")?.id }
    : { turn: findSessionForkTurn(branch) };
}
