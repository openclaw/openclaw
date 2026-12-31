import { resolvePhysicalSessionStorePath } from "../../../config/sessions/session-store-path.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { getSystemEventStorePath } from "../../../infra/system-event-ownership.js";
import { resolveSubagentRequesterAgentId } from "../../subagent-requester-owner.js";
import {
  resolveInternalSessionKey,
  resolveMainSessionAlias,
} from "../../tools/sessions-resolution.js";
import { getPendingSubagentResultState } from "./subagent-delivery-state.js";
import { formatPendingSubagentNotice } from "./subagent-pending-notice.js";
import { getSubagentRunsForRequesterSession } from "./subagent-registry-memory.js";
import type { SubagentRunReadRecord } from "./subagent-registry-read.types.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { recordLatestSubagentRun } from "./subagent-run-generation.js";

export function readPendingSubagentResults(params: {
  sessionKey?: string;
  agentId?: string;
  config?: OpenClawConfig;
  runs?: Iterable<SubagentRunReadRecord | SubagentRunRecord>;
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
  const currentStorePath =
    getSystemEventStorePath(sessionKey, agentId) ??
    resolvePhysicalSessionStorePath({ sessionKey, agentId }, config);
  const latest = new Map<string, SubagentRunReadRecord>();
  const queued: SubagentRunReadRecord[] = [];
  for (const entry of runs) {
    if (
      entry.requesterSessionKey !== sessionKey ||
      (entry.requesterAgentId ?? sessionOwner) !== agentId ||
      entry.requesterStorePath !== currentStorePath
    ) {
      continue;
    }
    recordLatestSubagentRun(latest, entry.childSessionKey, entry);
    if ("task" in entry ? getPendingSubagentResultState(entry) : entry.pendingResult) {
      queued.push(entry);
    }
  }
  if (!queued.length) {
    return undefined;
  }
  let queuedResultCount = 0;
  for (const entry of queued) {
    if (latest.get(entry.childSessionKey) === entry) {
      queuedResultCount++;
    }
  }
  const earlier = queued.length - queuedResultCount;
  const counts = {
    pendingResultCount: queued.length,
    queuedResultCount,
    ...(earlier ? { earlierResultCount: earlier } : {}),
  };
  return { counts, note: formatPendingSubagentNotice(counts) };
}
