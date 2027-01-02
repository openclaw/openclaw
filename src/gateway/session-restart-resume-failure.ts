import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { SUBAGENT_ENDED_REASON_ERROR } from "../agents/subagents/registry/subagent-lifecycle-events.js";
import { completeSubagentRunWithRecovery } from "../agents/subagents/registry/subagent-registry.js";
import type { SessionEventReceipt } from "../auto-reply/reply/session-event-contract.js";
import {
  hasAdmittedRestartSource,
  selectRestartResumeOperatorSource,
} from "../config/sessions/session-restart-resume-scope.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import { formatErrorMessageWithCode, readErrorName } from "../infra/errors.js";
import type { SubsystemLogger } from "../logging/subsystem.js";
import { normalizeConversationPeerId } from "../routing/conversation-ref.js";
import { normalizeAccountId, parseSessionDeliveryRoute } from "../routing/session-key.js";
import { resolveSendPolicy } from "../sessions/send-policy.js";
import { normalizeSessionPeerId } from "../sessions/session-key-utils.js";
import { emitSessionLifecycleEvent } from "../sessions/session-lifecycle-events.js";
import {
  sanitizeSessionRunError,
  truncateSessionRunError,
} from "../sessions/session-run-error-format.js";
import { recordGatewaySessionRunFailure } from "../sessions/session-run-error.js";
import { resolveUserChannelAuthorizationPolicy } from "../state/user-channel-identities.js";
import { prepareUserChannelIdentityAuthority } from "../state/user-channel-identity-operations.js";
import {
  deliveryContextFromSession,
  sessionDeliveryOrigin,
  type DeliveryContext,
} from "../utils/delivery-context.read.js";
import { prepareChannelOperatorAuthority } from "./channel-operator-authority.js";
import { isChannelOwner } from "./operator-admission.js";
import { OperatorRefusalError, operatorRefusalText } from "./operator-refusal.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { persistGatewaySessionLifecycleEvent } from "./session-lifecycle-state.js";

export async function recordUnreachableYieldFailure(params: {
  sessionKey: string;
  agentId: string;
  entry: InternalSessionEntry;
  signal: AbortSignal;
}): Promise<void> {
  const { entry, signal } = params;
  const runId = entry.lifecycleRunId;
  if (!runId) {
    return;
  }
  const error =
    "This turn yielded, but no registered continuation can resume it. The run has ended. Inspect its saved work, then send a message to continue.";
  await persistGatewaySessionLifecycleEvent({
    sessionKey: params.sessionKey,
    agentId: params.agentId,
    expectedWriter: {
      sessionId: entry.sessionId,
      lifecycleRevision: entry.lifecycleRevision,
      runId,
      requireYielded: true,
    },
    assertCommitAllowed: () => signal.throwIfAborted(),
    event: {
      runId,
      sessionId: entry.sessionId,
      ts: Date.now(),
      data: { phase: "error", error, errorNotice: error },
    },
  });
  signal.throwIfAborted();
  await completeSubagentRunWithRecovery(
    {
      runId,
      endedAt: entry.endedAt,
      outcome: { status: "error", error },
      reason: SUBAGENT_ENDED_REASON_ERROR,
      settleYielded: true,
      suppressSessionEffects: true,
      triggerCleanup: true,
    },
    "yield-source-unavailable",
  );
  emitSessionLifecycleEvent({
    sessionKey: params.sessionKey,
    agentId: params.agentId,
    reason: "run-settled",
  });
}

function readRestartTurnRoute(
  marker: InternalSessionEntry["resumeAfterRestart"],
): DeliveryContext | undefined {
  if (!marker || !("route" in marker) || marker.route === undefined) {
    return undefined;
  }
  if (!isRecord(marker.route)) {
    return {};
  }
  const { channel, to, accountId, threadId } = marker.route;
  if (
    typeof channel !== "string" ||
    typeof to !== "string" ||
    typeof accountId !== "string" ||
    (threadId !== undefined && typeof threadId !== "string" && typeof threadId !== "number")
  ) {
    return {};
  }
  return { channel, to, accountId, threadId };
}

