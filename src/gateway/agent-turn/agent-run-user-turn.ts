import { randomUUID } from "node:crypto";
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import { buildAgentRunTerminalOutcome } from "../../agents/agent-run-terminal-outcome.js";
import {
  claimExecApprovalFollowupRuntimeHandoff,
  finalizeExecApprovalFollowupRuntimeHandoff,
  releaseExecApprovalFollowupRuntimeHandoff,
} from "../../agents/bash-tools.exec-approval-followup-state.js";
import {
  buildExecApprovalContinuationPrompt,
  EXEC_APPROVAL_FOLLOWUP_HANDOFF_MESSAGE,
  type ExecApprovalContinuationPromptRange,
} from "../../agents/bash-tools.exec-approval-output.js";
import type { ExecElevatedDefaults } from "../../agents/bash-tools.exec-types.js";
import { runAgentHarnessBeforeMessageWriteHook } from "../../agents/harness/hook-helpers.js";
import type { RuntimeContextFragment } from "../../agents/internal-runtime-context.js";
import type { ReplyExpectation } from "../../agents/reply-completion.js";
import { captureRequesterOrigin, type RequesterOrigin } from "../../agents/requester-origin.js";
import { isAgentRunRestartAbortReason } from "../../agents/run-termination.js";
import { isSubagentAnnounceCompletionHandoff } from "../../agents/subagents/announce/subagent-announce-handoff.js";
import { prepareCommandOwnerAuthority } from "../../auto-reply/command-owner-facts.js";
import type { InternalSessionEntry } from "../../config/sessions.js";
import { readSessionSubmittedInput } from "../../config/sessions/session-accessor.pending-inputs.js";
import { assertFailedSubagentInput } from "../../config/sessions/session-pending-input-source.js";
import { restartResumeSkipReason } from "../../config/sessions/session-run-lifecycle-projection.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { deleteMediaBuffer } from "../../media/store.js";
import {
  annotateInterSessionPromptText,
  isCompletionReportInputProvenance,
  isSubagentCoordinationInputProvenance,
  normalizeInputProvenance,
  type InputProvenance,
} from "../../sessions/input-provenance.js";
import { recordSessionParticipantBestEffort } from "../../sessions/session-participant-recording.js";
import type { UserTurnInput } from "../../sessions/user-turn-input.types.js";
import { readUserTurnRequesterOrigin } from "../../sessions/user-turn-transcript-admission.js";
import { retainsUserTurnTranscriptMedia } from "../../sessions/user-turn-transcript-media.js";
import {
  completeUserTurnProcessing,
  settleUserTurnPendingInput,
} from "../../sessions/user-turn-transcript-processing.js";
import {
  buildRunUserTurnIdempotencyKey,
  createUserTurnTranscriptRecorder,
  type UserTurnTranscriptRecorder,
} from "../../sessions/user-turn-transcript.js";
import type { SubagentCompletion } from "../../shared/subagent-completion.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel-constants.js";
import {
  INLINE_IMAGE_DURABLE_OMISSION_MARKER,
  persistInboundImagesForTranscript,
  type ChatImageContent,
  type OffloadedRef,
} from "../chat-attachments.js";
import { readInProcessSubagentResume } from "../in-process-subagent-resume.js";
import { decodeQueuedOperatorRecoverySource } from "../operator-run-recovery-source.codec.js";
import {
  captureOrdinaryOperatorRecoverySource,
  captureOwnerRelaySource,
} from "../operator-run-recovery-source.js";
import { readQueuedChatInputAdmission } from "../queued-chat-input-admission.js";
import type { AgentRunRequest } from "../server-methods/agent-request-types.js";
import { resolveSessionRuntimeCwd } from "../server-methods/agent-session-reset.js";
import { isDirectGatewayUserClient } from "../server-methods/cron-creator-authority-admission.js";
import { gatewayClientSenderFields } from "../server-methods/gateway-client-identity.js";
import { isAttendedSessionCreator } from "../server-methods/gateway-personal-caller.js";
import { resolveGatewayInputParticipant } from "../session-input-participant.js";
import {
  readSessionSendDeliveryAdmission,
  sessionSendReplyBelongsToPeer,
} from "../session-send-delivery.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "../session-utils-store-worker.js";
import { formatForLog } from "../ws-log.js";
import type { RequesterSettleWakeReplay } from "./internal-facade.types.js";
import type { AgentTurnContext, AgentTurnIo, AgentTurnPrincipal } from "./types.js";

