import { findErrorProperty, isFailoverError } from "../../agents/failover/error.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { hasPendingAutomationContinuation } from "../../cron/automation-result.js";
import { resolveCronRateLimitResetAt } from "../../cron/rate-limit-reset.js";
import {
  createCronRunDiagnosticsFromAgentResult,
  createCronRunDiagnosticsFromError,
  mergeCronRunDiagnostics,
} from "../../cron/run-diagnostics.js";
import { projectCronRunUsage } from "../../cron/run-telemetry.js";
import { OperatorRefusalError } from "../../gateway/operator-refusal.js";
import { consumeCronNextCheckProposal } from "../../infra/agent-run-registry.automation.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { runWithGatewayDetachedWorkContinuation } from "../../process/gateway-work-admission.js";
import type { ReplyOperationObservation } from "../../sessions/reply-operation-state.js";
import { runWithSessionControllerCleanup } from "../../sessions/session-controller.cleanup-context.js";
import { isCronRunSessionKey } from "../../sessions/session-key-utils.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import type { GetReplyOptions } from "../get-reply-options.types.js";
import {
  getReplyPayloadMetadata,
  isRenderablePayload,
  shouldSuppressReasoningPayload,
  selectAutomationReplyPayloads,
} from "../reply-payload.js";
import type {
  ScheduledSessionAutomation,
  SessionEventExecution,
  SessionEventOptions,
  SessionEventOutcome,
  SessionEventTarget,
} from "./session-event-contract.js";

const log = createSubsystemLogger("session-events");

/** Retain the event's exact cleanup destination before config or state remapping. */
export function prepareCronRunContinuationCleanup(
  sessionKey: string,
  storePath: string,
  env?: NodeJS.ProcessEnv,
): (() => void) | undefined {
  if (!isCronRunSessionKey(sessionKey)) {
    return undefined;
  }
  const context = captureOpenClawStateWorkerContext({ env });
  return () => {
    // Cleanup must outlive the completed event's async work scope.
    void runWithGatewayDetachedWorkContinuation(
      () =>
        runWithSessionControllerCleanup(async () => {
          const { removeCronRunContinuationSessionIfIdle } =
            await import("../../cron/run-continuation-cleanup.js");
          await removeCronRunContinuationSessionIfIdle(sessionKey, undefined, context, storePath);
        }),
      "session:event-cleanup",
    ).catch((error: unknown) => {
      log.warn("Could not remove settled cron continuation", { error: String(error) });
    });
  };
}

export function resolveSessionEventReplyOptions(
  options: Pick<SessionEventOptions, "scheduledAutomation" | "replyExpectation">,
): Pick<
  GetReplyOptions,
  | "sourceReplyDeliveryMode"
  | "thinkingLevelOverride"
  | "timeoutOverrideSeconds"
  | "bootstrapContextMode"
> &
  Pick<ScheduledSessionAutomation, "operatorAuthority"> &
  Pick<SessionEventOptions, "replyExpectation"> & { modelOverride?: string } {
  const automation = options.scheduledAutomation;
  if (!automation) {
    // A host producer's silence permission travels only through these host-owned options.
    return options.replyExpectation ? { replyExpectation: options.replyExpectation } : {};
  }
  const payload = automation.job.payload;
  return {
    operatorAuthority: automation.operatorAuthority,
    sourceReplyDeliveryMode: "automatic",
    ...(payload.kind === "agentTurn"
      ? {
          modelOverride: payload.model,
          thinkingLevelOverride: payload.thinking,
          timeoutOverrideSeconds: payload.timeoutSeconds,
          bootstrapContextMode: payload.lightContext ? "lightweight" : "full",
        }
      : {}),
  };
}

export type ScheduledAutomationAdmission = Pick<
  SessionEventOutcome,
  "admissionDeferred" | "admissionDeferredReason"
>;

/** Keep provider admission tied to the selected model of this scheduled occurrence. */
export function withScheduledSessionProviderAdmission(
  automation: ScheduledSessionAutomation | undefined,
  onWait: (provider: string) => void,
): ScheduledSessionAutomation | undefined {
  const slot = automation?.providerRunSlot;
  if (!automation || !slot) {
    return automation;
  }
  return {
    ...automation,
    beforeModelRun(provider) {
      if (slot.tryStart(provider)) {
        return true;
      }
      onWait(provider);
      return false;
    },
  };
}

