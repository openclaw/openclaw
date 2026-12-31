import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { parseAgentSessionKey } from "../routing/session-key.js";
import type { TuiBackend } from "./tui-backend.js";

export async function readTuiSessionHistory(params: {
  client: Pick<TuiBackend, "loadHistory">;
  sessionKey: string;
  agentId: string;
  homeSessionKey: string;
  limit: number;
  pendingRunId?: string;
  signal: AbortSignal;
  recovery: boolean;
  isCurrent: () => boolean;
}): Promise<{ history: unknown; legacyHistoryKey?: string } | undefined> {
  const { client, sessionKey, agentId, homeSessionKey, limit, isCurrent } = params;
  const parsed = parseAgentSessionKey(sessionKey);
  const options = {
    limit,
    signal: params.signal,
    ...(params.recovery ? { recovery: true } : {}),
    ...(params.pendingRunId ? { inputRunIds: [params.pendingRunId] } : {}),
  };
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
  history = await client.loadHistory({ sessionKey: homeSessionKey, agentId, ...options });
  return isCurrent() ? { history, legacyHistoryKey: homeSessionKey } : undefined;
}
