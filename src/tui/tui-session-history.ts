import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { FastMode } from "@openclaw/normalization-core/string-coerce";
import type { ChatInputReceipts } from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { AgentHistoryActivity } from "../infra/agent-activity-events.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import type { TuiBackend } from "./tui-backend.js";
import type { SessionInfoDefaults, SessionInfoEntry } from "./tui-session-info.js";
import type { TuiHistoryLoadResult } from "./tui-types.js";

export type TuiHistoryRecord = {
  messages?: unknown[];
  inputReceipts?: ChatInputReceipts;
  activity?: AgentHistoryActivity[];
  sessionId?: string;
  sessionInfo?: SessionInfoEntry &
    Partial<Pick<SessionEntry, "abortedLastRun" | "lastRunError" | "status">> & {
      activeRunIds?: unknown;
    };
  defaults?: SessionInfoDefaults;
  thinkingLevel?: string;
  fastMode?: FastMode;
  verboseLevel?: string;
  traceLevel?: string;
  inFlightRun?: { runId?: unknown; text?: unknown };
  runtimePluginsPrewarm?: { status?: string; error?: string };
};

export function resolveTuiHistoryLoadResult(
  sessionInfo: TuiHistoryRecord["sessionInfo"],
  inFlightRunId: string,
): TuiHistoryLoadResult {
  const status = sessionInfo?.status;
  const runOutcome = inFlightRunId
    ? ({ state: "active", runId: inFlightRunId } as const)
    : status === "failed" || status === "timeout"
      ? ({
          state: "failed",
          errorMessage: sessionInfo?.lastRunError ?? `session run ${status}`,
        } as const)
      : status === "killed" || sessionInfo?.abortedLastRun === true
        ? ({ state: "interrupted" } as const)
        : ({ state: "completed" } as const);
  const activeRunIds = sessionInfo?.activeRunIds;
  return {
    loaded: true,
    runOutcome,
    ...(Array.isArray(activeRunIds) && activeRunIds.every((id) => typeof id === "string")
      ? { activeRunIds }
      : {}),
  };
}

/** Read exact history before interpreting the shipped qualified-global Home alias. */
export async function readTuiSessionHistory(params: {
  client: Pick<TuiBackend, "loadHistory">;
  sessionKey: string;
  agentId: string;
  homeSessionKey: string;
  limit: number;
  pendingRunId?: string;
  isCurrent: () => boolean;
}): Promise<{ history: unknown; legacyHistoryKey?: string } | undefined> {
  const { client, sessionKey, agentId, homeSessionKey, limit, isCurrent } = params;
  const parsed = parseAgentSessionKey(sessionKey);
  const options = { limit, ...(params.pendingRunId ? { inputRunIds: [params.pendingRunId] } : {}) };
  let history = await client.loadHistory({
    sessionKey,
    ...(!parsed ? { agentId } : {}),
    ...options,
  });
  if (!isCurrent()) {
    return undefined;
  }
  const initialHistory = asOptionalRecord(history);
  const sessionInfo = asOptionalRecord(initialHistory?.sessionInfo);
  if (
    parsed?.rest !== "global" ||
    !initialHistory ||
    !Array.isArray(initialHistory.messages) ||
    initialHistory.messages.length !== 0 ||
    initialHistory.sessionId !== undefined ||
    (initialHistory.sessionInfo !== undefined && !sessionInfo) ||
    sessionInfo?.sessionId !== undefined
  ) {
    return { history };
  }
  // The public history shape omits identity only for an absent row. Errors never fall back.
  history = await client.loadHistory({ sessionKey: homeSessionKey, agentId, ...options });
  return isCurrent() ? { history, legacyHistoryKey: homeSessionKey } : undefined;
}
