import { timestampMsToIsoString } from "@openclaw/normalization-core/number-coercion";
import { sanitizeRunStatusText } from "../../../agents/run-status-text.js";
import { subagentWorkerOutcomeStatus } from "../../../agents/subagents/registry/subagent-lifecycle-events.js";
import { subagentRuns } from "../../../agents/subagents/registry/subagent-registry-memory.js";
import { createSubagentSessionListReadView } from "../../../agents/subagents/registry/subagent-registry-state.js";
import { hasRequesterTurn } from "../../../agents/subagents/registry/subagent-requester-turn-custody.js";
import {
  isSameSubagentRun,
  isSameSubagentRunOwner,
} from "../../../agents/subagents/registry/subagent-run-generation.js";
import { hasSubagentRunEnded } from "../../../agents/subagents/registry/subagent-run-liveness.js";
import { resolveSubagentDisplayStatus } from "../../../agents/subagents/registry/subagent-session-metrics.js";
import { withSubagentSessionEntry } from "../../../agents/subagents/registry/subagent-session-reconciliation.js";
import { formatDurationCompact } from "../../../infra/format-time/format-duration.js";
import { formatTimeAgo } from "../../../infra/format-time/format-relative.ts";
import { commandReply } from "../command-gates.js";
import { formatExecutionObservation } from "../commands-status-subagents.js";
import type { CommandHandlerResult } from "../commands-types.js";
import { formatRunLabel } from "../subagents-utils.js";
import { resolveSubagentEntryForToken, type SubagentsCommandContext } from "./shared.js";

function formatTimestampWithAge(valueMs?: number) {
  if (!valueMs || !Number.isFinite(valueMs) || valueMs <= 0) {
    return "n/a";
  }
  const timestamp = timestampMsToIsoString(valueMs);
  if (!timestamp) {
    return "n/a";
  }
  return `${timestamp} (${formatTimeAgo(Date.now() - valueMs, { fallback: "n/a" })})`;
}

export async function handleSubagentsInfoAction(
  ctx: SubagentsCommandContext,
): Promise<CommandHandlerResult> {
  const { params, readContext, restTokens } = ctx;
  const target = restTokens[0];
  if (!target) {
    return commandReply("ℹ️ Usage: /subagents info <id|#>");
  }

  const targetResolution = resolveSubagentEntryForToken(readContext.list.view, target);
  if ("reply" in targetResolution) {
    return targetResolution.reply;
  }

  const run = targetResolution.entry;
  const registry = createSubagentSessionListReadView({ env: process.env });
  const selectedRunIds = new Set([run.runId]);
  const resident = subagentRuns.get(run.runId);
  const assertCurrent = () => {
    const current = registry.runs(selectedRunIds).get(run.runId);
    if (
      !isSameSubagentRun(current, run) ||
      current?.controllerSessionKey !== run.controllerSessionKey ||
      current?.controllerStorePath !== run.controllerStorePath ||
      (resident && !isSameSubagentRunOwner(subagentRuns.get(run.runId), resident))
    ) {
      throw new Error("The selected subagent run changed while reading its info");
    }
  };
  return withSubagentSessionEntry(
    {
      childSessionKey: run.childSessionKey,
      childAgentId: run.childAgentId,
      cfg: params.cfg,
      assertCurrent,
    },
    (sessionEntry) => {
      const runtime =
        run.execution.startedAt && Number.isFinite(run.execution.startedAt)
          ? (formatDurationCompact(
              (run.execution.endedAt ?? Date.now()) - run.execution.startedAt,
            ) ?? "n/a")
          : "n/a";
      const ended = subagentWorkerOutcomeStatus(run.endedReason, run.execution.outcome);
      const outcomeError =
        ended === "killed"
          ? ""
          : sanitizeRunStatusText(run.execution.outcome?.error, { errorContext: true });
      const outcome =
        run.execution.outcome || run.endedReason
          ? `${ended}${outcomeError ? ` (${outcomeError})` : ""}`
          : "n/a";
      const taskText = sanitizeRunStatusText(run.task) || "n/a";
      const progressText = sanitizeRunStatusText(run.completion?.resultText);
      const taskSummaryText = sanitizeRunStatusText(
        run.delivery?.lastError ?? run.delivery?.discardedPayloadSummary?.lastError,
        { errorContext: true },
      );

      const status = resolveSubagentDisplayStatus(
        run,
        readContext.list.pendingDescendants.get(run.childSessionKey) ?? 0,
      );
      const observation = readContext.list.execution.get(run.runId);
      const activity =
        hasSubagentRunEnded(run) || run.execution.status === "terminal"
          ? undefined
          : formatExecutionObservation(observation ?? { state: "unknown" });

      const delivery = run.delivery;
      const visibleFinal = delivery?.requesterVisibleFinal;
      const confirmedReply =
        visibleFinal &&
        hasRequesterTurn(run, visibleFinal.requesterTurnRunId) &&
        visibleFinal.batchRunIds.includes(run.runId);
      const lines = [
        "ℹ️ Subagent info",
        ...(activity && activity !== status
          ? [`Recorded status: ${status}`, `Activity: ${activity}`]
          : [`Status: ${status}`]),
        `Label: ${formatRunLabel(run)}`,
        `Task: ${taskText}`,
        `Run: ${run.runId}`,
        `Session: ${run.childSessionKey}`,
        `SessionId: ${sessionEntry?.sessionId ?? "n/a"}`,
        `Runtime: ${runtime}`,
        `Created: ${formatTimestampWithAge(run.createdAt)}`,
        `Started: ${formatTimestampWithAge(run.execution.startedAt)}`,
        `Ended: ${formatTimestampWithAge(run.execution.endedAt)}`,
        `Cleanup: ${run.cleanup}`,
        run.archiveAtMs ? `Archive: ${formatTimestampWithAge(run.archiveAtMs)}` : undefined,
        run.cleanupHandled ? "Cleanup handled: yes" : undefined,
        `Outcome: ${outcome}`,
        progressText ? `Progress: ${progressText}` : undefined,
        taskSummaryText ? `Task summary: ${taskSummaryText}` : undefined,
        outcomeError ? `Task error: ${outcomeError}` : undefined,
        delivery
          ? `Completion handling: ${delivery.status === "delivered" ? "settled" : delivery.status}`
          : undefined,
        delivery?.requesterDelivery?.state === "consumed"
          ? "Parent input: marked consumed"
          : delivery?.requesterDelivery?.state === "waiting"
            ? "Parent input: waiting"
            : undefined,
        confirmedReply
          ? "User-facing reply: delivery confirmed for the parent batch"
          : delivery?.status === "delivered"
            ? "User-facing reply: delivery not confirmed by this record"
            : undefined,
        run.delivery?.discardReason
          ? `Delivery disposition: ${run.delivery.discardReason}`
          : undefined,
        run.delivery?.discardedAt
          ? `Delivery retired: ${formatTimestampWithAge(run.delivery.discardedAt)}`
          : undefined,
      ].filter(Boolean);

      return commandReply(lines.join("\n"));
    },
  );
}
