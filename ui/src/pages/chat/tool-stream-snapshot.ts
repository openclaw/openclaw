import { normalizeNullableString as toTrimmedString } from "@openclaw/normalization-core/string-coerce";
import type { ExecApprovalRequest } from "../../app/exec-approval.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { uiSessionEventMatches } from "../../lib/sessions/session-key.ts";
import type { ToolStreamHost } from "./tool-stream-contract.ts";

export function resolveChatProjectionRunId(params: {
  localRunId?: string | null;
  activeRunIds?: readonly string[];
  queue?: readonly ChatQueueItem[];
}): string | null {
  if (params.localRunId) {
    return params.localRunId;
  }
  const activeRunIds = new Set(params.activeRunIds ?? []);
  return (
    params.queue?.find(
      (item) =>
        item.sendState === "waiting-reconnect" &&
        typeof item.sendRunId === "string" &&
        activeRunIds.has(item.sendRunId),
    )?.sendRunId ?? null
  );
}

export function reconcileWaitingApprovalsFromSnapshot(
  host: Pick<
    ToolStreamHost,
    | "sessionKey"
    | "assistantAgentId"
    | "agentsList"
    | "hello"
    | "knownAgentRunIds"
    | "waitingApprovalStatuses"
    | "waitingApprovalResolvedIds"
  >,
  queue: readonly ExecApprovalRequest[],
): boolean {
  const waiting = (host.waitingApprovalStatuses ??= new Map());
  const resolvedIds = (host.waitingApprovalResolvedIds ??= new Set());
  const allQueuedIds = new Set(queue.map((approval) => approval.id));
  for (const approvalId of resolvedIds) {
    if (!allQueuedIds.has(approvalId)) {
      resolvedIds.delete(approvalId);
    }
  }
  const matchingApprovals = queue.filter(
    (approval) =>
      approval.kind === "exec" &&
      approval.request.sessionKey &&
      uiSessionEventMatches(host, approval.request.sessionKey, approval.request.agentId),
  );
  const queuedIds = new Set(matchingApprovals.map((approval) => approval.id));
  let changed = false;
  for (const [approvalId, status] of waiting) {
    if (queuedIds.has(approvalId)) {
      if (!status.observedInSnapshot) {
        waiting.set(approvalId, { ...status, observedInSnapshot: true });
        changed = true;
      }
    } else if (status.observedInSnapshot) {
      waiting.delete(approvalId);
      changed = true;
    }
  }
  if (waiting.size > 0) {
    return changed;
  }
  for (const approval of matchingApprovals) {
    const runId = toTrimmedString(approval.request.runId);
    if (!runId || !host.knownAgentRunIds?.has(runId) || resolvedIds.has(approval.id)) {
      continue;
    }
    waiting.set(approval.id, {
      runId,
      observedInSnapshot: true,
    });
    changed = true;
  }
  return changed;
}
