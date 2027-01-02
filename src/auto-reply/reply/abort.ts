import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import type { SessionStopOutcome } from "../../sessions/session-controller.stop.js";
import { isAbortRequestText } from "./abort-primitives.js";
import type { AbortReplyOutcome, FastAbortRequestParams, FastAbortResult } from "./abort.types.js";
import { stripMentions } from "./mentions.js";
import { selectStoredSession } from "./reply-session-selection.js";

export function resolveAbortReplyOutcome(
  outcome: SessionStopOutcome,
  channelCancelled = 0,
): AbortReplyOutcome {
  const aborted =
    outcome.aborted || outcome.childCommandsCancelled || outcome.continuationRetired === true;
  const dropped = Number.isInteger(channelCancelled) && channelCancelled > 0 ? channelCancelled : 0;
  return {
    aborted,
    ...(outcome.alreadyFinalizing && !aborted ? { rejectionReason: "finalizing" as const } : {}),
    ...(outcome.localModelMayStillBeFinishing ? { localModelMayStillBeFinishing: true } : {}),
    queuedCancelled: outcome.queuedCancelled + dropped,
    stoppedSubagents: outcome.childrenStopped,
    failedSubagents: outcome.childFailures,
  };
}

export function formatAbortReplyText(outcome: AbortReplyOutcome): string {
  const {
    rejectionReason,
    queuedCancelled = 0,
    stoppedSubagents = 0,
    failedSubagents = 0,
  } = outcome;
  const failureSuffix =
    failedSubagents > 0
      ? ` Cancellation was incomplete for ${failedSubagents} sub-agent${failedSubagents === 1 ? "" : "s"}. Retry /stop.`
      : "";
  const caveat =
    outcome.localModelMayStillBeFinishing && !rejectionReason
      ? " Cancellation requested; the local model may still be finishing."
      : "";
  const stopped = [
    queuedCancelled > 0
      ? `Cancelled ${queuedCancelled} queued message${queuedCancelled === 1 ? "" : "s"}.`
      : "",
    stoppedSubagents > 0
      ? `Stopped ${stoppedSubagents} sub-agent${stoppedSubagents === 1 ? "" : "s"}.`
      : "",
  ]
    .filter(Boolean)
    .join(" ");
  const base =
    rejectionReason === "finalizing"
      ? "Agent reply is already finalizing and can no longer be aborted."
      : outcome.aborted
        ? "⚙️ Agent was aborted."
        : stopped || failureSuffix
          ? "⚙️"
          : "⚙️ Nothing was running.";
  return `${base}${stopped ? ` ${stopped}` : ""}${failureSuffix}${caveat}`;
}

function resolveFastAbortRequest(params: FastAbortRequestParams) {
  const { ctx, cfg } = params;
  const sourceKey =
    normalizeOptionalString(ctx.SessionKey) ?? normalizeOptionalString(ctx.ParentSessionKey);
  const routedTargetKey = normalizeOptionalString(ctx.CommandTargetSessionKey) ?? sourceKey;
  const commandSessionKey = sourceKey && selectStoredSession(cfg, ctx, sourceKey).sessionKey;
  const targetKey = routedTargetKey && selectStoredSession(cfg, ctx, routedTargetKey).sessionKey;
  const resolveTargetAgentId = () =>
    resolveSessionAgentId({
      sessionKey: routedTargetKey ?? "",
      config: cfg,
      fallbackAgentId: ctx.AgentId,
    });
  const raw = ctx.commandText;
  const isGroup = normalizeOptionalLowercaseString(ctx.ChatType) === "group";
  const stripped = isGroup ? stripMentions(raw, ctx, cfg, resolveTargetAgentId()) : raw;
  if (!isAbortRequestText(stripped)) {
    return undefined;
  }

  return { commandSessionKey, targetKey, resolveTargetAgentId };
}

export type PreparedFastAbortRequest = NonNullable<ReturnType<typeof resolveFastAbortRequest>>;

export async function tryFastAbortFromMessage(
  params: FastAbortRequestParams,
): Promise<FastAbortResult> {
  const request = resolveFastAbortRequest(params);
  if (!request) {
    return { handled: false, aborted: false };
  }
  params.onAbortRequest?.();
  const { executeFastAbortRequest } = await import("./abort-operation.js");
  return executeFastAbortRequest(params, request);
}