function captureOwnerAgentSource(
  params: Parameters<typeof prepareAgentRunUserTurn>[0],
  caller: NonNullable<NonNullable<typeof params.client>["internal"]>["agentToolCaller"],
) {
  if (!caller?.workerMessageOwner) {
    return undefined;
  }
  const source = captureOwnerRelaySource(params.admittedOperatorAuthority, caller);
  if (source.kind !== "gateway" && source.kind !== "local-owner") {
    return source;
  }
  if (
    params.images.length ||
    params.offloadedRefs.length ||
    params.request.extraSystemPrompt ||
    params.request.cwd
  ) {
    return {
      kind: "unavailable" as const,
      reason: "no-source" as const,
      ownerRelay: source.ownerRelay,
    };
  }
  const { provider, model, thinking, timeout, lane } = params.request;
  return decodeQueuedOperatorRecoverySource({
    ...source,
    agentRequest: {
      idempotencyKey: params.runId,
      provider,
      model,
      thinking,
      timeout,
      lane,
      toolsAllow: params.client?.internal?.pluginSubagentToolsAllow,
      deliver: false,
    },
  });
}

export function isDirectAgentUserRequest(
  params: Pick<
    Parameters<typeof prepareAgentRunUserTurn>[0],
    "client" | "inputProvenance" | "suppressVisibleSessionEffects" | "request"
  >,
): boolean {
  return (
    isDirectGatewayUserClient(params.client) &&
    !params.client?.internal?.agentToolCaller &&
    !params.inputProvenance &&
    !params.suppressVisibleSessionEffects &&
    !params.request.swarmCollector &&
    !params.request.internalEvents?.length
  );
}

function captureQueuedAgentSource(params: Parameters<typeof prepareAgentRunUserTurn>[0]) {
  if (
    params.inputProvenance ||
    !params.resolvedSessionKey ||
    !isAttendedSessionCreator(params.client) ||
    restartResumeSkipReason(params.resolvedSessionKey, params.sessionEntry)
  ) {
    return undefined;
  }
  const source = captureOrdinaryOperatorRecoverySource(params.admittedOperatorAuthority);
  if (source?.kind !== "gateway" && source?.kind !== "local-owner") {
    return undefined;
  }
  const { message: _message, ...agentRequest } = params.request;
  try {
    const toolsAllow = params.client?.internal?.pluginSubagentToolsAllow;
    return decodeQueuedOperatorRecoverySource({
      ...source,
      agentRequest: { ...agentRequest, toolsAllow },
    });
  } catch {
    return undefined;
  }
}

export type PreparedAgentRunUserTurn = {
  privateCompletion?: true;
  replyExpectation?: ReplyExpectation;
  bashElevated?: ExecElevatedDefaults;
  claimedExecApprovalFollowupHandoffId?: string;
  execApprovalFollowupHandoffClaimId: string;
  execApprovalContinuationPromptRange?: ExecApprovalContinuationPromptRange;
  message: string;
  runtimeContextFragments?: RuntimeContextFragment[];
  inputProvenance?: InputProvenance;
  recorder?: UserTurnTranscriptRecorder;
  requesterOrigin?: RequesterOrigin;
  runtimePolicySessionKey?: string;
  senderIsOwner: boolean;
  suppressPromptPersistence: boolean;
  releaseProcessingAbortObserver?: () => void;
};