export async function recordRestartResumeFailure(params: {
  target: { agentId: string; storePath: string; sessionKey: string; env?: NodeJS.ProcessEnv };
  entry: InternalSessionEntry;
  savedMarker?: InternalSessionEntry["resumeAfterRestart"];
  runId?: string;
  admissionStage: string;
  error: unknown;
  signal: AbortSignal;
  log: { warn: (message: string) => void };
  noteContext?: GatewayRequestContext;
}): Promise<void> {
  const { target, entry, runId, admissionStage, error, signal, log, noteContext } = params;
  const operatorSource = entry.resumeAfterRestart?.operatorSource;
  const operatorRecoveryUnavailableReason =
    operatorSource?.kind === "unavailable" ? operatorSource.reason : undefined;
  const diagnostic = truncateSessionRunError(
    sanitizeSessionRunError(
      `${readErrorName(error) ?? "Error"}: ${formatErrorMessageWithCode(error)}`,
    ),
    512,
  );
  log.warn(
    truncateSessionRunError(
      sanitizeSessionRunError(
        `Skipped restart resume for ${target.sessionKey}: ${diagnostic} ${JSON.stringify({ sessionId: entry.sessionId, runId, admissionStage, operatorRecoveryUnavailableReason })}`,
      ),
      2048,
    ),
  );
  const saved = hasAdmittedRestartSource(params.savedMarker, runId)
    ? params.savedMarker
    : undefined;
  const selected = selectRestartResumeOperatorSource(entry, entry.resumeAfterRestart ?? {});
  const reason =
    noteContext?.restartLoopBreakerTripped && saved && selected.kind === "unavailable"
      ? "The Gateway crashed several times in a row, so OpenClaw did not resume this run. Send a new message to continue."
      : error instanceof OperatorRefusalError
        ? operatorRefusalText(error.refusal, "resume this run after the Gateway restarted")
        : `The Gateway restarted, but this run could not resume. ${diagnostic} Resolve this error, then send a new message to continue.`;
  await recordGatewaySessionRunFailure({
    target: {
      ...target,
      sessionId: entry.sessionId,
      expectedOwner: {
        lifecycleRevision: entry.lifecycleRevision,
        activeWriterRunId: entry.activeWriterRunId,
      },
    },
    runId: `restart-resume:${runId ?? `${entry.sessionId}:${entry.updatedAt}`}`,
    error: diagnostic,
    notice: `Before retrying, check whether earlier actions took effect or any workers are still running. ${reason}`,
    assertCommitAllowed: () => signal.throwIfAborted(),
  });
  const cfg = noteContext?.getRuntimeConfig();
  const noteRunId = runId ?? entry.lastRunId;
  if (!cfg || !noteRunId) {
    return;
  }
  const source = selected.kind === "unavailable" ? (saved?.admittedSource ?? selected) : selected;
  const own = parseSessionDeliveryRoute(target.sessionKey);
  const prepared =
    source.kind === "channel"
      ? await prepareUserChannelIdentityAuthority({
          authorizationId: source.snapshot.reference.id,
          policy: resolveUserChannelAuthorizationPolicy(cfg.gateway),
        }).catch(() => undefined)
      : undefined;
  const identity = prepared?.linked.identity;
  const access =
    identity &&
    (await prepareChannelOperatorAuthority(cfg, { identity, prepared }).catch(() => undefined));
  const requester =
    source.kind === "channel"
      ? access?.state === "linked"
        ? identity
        : undefined
      : source.kind === "channel-owner" && isChannelOwner(cfg, source.sender)
        ? source.sender
        : undefined;
  const turnRoute = readRestartTurnRoute(entry.resumeAfterRestart) ?? readRestartTurnRoute(saved);
  const sessionRoute = deliveryContextFromSession(entry);
  const origin = sessionDeliveryOrigin(entry);
  const directChannel =
    origin?.chatType === "direct" &&
    origin.nativeChannelId &&
    origin.to?.replace(/user:[^:]+$/, `channel:${origin.nativeChannelId}`);
  const isSavedDirectChannel =
    directChannel &&
    turnRoute?.channel &&
    turnRoute.to &&
    normalizeConversationPeerId(turnRoute.channel, turnRoute.to) ===
      normalizeConversationPeerId(turnRoute.channel, directChannel);
  const routes = turnRoute
    ? [
        turnRoute,
        turnRoute.to &&
          turnRoute.channel === sessionRoute?.channel && {
            ...sessionRoute,
            threadId: turnRoute.threadId,
          },
      ]
    : [sessionRoute];
  const destination = routes.find((route) => {
    if (!route || !route.channel || !route.to || !route.accountId) {
      return false;
    }
    const peerId = normalizeConversationPeerId(route.channel, route.to);
    const isOwnChat = own && own.peerId === normalizeSessionPeerId({ ...own, peerId });
    const isRequester =
      requester &&
      (requester.senderId === peerId ||
        (isSavedDirectChannel &&
          origin?.to === route.to &&
          route.to.endsWith(`:user:${requester.senderId}`)));
    const allowed =
      source.kind === "unavailable"
        ? isOwnChat && { channelId: own.channel, accountId: own.accountId ?? route.accountId }
        : (isOwnChat || isRequester) && requester;
    return (
      allowed &&
      allowed.channelId === route.channel &&
      normalizeAccountId(allowed.accountId) === normalizeAccountId(route.accountId)
    );
  });
  const { channel, to: allowedTo, accountId, threadId } = destination || {};
  const to =
    isSavedDirectChannel && turnRoute.channel === channel && origin?.to === allowedTo
      ? turnRoute.to
      : allowedTo;
  if (
    channel &&
    to &&
    accountId &&
    resolveSendPolicy({ cfg, entry, sessionKey: target.sessionKey, channel }) === "allow"
  ) {
    const text =
      "The Gateway restarted and I couldn't continue your last request. Some steps may already be done. Check them, then send your message again.";
    const idempotencyKey =
      `main-session-restart-recovery:refused:${entry.sessionId}:${noteRunId}` as const;
    const isCurrent = () => !signal.aborted;
    void noteContext?.lifecycleRuntime
      ?.sendNotice({ channel, to, accountId, threadId, text, idempotencyKey, isCurrent })
      .catch(() => log.warn("Could not deliver restart refusal note"));
  }
}

export async function acceptRestartResumeReceipt(
  receipt: SessionEventReceipt,
  sessionKey: string,
  authority: { release: () => void } | undefined,
  log: Pick<SubsystemLogger, "warn">,
): Promise<void> {
  void receipt.settled
    .then((outcome) => {
      if (outcome.status === "failed") {
        log.warn(
          `Restart resume input failed for ${sessionKey}: ${outcome.error ?? "unknown error"}`,
          {
            errorReason: outcome.errorReason,
            executionStarted: outcome.executionStarted,
            conversationResultCommitted: outcome.conversationResultCommitted,
            deliveryAttempted: outcome.deliveryAttempted,
            deliveryAmbiguous: outcome.deliveryAmbiguous,
            delivered: outcome.delivered,
          },
        );
      }
    })
    .finally(() => authority?.release())
    .catch((error: unknown) => {
      log.warn(`Restart resume input failed for ${sessionKey}: ${String(error)}`);
    });
  const accepted = await receipt.accepted;
  if (!accepted.ok) {
    throw accepted.cause ?? new Error(accepted.error);
  }
}