/** Wait behind foreground work, then recheck the same automation's current start policy. */
export async function prepareScheduledAutomationStart(params: {
  automation?: ScheduledSessionAutomation;
  operation: () => ReplyOperationObservation | undefined;
  signal: AbortSignal;
  prepareCurrent: () => Promise<void>;
  admission: ScheduledAutomationAdmission;
  /** Start synchronously with the successful gate, before yielding back to the receipt owner. */
  onReady?: () => void;
}): Promise<void> {
  const { automation, admission } = params;
  for (;;) {
    const decision = automation?.beforeStart?.(params.operation());
    if (decision === undefined || decision === true) {
      params.onReady?.();
      return;
    }
    admission.admissionDeferredReason = typeof decision === "string" ? decision : undefined;
    if (admission.admissionDeferredReason === "busy" && automation?.waitForIdle) {
      automation.onLaneWait?.({ waiting: true });
      try {
        await automation.waitForIdle(params.signal, params.operation());
      } finally {
        automation.onLaneWait?.({ waiting: false });
      }
      await params.prepareCurrent();
      continue;
    }
    admission.admissionDeferred = true;
    throw new Error("Automation admission deferred by its current window or foreground activity");
  }
}

/** Settle the event and publish only its completed automation result. */
export async function settleSessionEventTurn(params: {
  automation?: ScheduledSessionAutomation;
  config: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  binding?: Pick<SessionEventTarget, "sessionId" | "lifecycleRevision">;
  runStartedAt: number;
  signal: AbortSignal;
  assertCurrent: () => void;
  /** `generic` marks the placeholder for a failed turn that carried no detail. */
  onFailure: (error: string, generic: boolean) => void;
  runId: string;
  deliveryEvidence: Parameters<SessionEventExecution["onTerminal"]>[2];
  prepareCurrent: () => Promise<void>;
  outcome: "completed" | "failed" | "aborted";
}): Promise<
  Pick<
    SessionEventOutcome,
    | "summary"
    | "nextCheckMs"
    | "sourceDeliveryOutcome"
    | "automationResult"
    | "conversationResultCommitted"
  >