export function reconcileAgentRunUserTurnCompletion(
  userTurn: PreparedAgentRunUserTurn,
  accepted: { runId: string },
  cleanupPreaccept: () => Promise<void>,
  io: AgentTurnIo,
): Promise<void> | undefined {
  const completion = userTurn.recorder?.getProcessingCompletion?.();
  if (!completion) {
    return undefined;
  }
  return cleanupPreaccept().then(() => {
    io.emitAcceptance(
      [
        true,
        {
          ...accepted,
          status: completion.status,
          summary: completion.reason,
          ...(completion.stopReason ? { stopReason: completion.stopReason } : {}),
          ...(completion.reason === "completed" ? { inputProcessingCompleted: true } : {}),
        },
        undefined,
      ],
      { runId: accepted.runId },
    );
  });
}

export function recordAgentRunUserTurnParticipant(
  params: {
    client: AgentTurnPrincipal | null;
    inputProvenance?: InputProvenance;
    resolvedSessionKey?: string;
    suppressVisibleSessionEffects: boolean;
    promptedAt: number;
    activeSessionAgentId: string;
    context: Pick<AgentTurnContext, "logGateway">;
  },
  userTurn: PreparedAgentRunUserTurn,
  storePath: string,
): void {
  const participant = resolveGatewayInputParticipant(params.client, params.inputProvenance);
  if (
    participant &&
    params.resolvedSessionKey &&
    !params.suppressVisibleSessionEffects &&
    !userTurn.suppressPromptPersistence
  ) {
    recordSessionParticipantBestEffort({
      identity: participant,
      promptedAt: params.promptedAt,
      agentId: params.activeSessionAgentId,
      sessionKey: params.resolvedSessionKey,
      storePath,
      onError: (error) =>
        params.context.logGateway.warn(
          `agent participant persistence failed: ${formatForLog(error)}`,
        ),
    });
  }
}

