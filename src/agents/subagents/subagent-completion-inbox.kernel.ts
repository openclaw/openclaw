import { scopeLegacySessionKeyToAgent } from "../../routing/session-key.js";
import type { SessionInboxInsert } from "../../sessions/session-inbox.kernel.js";
import { isCronRunSessionKey } from "../../sessions/session-key-utils.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import { resolveSubagentCompletionResultText } from "./completion/subagent-completion-result.js";
import { resolveRecordedRequester } from "./registry/subagent-child-owner-match.js";
import { subagentWorkerOutcomeStatus } from "./registry/subagent-lifecycle-events.js";
import type { SubagentRunRecord } from "./registry/subagent-registry.types.js";

export type SubagentCompletionInboxPayload = {
  runId: string;
  childSessionKey: string;
  childAgentId?: string;
  childSessionId?: string;
  requesterSessionKey: string;
  requesterAgentId?: string;
  requesterOrigin?: DeliveryContext;
  label: string;
  status: ReturnType<typeof subagentWorkerOutcomeStatus>;
  error?: string;
  result?: string;
  modelRouteChange?: string;
  spawnMode?: SubagentRunRecord["spawnMode"];
  completionTarget?: "parent";
  requesterOperatorSource?: SubagentRunRecord["requesterOperatorSource"];
};

export function owesSubagentCompletion(entry: SubagentRunRecord | null | undefined): boolean {
  return Boolean(
    entry &&
    entry.expectsCompletionMessage === true &&
    !entry.collect &&
    entry.execution.status === "terminal" &&
    typeof entry.execution.endedAt === "number" &&
    entry.pauseReason === undefined &&
    entry.suppressCompletionDelivery !== true &&
    entry.suppressAnnounceReason !== "steer-restart" &&
    !entry.killIntent &&
    !entry.killReconciliation &&
    !isCronRunSessionKey(entry.requesterSessionKey),
  );
}

export function subagentCompletionInboxTarget(entry: {
  requesterSessionKey: string;
  requesterAgentId?: string;
}): string {
  return (
    scopeLegacySessionKeyToAgent({
      agentId: resolveRecordedRequester(entry),
      sessionKey: entry.requesterSessionKey,
    }) ?? entry.requesterSessionKey
  );
}

export function buildSubagentCompletionInboxRow(
  entry: SubagentRunRecord,
  state?: SessionInboxInsert["state"],
): SessionInboxInsert {
  const requesterAgentId = resolveRecordedRequester(entry) ?? "main";
  const terminalReply = entry.completion?.terminalReply;
  const payload: SubagentCompletionInboxPayload = {
    runId: entry.runId,
    childSessionKey: entry.childSessionKey,
    childAgentId: entry.childAgentId,
    childSessionId: entry.childSessionIdentity?.sessionId,
    requesterSessionKey: entry.requesterSessionKey,
    requesterAgentId: entry.requesterAgentId,
    requesterOrigin: entry.requesterOrigin,
    label: entry.label?.trim() || entry.taskName?.trim() || entry.task?.trim() || "task",
    status: subagentWorkerOutcomeStatus(entry.endedReason, entry.execution.outcome),
    error: entry.execution.outcome?.error,
    result: resolveSubagentCompletionResultText(entry),
    modelRouteChange:
      terminalReply?.disposition === "visible" ? terminalReply.modelRouteChange : undefined,
    spawnMode: entry.spawnMode,
    completionTarget: entry.completionTarget,
    requesterOperatorSource: entry.requesterOperatorSource,
  };
  return {
    targetAgentId: requesterAgentId,
    targetSessionKey: subagentCompletionInboxTarget(entry),
    kind: "subagent_completion",
    idempotencyKey: `subagent:${entry.runId}:${entry.delivery?.generation ?? 1}`,
    payload,
    ...(state ? { state } : {}),
  };
}

export function collectSubagentCompletionInboxRows(
  postimages: ReadonlyMap<string, SubagentRunRecord | null>,
  previous: ReadonlyMap<string, SubagentRunRecord>,
): SessionInboxInsert[] {
  const owed = (entry: SubagentRunRecord | null | undefined) =>
    owesSubagentCompletion(entry) && entry?.delivery?.status === "pending";
  return [...postimages].flatMap(([runId, row]) =>
    row && owed(row) && !owed(previous.get(runId)) ? [buildSubagentCompletionInboxRow(row)] : [],
  );
}
