import crypto from "node:crypto";
import { OPENCLAW_AGENT_RUNTIME_ID } from "../../agents/agent-runtime-id.js";
import { createMissingReplyNotice } from "../../agents/reply-completion.js";
import {
  createSessionMaintenanceFollowup,
  prepareSessionMaintenanceRequest,
  scheduleSessionMaintenance,
} from "../../agents/session-maintenance/run.js";
import { hasPendingAutomationContinuation } from "../../cron/automation-result.js";
import { emitContinuationCompactionReleasedSpan } from "../../infra/continuation-tracer.js";
import { resolveFollowupSessionTarget } from "../../sessions/session-controller.mailbox.js";
import { getReplyOperationSessionReader } from "../../sessions/session-controller.state.js";
import { markReplyRunStep } from "../../sessions/session-controller.watchdog-step.js";
import { sessionDeliveryChannel } from "../../utils/delivery-context.read.js";
import { getCommandOwnerAuthority } from "../command-owner-authority.js";
import { getReplyPayloadMetadata, setReplyPayloadMetadata } from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";
import { withAgentTurnCompletion } from "./agent-runner-completion.js";
import { scheduleReplyContinuation } from "./agent-runner-continuation-schedule.js";
import {
  markBeforeAgentRunBlockedPayloads,
  resolveReplyRunDeliveryContext,
  resolveSourceReplyPolicy,
  normalizeAssistantFinalDeliveryText,
} from "./agent-runner-core.js";
import { accountAgentTurn } from "./agent-runner-result-accounting.js";
import { buildReplyDiagnosticsPayload } from "./agent-runner-result-diagnostics.js";
import { prepareReplyAgentPayloads } from "./agent-runner-result-payloads.js";
import type { FinalizeReplyAgentRunInput } from "./agent-runner-result.types.js";
import { appendUsageLine } from "./agent-runner-usage-line.js";
import { enqueueTurnSuccessor } from "./goal-continuation.js";
import {
  buildRecoverablePendingFinalDeliveryText,
  normalizePendingFinalDeliveryPayloads,
  normalizePendingFinalRecoveryPayloads,
} from "./pending-final-delivery.js";
import { dispatchPostCompactionDelegates } from "./post-compaction-delegate-dispatch.js";
import { warnPrivateMessageToolFinal } from "./private-message-tool-final.js";
import { enqueueFollowupRun, refreshQueuedFollowupSession } from "./queue.js";
import { isInternalSourceReplyChannel } from "./source-reply-delivery-mode.js";
import { resolveStrandedReplyRecovery } from "./stranded-reply-recovery.js";

async function scheduleMaintenance(
  context: FinalizeReplyAgentRunInput,
  accounting: Awaited<ReturnType<typeof accountAgentTurn>>,
  sessionEntry: FinalizeReplyAgentRunInput["activeSessionEntry"],
  earlySummaryOnly = accounting.runResult.meta?.yielded,
): Promise<void> {
  const { cfg, execution, followupRun, replyOperation, sessionKey, storePath } = context;
  const meta = accounting.runResult.meta;
  const auth = execution.maintenanceAuthProfile;
  if (
    !sessionEntry ||
    !sessionKey ||
    !storePath ||
    !accounting.providerUsed ||
    !replyOperation.lifecycleGeneration ||
    accounting.preserveUserFacingSessionState ||
    execution.status !== "ok" ||
    accounting.fallbackExhausted ||
    accounting.autoCompactionCount > 0 ||
    meta?.aborted ||
    meta?.error ||
    meta?.agentMeta?.agentHarnessId !== OPENCLAW_AGENT_RUNTIME_ID ||
    auth === undefined ||
    cfg.agents?.defaults?.compaction?.enabled === false
  ) {
    return;
  }
  const runtimePolicySessionKey = context.runtimePolicySessionKey;
  const request = await prepareSessionMaintenanceRequest({
    prepared: {
      cfg,
      sessionKey,
      storePath,
      timeoutMs: followupRun.run.timeoutMs,
      runtimePolicySessionKey,
    },
    followupRun: createSessionMaintenanceFollowup({
      run: followupRun.run,
      sessionEntry,
      cfg,
      sessionKey,
      runtimePolicySessionKey: runtimePolicySessionKey ?? followupRun.run.runtimePolicySessionKey,
      provider: accounting.providerUsed,
      model: accounting.modelUsed,
      auth,
    }),
    sessionId: sessionEntry.sessionId,
    lifecycleRevision: sessionEntry.lifecycleRevision,
    lifecycleGeneration: replyOperation.lifecycleGeneration,
    startedAt: replyOperation.startedAtMs,
    earlySummaryOnly,
  });
  if (request) {
    scheduleSessionMaintenance(
      request,
      replyOperation.ownerSettlement.then(
        () => replyOperation.result?.kind === "completed" && !replyOperation.abortSignal.aborted,
      ),
    );
  }
}