export async function prepareAgentRunUserTurn(params: {
  admittedOperatorAuthority?: AdmittedRunOperatorAuthority;
  assertCurrent: () => void;
  onUserTurnMediaPersisted: () => void;
  assertCompletionCurrent?: () => void;
  onTranscriptCommitted?: (runId: string) => void | Promise<void>;
  privateCompletion?: true;
  replyExpectation?: ReplyExpectation;
  settleWakeReplay?: RequesterSettleWakeReplay;
  subagentCompletions?: readonly SubagentCompletion[];
  abortSignal?: AbortSignal;
  getAbortStopReason?: () => string;
  request: AgentRunRequest;
  cfg: OpenClawConfig;
  cfgForAgent?: OpenClawConfig;
  sessionEntry?: InternalSessionEntry;
  freshChildStorePath?: string;
  resolvedSessionKey?: string;
  requestedSessionKeyRaw?: string;
  admittedSessionId: string;
  activeSessionAgentId: string;
  resolvedThreadId?: string | number;
  suppressVisibleSessionEffects: boolean;
  requestedPromptPersistenceSuppression: boolean;
  canUseInternalRuntimeHandoff: boolean;
  execApprovalFollowupApprovalId?: string;
  message: string;
  effectiveTranscriptInputText: string;
  images: ChatImageContent[];
  offloadedRefs: OffloadedRef[];
  inputProvenance?: InputProvenance;
  runId: string;
  client: AgentTurnPrincipal | null;
  senderIsOwner: boolean;
  context: AgentTurnContext;
}): Promise<PreparedAgentRunUserTurn> {
  const caller = params.client?.internal?.agentToolCaller;
  const operatorAuthority = params.client?.internal?.operatorRunAuthority;
  const requester = gatewayClientSenderFields(params.client).sender;
  let requesterOrigin = caller
    ? captureRequesterOrigin(caller)
    : operatorAuthority ||
        (params.client?.authenticatedUserProfile && !params.client.internal?.syntheticClient)
      ? captureRequesterOrigin({
          sessionKey: params.resolvedSessionKey,
          operatorProfileId:
            operatorAuthority?.profileId ?? params.client?.authenticatedUserProfile?.profileId,
          senderId: requester?.id,
          senderName: requester?.name,
        })
      : undefined;
  const execApprovalFollowupHandoffClaimId = randomUUID();
  let claimedExecApprovalFollowupHandoffId: string | undefined;
  let createdMediaIds: string[] = [];
  let recorder: UserTurnTranscriptRecorder | undefined;
  try {
    const claimFollowup = (sessionKey: string | undefined) =>
      claimExecApprovalFollowupRuntimeHandoff({
        handoffId: params.request.internalRuntimeHandoffId,
        approvalId: params.execApprovalFollowupApprovalId,
        idempotencyKey: params.runId,
        sessionKey,
        claimId: execApprovalFollowupHandoffClaimId,
      });
    let execApprovalFollowupRuntimeHandoff: ReturnType<typeof claimFollowup>;
    if (params.canUseInternalRuntimeHandoff && params.execApprovalFollowupApprovalId) {
      execApprovalFollowupRuntimeHandoff = claimFollowup(params.resolvedSessionKey);
      if (
        !execApprovalFollowupRuntimeHandoff &&
        params.requestedSessionKeyRaw &&
        params.requestedSessionKeyRaw !== params.resolvedSessionKey
      ) {
        execApprovalFollowupRuntimeHandoff = claimFollowup(params.requestedSessionKeyRaw);
      }
    }
    if (execApprovalFollowupRuntimeHandoff) {
      claimedExecApprovalFollowupHandoffId = params.request.internalRuntimeHandoffId;
    }

    let message = params.message;
    const runtimeContextFragments = params.client?.internal?.runtimeContextFragments;
    let effectiveTranscriptInputText = params.effectiveTranscriptInputText;
    let execApprovalContinuationPromptRange: ExecApprovalContinuationPromptRange | undefined;
    if (execApprovalFollowupRuntimeHandoff?.resultText !== undefined) {
      const continuation = buildExecApprovalContinuationPrompt(
        execApprovalFollowupRuntimeHandoff.resultText,
      );
      message = continuation.message;
      effectiveTranscriptInputText = continuation.message;
      execApprovalContinuationPromptRange = continuation.resultRange;
    } else if (message === EXEC_APPROVAL_FOLLOWUP_HANDOFF_MESSAGE) {
      throw new Error("exec approval followup runtime handoff is unavailable");
    }

    const settleWakeReplay = params.settleWakeReplay;
    const failedInput = readInProcessSubagentResume(params.client?.internal)?.recovery?.failedInput;
    if (
      failedInput &&
      (params.suppressVisibleSessionEffects ||
        params.requestedPromptPersistenceSuppression ||
        !params.resolvedSessionKey)
    ) {
      throw new Error("The original task input no longer belongs to this session.");
    }
    if (failedInput) {
      assertFailedSubagentInput(failedInput, params.admittedSessionId, message);
    }
    if (
      settleWakeReplay &&
      (!params.runId.startsWith("announce:") ||
        params.inputProvenance?.kind !== "inter_session" ||
        params.inputProvenance.sourceTool !== "subagent_settle" ||
        !params.inputProvenance.sourceSessionKey ||
        !settleWakeReplay.sourceSessionKeys.includes(params.inputProvenance.sourceSessionKey))
    ) {
      throw new Error("Settle replay requires an exact internal frozen-cohort source");
    }
    let inputProvenance = params.inputProvenance;
    if (
      params.privateCompletion &&
      (params.request.deliver !== false ||
        params.request.expectedExistingSessionId !== params.admittedSessionId ||
        !params.runId.startsWith("announce:") ||
        params.inputProvenance?.kind !== "inter_session" ||
        !["subagent_announce", "subagent_settle"].includes(params.inputProvenance.sourceTool ?? ""))
    ) {
      throw new Error(
        "Private completion requires an exact internal requester turn with delivery disabled",
      );
    }
    const trackRequesterCompletion =
      params.privateCompletion ||
      settleWakeReplay !== undefined ||
      isSubagentAnnounceCompletionHandoff({
        inputProvenance: params.inputProvenance,
        internalEvents: params.request.internalEvents,
      });
    const suppressPromptPersistence =
      !params.privateCompletion && params.requestedPromptPersistenceSuppression;
    if (
      params.resolvedSessionKey &&
      !params.suppressVisibleSessionEffects &&
      !suppressPromptPersistence
    ) {
      const persistedMedia = await persistInboundImagesForTranscript({
        images: params.images,
        offloadedRefs: params.offloadedRefs,
        log: params.context.logGateway,
        logContext: "agent",
        assertCurrent: params.assertCurrent,
      });
      createdMediaIds = persistedMedia.entries
        .filter((entry) => entry.imageKind === "inline")
        .map((entry) => entry.id);
      params.assertCurrent();
      const media = persistedMedia.entries.map((entry) => entry.fact);
      const slots = persistedMedia.entries.flatMap((entry, factIndex) =>
        entry.imageKind ? [{ kind: entry.imageKind, factIndex }] : [],
      );
      const resolveTarget = async () => {
        params.assertCurrent();
        const loaded = params.freshChildStorePath
          ? {
              entry: params.sessionEntry,
              storePath: params.freshChildStorePath,
              store: undefined,
            }
          : await loadGatewaySessionEntryReadOnlyInWorker({
              cfg: params.cfgForAgent ?? params.cfg,
              key: params.resolvedSessionKey!,
              agentId: params.activeSessionAgentId,
              assertActive: params.assertCurrent,
              excludeInternalEffects: true,
            });
        params.assertCurrent();
        const latestEntry = loaded.entry;
        const loadedSessionId = latestEntry?.sessionId?.trim();
        if (
          !params.freshChildStorePath &&
          (!latestEntry || loadedSessionId !== params.admittedSessionId)
        ) {
          return undefined;
        }
        return {
          sessionId: params.admittedSessionId,
          expectedSessionId: params.admittedSessionId,
          sessionKey: params.resolvedSessionKey!,
          sessionEntry: latestEntry,
          sessionStore: loaded.store,
          storePath: loaded.storePath,
          agentId: params.activeSessionAgentId,
          cwd: resolveSessionRuntimeCwd({ sessionEntry: latestEntry }),
          ...(params.resolvedThreadId != null ? { threadId: params.resolvedThreadId } : {}),
          config: params.cfgForAgent ?? params.cfg,
        };
      };
      const completionTarget = trackRequesterCompletion ? await resolveTarget() : undefined;
      const senderFields = gatewayClientSenderFields(params.client);
      if (completionTarget) {
        const submitted = await readSessionSubmittedInput(
          completionTarget,
          buildRunUserTurnIdempotencyKey(params.runId),
        );
        params.assertCurrent();
        const sender = senderFields.sender;
        const metadata = submitted?.["__openclaw"];
        const acceptedOrigin = metadata?.requesterOrigin;
        if (
          !caller &&
          operatorAuthority?.profileId &&
          acceptedOrigin?.operatorProfileId === operatorAuthority.profileId &&
          acceptedOrigin.sessionKey === params.resolvedSessionKey
        ) {
          requesterOrigin = acceptedOrigin;
        }
        const senderId = sender?.id ?? requesterOrigin?.operatorProfileId;
        if (senderId && metadata?.senderId === senderId) {
          senderFields.sender = {
            ...sender,
            id: senderId,
            name: typeof metadata.senderName === "string" ? metadata.senderName : undefined,
          };
        }
      }
      const peerDelivery = readSessionSendDeliveryAdmission({
        runId: params.runId,
        sessionKey: params.resolvedSessionKey,
        sessionId: params.admittedSessionId,
        agentId: params.activeSessionAgentId,
      });
      const replyRecipient =
        peerDelivery && sessionSendReplyBelongsToPeer(peerDelivery.delivery)
          ? {
              agentId: peerDelivery.delivery.source.agentId,
              sessionKey: peerDelivery.delivery.source.sessionKey,
            }
          : undefined;
      const input: UserTurnInput = {
        subagentCompletions: params.subagentCompletions,
        ...(replyRecipient ? { replyRecipient } : {}),
        ...(params.privateCompletion ||
        isCompletionReportInputProvenance(params.inputProvenance) ||
        isSubagentCoordinationInputProvenance(params.inputProvenance)
          ? { display: false as const }
          : {}),
        text:
          persistedMedia.omission === "inline-image-save-failed"
            ? [effectiveTranscriptInputText, INLINE_IMAGE_DURABLE_OMISSION_MARKER]
                .filter(Boolean)
                .join("\n")
            : effectiveTranscriptInputText,
        timestamp: Date.now(),
        idempotencyKey:
          failedInput?.idempotency_key ?? buildRunUserTurnIdempotencyKey(params.runId),
        ...senderFields,
        senderIsOwner: params.senderIsOwner,
        requesterOrigin,
        ...(params.inputProvenance ? { provenance: params.inputProvenance } : {}),
        ...(media.length > 0 ? { media } : {}),
        ...(slots.length > 0 ? { mediaImageLayout: { slots } } : {}),
      };
      recorder = createUserTurnTranscriptRecorder({
        trackInputCompletion: trackRequesterCompletion || peerDelivery !== undefined,
        awaitsCommittedReply: isDirectAgentUserRequest(params),
        pendingInputReplaySourceSessionKeys: settleWakeReplay?.sourceSessionKeys,
        input,
        target: trackRequesterCompletion
          ? () => {
              params.assertCurrent();
              return completionTarget;
            }
          : resolveTarget,
        errorContext: "gateway agent user turn transcript",
        ...(params.onTranscriptCommitted
          ? params.request.internalEvents?.length
            ? { onInputSubmitted: () => params.onTranscriptCommitted?.(params.runId) }
            : { onMessagePersisted: () => params.onTranscriptCommitted?.(params.runId) }
          : {}),
        beforeMessageWrite: (writeContext) => {
          const preparedMessage = runAgentHarnessBeforeMessageWriteHook(writeContext);
          params.assertCurrent();
          return preparedMessage;
        },
        onPersistenceError: (error) => {
          params.context.logGateway.warn(
            `gateway agent user transcript persistence failed: ${formatForLog(error)}`,
          );
        },
      });
      const recoveryEntry = settleWakeReplay
        ? completionTarget?.sessionEntry
        : params.inputProvenance?.kind === "inter_session" &&
            params.inputProvenance.sourceTool === "sessions_send" &&
            !params.request.deliver &&
            !caller?.workerMessageOwner
          ? params.sessionEntry
          : undefined;
      const recoverySource =
        caller?.workerMessageOwner &&
        params.inputProvenance?.kind === "external_user" &&
        params.inputProvenance.sourceTool === "sessions_send" &&
        !params.request.deliver &&
        params.sessionEntry &&
        params.resolvedSessionKey &&
        !restartResumeSkipReason(params.resolvedSessionKey, params.sessionEntry)
          ? captureOwnerAgentSource(params, caller)
          : recoveryEntry &&
              [undefined, "subagent"].includes(
                restartResumeSkipReason(params.resolvedSessionKey, recoveryEntry),
              )
            ? captureOrdinaryOperatorRecoverySource(params.admittedOperatorAuthority)
            : captureQueuedAgentSource(params);
      if (
        !(await recorder.stageApproved!({
          runId: failedInput?.run_id ?? params.runId,
          recoverySource:
            recoverySource && caller?.senderPermissionMode
              ? { ...recoverySource, permissionCeiling: caller.senderPermissionMode }
              : recoverySource,
          retryCancelled: trackRequesterCompletion || failedInput !== undefined,
          recoverQueuedInput: failedInput
            ? { ...failedInput, failedTask: true }
            : readQueuedChatInputAdmission(params.runId)?.recoverQueuedInput,
          storageTarget: params.freshChildStorePath
            ? {
                agentId: params.activeSessionAgentId,
                sessionId: params.admittedSessionId,
                sessionKey: params.resolvedSessionKey,
                storePath: params.freshChildStorePath,
              }
            : undefined,
          assertCurrent: () => {
            params.assertCurrent();
            settleWakeReplay?.assertCurrent();
          },
          assertAdmittedCurrent: params.assertCurrent,
          assertCompletionCurrent: params.assertCompletionCurrent,
        })) &&
        !recorder.getProcessingCompletion?.()
      ) {
        throw new Error("agent turn was not durably admitted");
      }
      if (failedInput && recorder.getPendingInputMessage?.()?.content !== message) {
        throw new Error("Retry requires the original unread task input.");
      }
      if (settleWakeReplay || failedInput) {
        inputProvenance = normalizeInputProvenance(recorder.getPendingInputMessage?.()?.provenance);
      }
      requesterOrigin = readUserTurnRequesterOrigin(recorder) ?? requesterOrigin;
    }

    const requesterOwner =
      requesterOrigin?.messageProvider &&
      requesterOrigin.messageProvider !== INTERNAL_MESSAGE_CHANNEL &&
      !requesterOrigin.operatorProfileId
        ? await prepareCommandOwnerAuthority(params.cfg, {
            channel: requesterOrigin.messageProvider,
            accountId: requesterOrigin.accountId ?? undefined,
            senderId: requesterOrigin.senderId ?? undefined,
            senderE164: requesterOrigin.senderE164 ?? undefined,
          })
        : undefined;
    params.assertCurrent();
    const senderIsOwner = params.senderIsOwner || requesterOwner?.isCurrent(params.cfg) === true;

    let releaseProcessingAbortObserver: (() => void) | undefined;
    if (trackRequesterCompletion && recorder && !recorder.getProcessingCompletion?.()) {
      const recordAbort = () => {
        const stopReason = isAgentRunRestartAbortReason(params.abortSignal?.reason)
          ? "restart"
          : (params.getAbortStopReason?.() ?? "rpc");
        if (stopReason === "timeout") {
          return;
        }
        void completeUserTurnProcessing(
          recorder,
          buildAgentRunTerminalOutcome({ status: "error", stopReason }),
        ).catch((error: unknown) => {
          params.context.logGateway.warn(
            `private input cancellation persistence failed: ${formatForLog(error)}`,
          );
        });
      };
      params.abortSignal?.addEventListener("abort", recordAbort, { once: true });
      releaseProcessingAbortObserver = () =>
        params.abortSignal?.removeEventListener("abort", recordAbort);
      if (params.abortSignal?.aborted) {
        recordAbort();
      }
    }
    return {
      ...(params.privateCompletion ? { privateCompletion: true as const } : {}),
      replyExpectation: params.replyExpectation,
      ...(releaseProcessingAbortObserver ? { releaseProcessingAbortObserver } : {}),
      ...(execApprovalFollowupRuntimeHandoff?.bashElevated
        ? { bashElevated: execApprovalFollowupRuntimeHandoff.bashElevated }
        : {}),
      ...(claimedExecApprovalFollowupHandoffId ? { claimedExecApprovalFollowupHandoffId } : {}),
      execApprovalFollowupHandoffClaimId,
      ...(execApprovalContinuationPromptRange ? { execApprovalContinuationPromptRange } : {}),
      message,
      ...(runtimeContextFragments ? { runtimeContextFragments } : {}),
      inputProvenance,
      ...(recorder ? { recorder } : {}),
      senderIsOwner,
      requesterOrigin,
      runtimePolicySessionKey:
        caller?.sessionKey === params.resolvedSessionKey
          ? caller?.runtimePolicySessionKey
          : undefined,
      suppressPromptPersistence,
    };
  } catch (error) {
    const mediaRetained = recorder !== undefined && retainsUserTurnTranscriptMedia(recorder);
    if (mediaRetained) {
      params.onUserTurnMediaPersisted();
    }
    const failure = await releasePreparedAgentRunUserTurnAfterFailure(
      { recorder, claimedExecApprovalFollowupHandoffId, execApprovalFollowupHandoffClaimId },
      error,
      params.abortSignal,
    );
    if (!mediaRetained) {
      await Promise.allSettled(createdMediaIds.map((id) => deleteMediaBuffer(id, "inbound")));
    }
    throw failure;
  }
}

