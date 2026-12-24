import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { isSystemEventStoreCurrent } from "../../../infra/system-event-ownership.js";
import { resolveSubagentRequesterAgentId } from "../../subagent-requester-owner.js";
import {
  resolveInternalSessionKey,
  resolveMainSessionAlias,
} from "../../tools/sessions-resolution.js";
import {
  hasConsumedRequesterInput,
  hasOutstandingSubagentCompletion,
  hasQueuedSubagentCompletion,
} from "./subagent-delivery-state.js";
import { getSubagentRunsForRequesterSession } from "./subagent-registry-memory.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

export function readPendingSubagentResults(params: {
  sessionKey?: string;
  agentId?: string;
  config?: OpenClawConfig;
  runs?: Iterable<SubagentRunRecord>;
}) {
  const key = params.sessionKey?.trim();
  if (!key) {
    return undefined;
  }
  const config = params.config ?? {};
  const sessionKey = resolveInternalSessionKey({
    key,
    alias: resolveMainSessionAlias(config).alias,
  });
  const runs = params.runs ?? getSubagentRunsForRequesterSession(sessionKey);
  if (Array.isArray(runs) && !runs.length) {
    return undefined;
  }
  const sessionOwner = resolveSubagentRequesterAgentId(config, { requesterSessionKey: sessionKey });
  const agentId = params.agentId ?? sessionOwner;
  if (!agentId) {
    return undefined;
  }
  let pendingResultCount = 0;
  let queuedResultCount = 0;
  let stalled = 0;
  for (const entry of runs) {
    if (
      entry.requesterSessionKey !== sessionKey ||
      (entry.requesterAgentId ?? sessionOwner) !== agentId ||
      !hasOutstandingSubagentCompletion(entry) ||
      hasConsumedRequesterInput(entry) ||
      (entry.requesterStorePath !== undefined &&
        !isSystemEventStoreCurrent(sessionKey, entry.requesterStorePath, agentId))
    ) {
      continue;
    }
    pendingResultCount++;
    if (hasQueuedSubagentCompletion(entry)) {
      queuedResultCount++;
    } else if (entry.delivery?.status === "failed" || entry.delivery?.status === "suspended") {
      stalled++;
    }
  }
  if (!pendingResultCount) {
    return undefined;
  }
  const counts = [`${queuedResultCount} queued`];
  if (stalled) {
    counts.push(`${stalled} failed or suspended`);
  }
  const unconfirmed = pendingResultCount - queuedResultCount - stalled;
  if (unconfirmed) {
    counts.push(`${unconfirmed} with unknown delivery status`);
  }
  const guidance = queuedResultCount
    ? "When ready, use sessions_yield or end this turn instead of polling to receive queued results."
    : "Check delivery status instead of polling.";
  return {
    counts: { pendingResultCount, queuedResultCount },
    note: `Subagent results: ${counts.join(", ")}. ${guidance}`,
  };
}