export async function finalizeReplyAgentRun(
  context: FinalizeReplyAgentRunInput,
): Promise<ReplyPayload | ReplyPayload[] | undefined> {
  markReplyRunStep(context.replyOperation, "terminal-accounting-admission");
  const { result, accounting: completedAccounting } = await withAgentTurnCompletion(
    {
      agentId: context.followupRun.run.agentId,
      storePath: context.storePath,
      sessionKey: context.sessionKey,
      entry: context.activeSessionEntry,
      writer: context.execution.sessionWriter,
      operation: context.replyOperation,
      activitySummaryCompletion: context.activitySummaryCompletion,
      publish(entry) {
        context.activeSessionEntry = entry;
        if (context.activeSessionStore && context.sessionKey) {
          context.activeSessionStore[context.sessionKey] = entry;
        }
      },
    },
    async (completion) => {
      const current = { ...context, completion };
      markReplyRunStep(context.replyOperation, "terminal-accounting");
      const accounting = await accountAgentTurn(current);
      markReplyRunStep(context.replyOperation, "terminal-payloads");
      const prepared = await prepareReplyAgentPayloads({ context: current, accounting });
      if (prepared.kind === "return") {
        const diagnostics = await buildReplyDiagnosticsPayload({
          activeSessionEntry: accounting.activeSessionEntry,
          followupRun: context.followupRun,
          accounting,
          cfg: context.cfg,
          storePath: context.storePath,
          userText: context.sessionCtx.commandText || context.sessionCtx.agentText,
          resolvedVerboseLevel: context.resolvedVerboseLevel,
          resolvedBlockStreamingBreak: context.resolvedBlockStreamingBreak,
          preflightCompactionApplied: context.preflightCompactionApplied,
        });
        const entry = (await completion?.complete()) ?? accounting.activeSessionEntry;
        await scheduleMaintenance(context, accounting, entry, true);
        if (!diagnostics) {
          return { result: prepared.value, accounting };
        }
        return {
          result: prepared.value
            ? [...(Array.isArray(prepared.value) ? prepared.value : [prepared.value]), diagnostics]
            : diagnostics,
          accounting,
        };
      }
      const {
        activeIsNewSession,
        activeSessionStore,
        cfg,
        continuation,
        followupRun,
        getActiveSessionEntry,
        opts,
        preflightCompactionApplied,
        queueKey,
        resolvedBlockStreamingBreak,
        resolvedQueue,
        resolvedVerboseLevel,
        returnWithQueuedFollowupDrain,
        runFollowupTurn,
        runtimePolicySessionKey,
        sessionCtx,
        sessionKey,
        setActiveSessionEntry,
        storePath,
      } = current;
      const {
        autoCompactionCount,
        continuationExtractionFromBracket,
        continuationWorkReason,
        effectiveContinuationSignal,
        effectiveContinueWorkRequests,
        internalBracketTraceparent,
        runId,
        runResult,
        usage,
        verboseEnabled,
      } = accounting;
      const {
        completedSourceReplyDelivery,
        guardedReplyPayloads,
        responseUsageLine,
        wasSilentContinuation,
      } = prepared;
      let { activeSessionEntry } = prepared;

      let finalPayloads = guardedReplyPayloads;
      const prefixNotices: ReplyPayload[] = [];

      if (verboseEnabled && activeIsNewSession) {
        prefixNotices.push(
          setReplyPayloadMetadata(
            { text: `🧭 New session: ${followupRun.run.sessionId}` },
            { hostNotice: true },
          ),
        );
      }

      if (autoCompactionCount > 0) {
        const previousSessionId = accounting.expectedSession.sessionId;
        const refreshedSessionEntry =
          sessionKey && activeSessionStore ? activeSessionStore[sessionKey] : undefined;
        if (refreshedSessionEntry) {
          activeSessionEntry = refreshedSessionEntry;
          if (queueKey.trim()) {
            refreshQueuedFollowupSession({
              target: resolveFollowupSessionTarget(
                queueKey,
                followupRun.run,
                storePath,
                current.replyOperation,
              ),
              previousSessionId,
              nextSessionId: refreshedSessionEntry.sessionId,
              nextSessionFile: queueKey,
            });
          }
        }

        if (accounting.compactionNotice) {
          prefixNotices.push(accounting.compactionNotice);
        }
      }
      // Skip verbose/usage augmentation for silent continuations — a bare
      // CONTINUE_WORK should produce no user-visible output.
      const isHookBlockedRun = runResult.meta?.error?.kind === "hook_block";
      const rawAssistantText = isHookBlockedRun
        ? undefined
        : (runResult.meta?.finalAssistantRawText ?? runResult.meta?.finalAssistantVisibleText);
      const resolveReplyPolicy = (resolvedSessionKey: string) =>
        resolveSourceReplyPolicy({
          cfg,
          sessionCtx,
          sessionEntry: activeSessionEntry,
          sessionKey: resolvedSessionKey,
          runtimePolicySessionKey,
          opts,
        });
      const sourceReplyPolicy = sessionKey ? resolveReplyPolicy(sessionKey) : undefined;
      if (!wasSilentContinuation) {
        const trailingPluginStatusPayload = await buildReplyDiagnosticsPayload({
          activeSessionEntry,
          followupRun,
          accounting,
          cfg,
          storePath,
          userText: sessionCtx.commandText || sessionCtx.agentText,
          resolvedVerboseLevel,
          resolvedBlockStreamingBreak,
          preflightCompactionApplied,
        });
        if (prefixNotices.length > 0) {
          finalPayloads = [...prefixNotices, ...finalPayloads];
        }
        if (trailingPluginStatusPayload) {
          finalPayloads = [...finalPayloads, trailingPluginStatusPayload];
        }
        if (responseUsageLine) {
          finalPayloads = appendUsageLine(finalPayloads, responseUsageLine, {
            completedSourceReply:
              sourceReplyPolicy?.sourceReplyDeliveryMode === "message_tool_only" &&
              completedSourceReplyDelivery &&
              prepared.replyCompletion.outcome === "delivered",
          });
        }
        if (isHookBlockedRun) {
          finalPayloads = markBeforeAgentRunBlockedPayloads(finalPayloads);
        }
      }

      // Arm continuation only after the terminal completion commits, so a wake is never
      // visible for a turn whose bookkeeping or final custody rolled back.
      const settleAndScheduleContinuation = async () => {
        activeSessionEntry = (await completion?.complete()) ?? activeSessionEntry;
        setActiveSessionEntry(activeSessionEntry);
        await scheduleReplyContinuation({
          cfg,
          sessionKey,
          followupRun,
          runId,
          usage,
          effectiveContinuationSignal,
          continuationExtractionFromBracket,
          effectiveContinueWorkRequests,
          continuationWorkReason,
          internalBracketTraceparent,
          continuation,
          getActiveSessionEntry,
        });
        activeSessionEntry = getActiveSessionEntry() ?? activeSessionEntry;
      };

      // Silent continuations should produce no user-visible output.
      if (wasSilentContinuation) {
        await settleAndScheduleContinuation();
        return { result: returnWithQueuedFollowupDrain(undefined), accounting };
      }

      if (finalPayloads.length === 0 && effectiveContinuationSignal) {
        await settleAndScheduleContinuation();
        return { result: returnWithQueuedFollowupDrain(undefined), accounting };
      }

      const isStrandedReplyRetryRun = followupRun.strandedReplyRetry === true;
      if (
        sessionKey &&
        storePath &&
        runResult.meta?.terminalReply?.disposition !== "silent" &&
        prepared.replyCompletion.outcome !== "silent" &&
        (finalPayloads.length > 0 ||
          isStrandedReplyRetryRun ||
          runResult.meta?.terminalReply !== undefined)
      ) {
        const recoverySourceReplyPolicy = sourceReplyPolicy ?? resolveReplyPolicy(sessionKey);
        const assistantFinalText = normalizeAssistantFinalDeliveryText(
          runResult.meta?.finalAssistantVisibleText ?? rawAssistantText ?? "",
        );
        const recovery =
          prepared.replyCompletion.outcome === "pending" ||
          hasPendingAutomationContinuation(runResult.meta)
            ? { kind: "none" as const }
            : resolveStrandedReplyRecovery({
                base: followupRun,
                replyOperation: current.replyOperation,
                payloads: finalPayloads,
                finalText: assistantFinalText,
                terminalReply: runResult.meta?.terminalReply,
                sourceReplyDeliveryMode: recoverySourceReplyPolicy.sourceReplyDeliveryMode,
                sendPolicyDenied: recoverySourceReplyPolicy.sendPolicyDenied,
                successfulSourceReplyDelivery: completedSourceReplyDelivery,
                isRoomEvent: sessionCtx.InboundEventKind === "room_event",
              });
        if (recovery.kind === "retry") {
          warnPrivateMessageToolFinal({
            sessionKey,
            channel:
              sessionCtx.OriginatingChannel ??
              sessionCtx.Surface ??
              sessionCtx.Provider ??
              sessionDeliveryChannel(activeSessionEntry),
            finalTextLength: assistantFinalText.trim().length,
          });
        }
        if (recovery.kind === "diagnostic") {
          finalPayloads = [...finalPayloads, recovery.payload];
        } else if (recovery.kind === "retry") {
          const retryEnqueued = enqueueFollowupRun(
            queueKey,
            { ...recovery.run, controllerInput: undefined, controllerClaim: undefined },
            resolvedQueue,
            "none",
            runFollowupTurn,
            false,
            { position: "front", storePath },
          );
          if (!retryEnqueued) {
            finalPayloads = [...finalPayloads, createMissingReplyNotice()];
          }
        }
        const recoverablePendingFinalText = buildRecoverablePendingFinalDeliveryText(
          normalizePendingFinalRecoveryPayloads(finalPayloads),
        );
        const pendingText = recoverySourceReplyPolicy.suppressDelivery
          ? ""
          : (recoverablePendingFinalText ?? "");
        const canUseLocalTranscript =
          isInternalSourceReplyChannel(sessionCtx) && !prepared.reminderNoteAppended;
        const sendableFinalPayloads = recoverySourceReplyPolicy.suppressDelivery
          ? []
          : finalPayloads.filter((payload) => {
              const metadata = getReplyPayloadMetadata(payload);
              const committedSourceReply =
                metadata?.sourceReplyTranscriptMirror?.transcriptOwner === true;
              const committedLocalContent =
                canUseLocalTranscript &&
                (metadata?.localTranscriptDeliveryConfirmed === true || committedSourceReply) &&
                !metadata?.assistantMediaFailures?.length &&
                (committedSourceReply || (!payload.mediaUrl && !payload.mediaUrls?.length)) &&
                !payload.attachments?.length &&
                !payload.presentation &&
                !payload.interactive &&
                !payload.channelData &&
                !payload.location &&
                !payload.btw &&
                !payload.delivery &&
                !payload.spokenText &&
                !payload.ttsSupplement &&
                !metadata?.responsePrefix &&
                !metadata?.responseUsageLine;
              return (
                !committedLocalContent &&
                normalizePendingFinalDeliveryPayloads([payload]).length > 0
              );
            });
        if (sendableFinalPayloads.length > 0) {
          const commandOwner = getCommandOwnerAuthority(followupRun.run);
          const commandOwnerReference = commandOwner
            ? (commandOwner.recoveryReference ?? null)
            : undefined;
          const pendingFinalDeliveryIntentId = crypto.randomUUID();
          const expectedSessionId = activeSessionEntry?.sessionId ?? followupRun.run.sessionId;
          const pendingFinalDeliveries = sendableFinalPayloads.map((payload) => {
            const deliveryId = crypto.randomUUID();
            setReplyPayloadMetadata(payload, {
              pendingFinalDeliveryCompletion: {
                commandOwnerReference,
                agentId: followupRun.run.agentId,
                deliveryId,
                intentId: pendingFinalDeliveryIntentId,
                sessionId: expectedSessionId,
                sessionKey,
                storePath,
              },
            });
            return { id: deliveryId, state: "prepared" as const };
          });
          const pendingFinalDeliveryContext = resolveReplyRunDeliveryContext({
            cfg,
            sessionCtx,
            sessionEntry: activeSessionEntry,
            sessionKey,
            runtimePolicySessionKey,
            opts,
          });
          if (!completion) {
            throw new Error("Pending final delivery has no admitted completion actor");
          }
          const persistedPendingFinalDelivery = await completion.complete({
            ...(pendingText && commandOwnerReference === undefined
              ? { kind: "replayable" as const, text: pendingText }
              : { kind: "transport-only" as const }),
            intentId: pendingFinalDeliveryIntentId,
            deliveries: pendingFinalDeliveries,
            context: pendingFinalDeliveryContext,
            createdAt: Date.now(),
          });
          if (
            persistedPendingFinalDelivery?.sessionId !== expectedSessionId ||
            persistedPendingFinalDelivery.pendingFinalDelivery?.intentId !==
              pendingFinalDeliveryIntentId
          ) {
            throw new Error("pending final delivery session changed or was deleted");
          }
          activeSessionEntry = persistedPendingFinalDelivery;
        }
      }
      await settleAndScheduleContinuation();
      const reply = returnWithQueuedFollowupDrain(
        finalPayloads.length <= 1 ? finalPayloads[0] : finalPayloads,
      );
      await scheduleMaintenance(current, accounting, activeSessionEntry);
      return { result: reply, accounting };
    },
  );
  if (completedAccounting.autoCompactionCount > 0 && context.sessionKey) {
    const { queuedDelegates } = await dispatchPostCompactionDelegates({
      cfg: context.cfg,
      compactionCount: completedAccounting.compactionCount,
      continuationSignalKind: completedAccounting.effectiveContinuationSignal?.kind,
      followupRun: context.followupRun,
      postCompactionDelegatesToPreserve: context.continuation.postCompactionDelegatesToPreserve,
      releaseTraceparent: context.execution.compactionTraceparent,
      sessionEntry: completedAccounting.activeSessionEntry,
      sessionKey: context.sessionKey,
      sessionStore: context.activeSessionStore,
      storePath: context.storePath,
    });
    emitContinuationCompactionReleasedSpan({
      releasedCount: queuedDelegates,
      compactionId: completedAccounting.compactionCount,
      traceparent: context.execution.compactionTraceparent,
    });
  }
  markReplyRunStep(context.replyOperation, "turn-successor");
  if (context.sessionKey && context.storePath && context.execution.status === "ok") {
    await enqueueTurnSuccessor({
      admittedGoalId: context.admittedGoalBudget?.id,
      goalActive: completedAccounting.activeSessionEntry?.goal?.status === "active",
      base: context.followupRun,
      result: completedAccounting.runResult,
      expectedSession: completedAccounting.expectedSession,
      sessionKey: context.sessionKey,
      storePath: context.storePath,
      reader: getReplyOperationSessionReader(context.replyOperation),
      queueKey: context.queueKey,
      settings: context.resolvedQueue,
      sourceRunId: context.runId,
      operation: context.replyOperation,
      runFollowup: context.runFollowupTurn,
    });
  }
  return context.returnWithQueuedFollowupDrain(result);
}