export function annotateAgentRunUserTurnPrompt(params: {
  message: string;
  inputProvenance?: InputProvenance;
  execApprovalContinuationPromptRange?: ExecApprovalContinuationPromptRange;
}) {
  const message = annotateInterSessionPromptText(params.message, params.inputProvenance);
  let execApprovalContinuationPromptRange = params.execApprovalContinuationPromptRange;
  if (execApprovalContinuationPromptRange) {
    if (!message.endsWith(params.message)) {
      throw new Error("exec approval continuation prompt range could not be annotated");
    }
    const offset = message.length - params.message.length;
    execApprovalContinuationPromptRange = {
      start: offset + execApprovalContinuationPromptRange.start,
      end: offset + execApprovalContinuationPromptRange.end,
    };
  }
  return { message, execApprovalContinuationPromptRange };
}

export function finalizePreparedAgentRunUserTurn(prepared: PreparedAgentRunUserTurn): void {
  const handoffId = prepared.claimedExecApprovalFollowupHandoffId;
  if (!handoffId) {
    return;
  }
  if (
    !finalizeExecApprovalFollowupRuntimeHandoff({
      handoffId,
      claimId: prepared.execApprovalFollowupHandoffClaimId,
    })
  ) {
    throw new Error("exec approval followup runtime handoff expired before dispatch");
  }
}