> {
  const { automation, runId, deliveryEvidence } = params;
  const failed = params.outcome !== "completed";
  const failureCause = deliveryEvidence?.failureCause;
  const signInReason = failed
    ? findErrorProperty(failureCause, (candidate) =>
        isFailoverError(candidate) &&
        (candidate.reason === "auth" || candidate.reason === "auth_permanent")
          ? candidate.reason
          : undefined,
      )
    : undefined;
  const presentedError =
    deliveryEvidence?.meta?.error?.message ||
    deliveryEvidence?.payloads?.find((payload) => payload.isError && payload.text?.trim())?.text;
  // Preserve an operator refusal (such as a missing pinned account) when optional replies suppress it.
  const ownedCause =
    failed && !presentedError
      ? findErrorProperty(failureCause, (candidate) =>
          candidate instanceof OperatorRefusalError ? candidate.message : undefined,
        )
      : undefined;
  if (failed) {
    params.onFailure(
      presentedError || ownedCause || `Session event execution ${params.outcome}`,
      !presentedError && !ownedCause && params.outcome === "failed",
    );
  }
  await params.prepareCurrent();
  if (!automation) {
    return {};
  }
  let sourceDeliveryOutcome: SessionEventOutcome["sourceDeliveryOutcome"];
  if (automation.sourceDelivery) {
    const { resolveSourceDeliveryOutcome } =
      await import("../../infra/outbound/source-delivery-plan.js");
    await params.prepareCurrent();
    sourceDeliveryOutcome = resolveSourceDeliveryOutcome(automation.sourceDelivery, {
      didSendViaMessageTool: deliveryEvidence?.didSendViaMessagingTool,
      messageToolSentTargets: deliveryEvidence?.messagingToolSentTargets,
    });
  }
  const jobId = automation.job.id;
  const invocation = getAgentRunContext(runId)?.cronRunsByJobId?.get(jobId);
  if (invocation) {
    invocation.closed = true;
  }
  const result = hasPendingAutomationContinuation(deliveryEvidence?.meta)
    ? undefined
    : invocation?.result;
  const summary =
    params.outcome === "completed" && result?.outcome !== "no_change" ? result?.summary : undefined;
  const settled = {
    summary,
    nextCheckMs:
      params.outcome === "completed"
        ? consumeCronNextCheckProposal(runId, automation.job.id)
        : undefined,
    sourceDeliveryOutcome,
    automationResult: {
      result,
      provider: deliveryEvidence?.meta?.agentMeta?.provider ?? deliveryEvidence?.resolved?.provider,
      model: deliveryEvidence?.meta?.agentMeta?.model ?? deliveryEvidence?.resolved?.model,
      usage: projectCronRunUsage(deliveryEvidence?.meta?.agentMeta?.usage),
      replyDisposition: deliveryEvidence?.meta?.terminalReply?.disposition,
      diagnostics: ownedCause
        ? mergeCronRunDiagnostics(
            createCronRunDiagnosticsFromAgentResult(deliveryEvidence, { finalStatus: "error" }),
            createCronRunDiagnosticsFromError("agent-run", ownedCause),
          )
        : createCronRunDiagnosticsFromAgentResult(deliveryEvidence, {
            finalStatus: failed ? "error" : "ok",
          }),
      // A run that could not sign in to its provider is classified from its own cause; the
      // lifecycle observation leaves pre-request refusals unclassified for chat.
      ...(failed && signInReason
        ? { errorClassification: { kind: "reason" as const, reason: signInReason } }
        : {}),
      // The settled cause is in-process only; cron keeps the reset as a transient schedule fact.
      ...(failed ? { rateLimitResetAt: resolveCronRateLimitResetAt(failureCause) } : {}),
    },
  };

  // Execution prose is audit-only. Publish the settled answer once,
  // independently of whether this occurrence requests a notification.
  const payloads = selectAutomationReplyPayloads(
    deliveryEvidence?.payloads ?? [],
    settled.automationResult.result?.outcome === "no_change",
    deliveryEvidence?.meta?.terminalReply?.disposition === "silent",
  ).filter(
    (payload) =>
      !shouldSuppressReasoningPayload(payload) &&
      isRenderablePayload(payload) &&
      // Source-reply mirrors retain their existing transcript writer.
      getReplyPayloadMetadata(payload)?.sourceReplyTranscriptMirror?.sessionKey !==
        params.sessionKey,
  );
  if (
    params.outcome === "completed" &&
    !hasPendingAutomationContinuation(deliveryEvidence?.meta) &&
    payloads.length > 0
  ) {
    const binding = params.binding;
    if (!binding?.sessionId) {
      throw new Error("Automation result has no admitted conversation generation");
    }
    const { commitCronConversationResult } = await import("../../cron/conversation-result.js");
    const runStartedAt = automation.job.state.runningAtMs ?? params.runStartedAt;
    const deliveryAttemptFence = {
      beforeAttempt: async () => {
        await params.prepareCurrent();
        await automation.deliveryAttemptFence?.beforeAttempt();
        params.assertCurrent();
      },
      assertCurrent: () => {
        params.assertCurrent();
        automation.deliveryAttemptFence?.assertCurrent();
      },
    };
    let committed = await commitCronConversationResult({
      config: params.config,
      agentId: params.agentId,
      jobId: automation.job.id,
      runStartedAt,
      idempotencyKey: `cron-current-completion:${runId}`,
      conversation: { sessionKey: params.sessionKey },
      // This turn's own reply already carries the result in model context.
      displayOnly: true,
      payloads,
      signal: params.signal,
      deliveryAttemptFence,
    });
    if (committed.ok && automation.resultConversation) {
      settled.automationResult.diagnostics = mergeCronRunDiagnostics(
        settled.automationResult.diagnostics,
        committed.diagnostics,
      );
      const { labelCronDeliveryPayloads } =
        await import("../../cron/isolated-agent/delivery-payload-normalization.js");
      committed = await commitCronConversationResult({
        config: params.config,
        agentId: params.agentId,
        jobId: automation.job.id,
        runStartedAt,
        conversation: automation.resultConversation,
        payloads: labelCronDeliveryPayloads(payloads, automation.job),
        signal: params.signal,
        deliveryAttemptFence,
      });
    }
    if (!committed.ok) {
      throw new Error(committed.reason);
    }
    if (committed.diagnostics) {
      settled.automationResult.diagnostics = mergeCronRunDiagnostics(
        settled.automationResult.diagnostics,
        committed.diagnostics,
      );
    }
    return { ...settled, conversationResultCommitted: committed.skipped ? undefined : true };
  }
  return settled;
}
