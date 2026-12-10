// Recognizes stop requests before loading active-run cancellation machinery.
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import type { SessionStopOutcome } from "../../sessions/session-controller.stop.js";
import { isAbortRequestText } from "./abort-primitives.js";
import type { AbortReplyOutcome, FastAbortRequestParams, FastAbortResult } from "./abort.types.js";
import { stripMentions } from "./mentions.js";

/**
 * The one reading of a Stop outcome that every Stop reply path formats. `channelCancelled` is what
 * the channel already dropped from its own inbound batch for this Stop (`CommandCancelledQueuedCount`).
 */
export function resolveAbortReplyOutcome(
  outcome: SessionStopOutcome,
  channelCancelled = 0,
): AbortReplyOutcome {
  const aborted = outcome.aborted || outcome.childCommandsCancelled;
  // The count comes from a channel plugin: only a positive whole number is a count.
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
  // Claim only what this Stop changed: an idle session was not aborted.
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

/** Normalize ingress once; current authorization belongs to the loaded operation. */
function resolveFastAbortRequest(params: FastAbortRequestParams) {
  const { ctx, cfg } = params;
  const commandSessionKey =
    normalizeOptionalString(ctx.SessionKey) ?? normalizeOptionalString(ctx.ParentSessionKey);
  const targetKey = normalizeOptionalString(ctx.CommandTargetSessionKey) ?? commandSessionKey;
  const resolveTargetAgentId = () =>
    resolveSessionAgentId({
      sessionKey: targetKey ?? ctx.SessionKey ?? "",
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
  // Normalized ingress is not authority. The operation resolves authorization
  // and retains current-target validation after loading cancellation machinery.
  const { executeFastAbortRequest } = await import("./abort-operation.js");
  return executeFastAbortRequest(params, request);
}