export async function releasePreparedAgentRunUserTurn(
  prepared: Pick<
    PreparedAgentRunUserTurn,
    | "recorder"
    | "releaseProcessingAbortObserver"
    | "claimedExecApprovalFollowupHandoffId"
    | "execApprovalFollowupHandoffClaimId"
  >,
  disposition: "cancelled" | "interrupted" = "cancelled",
  signal?: AbortSignal,
  failure?: unknown,
  accepted = true,
): Promise<void> {
  try {
    prepared.releaseProcessingAbortObserver?.();
  } finally {
    try {
      await settleUserTurnPendingInput(
        prepared.recorder,
        signal,
        failure,
        false,
        disposition,
        accepted,
      );
    } finally {
      releaseExecApprovalFollowupRuntimeHandoff({
        handoffId: prepared.claimedExecApprovalFollowupHandoffId,
        claimId: prepared.execApprovalFollowupHandoffClaimId,
      });
    }
  }
}

export class AgentRunUserTurnCleanupError extends AggregateError {
  constructor(error: unknown, cleanupError: unknown) {
    super(
      [error, cleanupError],
      `${formatForLog(error)}; pending input cleanup failed: ${formatForLog(cleanupError)}`,
    );
  }
}

export async function releasePreparedAgentRunUserTurnAfterFailure(
  prepared: Parameters<typeof releasePreparedAgentRunUserTurn>[0],
  error: unknown,
  signal: AbortSignal | undefined,
  accepted = false,
): Promise<unknown> {
  try {
    await releasePreparedAgentRunUserTurn(prepared, "cancelled", signal, error, accepted);
    return error;
  } catch (cleanupError) {
    return new AgentRunUserTurnCleanupError(error, cleanupError);
  }
}
