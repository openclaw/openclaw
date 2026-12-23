import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { isControlUiClient } from "../../../packages/gateway-protocol/src/client-info.js";
import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import { resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import { bindWorkerToolPreparation } from "../../agents/harness/host-private-capabilities.js";
import { bindPreparedToolAuthority } from "../../agents/harness/tool-authority-preparation.js";
import { resolveCommandAuthorizationAsync } from "../../auto-reply/command-auth.js";
import { resolveEnvelopeFormatOptions } from "../../auto-reply/envelope.js";
import type { GetReplyOptions } from "../../auto-reply/get-reply-options.types.js";
import { buildInboundMediaNoteProjection } from "../../auto-reply/media-note.js";
import { emitInboundMessageAuditTerminal } from "../../auto-reply/reply/dispatch-from-config.audit.js";
import { finalizeInboundContext } from "../../auto-reply/reply/inbound-context.js";
import { hasInboundAudio } from "../../auto-reply/reply/inbound-media.js";
import { buildInboundUserContext } from "../../auto-reply/reply/inbound-meta.js";
import {
  MessageInjectionPolicyMismatchError,
  MessageInjectionTargetUnavailableError,
  type ReplyMessageInjectionReply,
} from "../../auto-reply/reply/message-injection-authority.js";
import { emitMessageReceivedHooks } from "../../auto-reply/reply/message-received-hooks.js";
import { refuseCollaborativeSteering } from "../../auto-reply/reply/queue/lifecycle.js";
import { resolveQueueSettings } from "../../auto-reply/reply/queue/settings-runtime.js";
import type { InternalFollowupRun } from "../../auto-reply/reply/queue/types.js";
import type { ReplyOperationRunState } from "../../auto-reply/reply/reply-operation-run-state.js";
import { resolveInboundReplyToolAuthorityOverlay } from "../../auto-reply/reply/reply-tool-authority.js";
import {
  prepareSteeringDelivery,
  shouldWaitForAutomation,
} from "../../auto-reply/reply/steering-delivery-preparation.js";
import type { RuntimeMsgContext } from "../../auto-reply/templating.js";
import type { SessionEntry } from "../../config/sessions.js";
import { updateSessionEntry } from "../../config/sessions/session-accessor.js";
import type { QueueConfig } from "../../config/types.messages.js";
import { logVerbose } from "../../globals.js";
import { isDiagnosticsEnabled } from "../../infra/diagnostic-events.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { logMessageProcessed, logMessageReceived } from "../../logging/diagnostic.js";
import type { InboundDocumentContext } from "../../media-understanding/file-context.js";
import { hasStagedMediaFacts } from "../../media/media-facts.js";
import { finalizeRuntimePromptImages } from "../../media/runtime-prompt-image-provenance.js";
import { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import { isProgressCardRefreshInputProvenance } from "../../sessions/input-provenance.js";
import type { SessionControllerInput } from "../../sessions/session-controller.contracts.js";
import { captureReplySessionExecutionSelection } from "../../sessions/session-controller.execution-selection.js";
import {
  finalizeReplyMessageInjectionAttempt,
  type ReplyBackendQueueMessageOptions,
  type ReplyMessageInjectionAttempt,
  type ReplyMessageInjectionTarget,
} from "../../sessions/session-controller.js";
import { waitForReplyMessageInjectionReply } from "../../sessions/session-controller.message-injection.js";
import { prepareReplyMessageContinuation } from "../../sessions/session-controller.message-join.js";
import {
  getRpcSourceIdentity,
  getRpcSourceLifecycleGeneration,
  type RpcSourceRef,
} from "../../sessions/session-controller.rpc-sources.js";
import {
  beginSessionControllerQueuedSteer,
  beginSessionControllerSteer,
} from "../../sessions/session-controller.steer.js";
import { recordAcceptedSessionParticipantInput } from "../../sessions/session-participant-input-recording.js";
import type { UserTurnTranscriptPersistResult } from "../../sessions/user-turn-transcript.types.js";
import { createLazyImportLoader } from "../../shared/lazy-promise.js";
import { REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME } from "../../talk/agent-consult-tool.js";
import { resolveClientVoiceRunBinding } from "../../talk/client-voice-session.js";
import { buildTimeoutAbortSignal } from "../../utils/fetch-timeout.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel-constants.js";
import { captureAgentJobSession, setGatewayDedupeEntry } from "../agent-turn/agent-job.js";
import type { ChatImageContent } from "../chat-attachments.js";
import { broadcastChatError, broadcastChatFinal } from "./chat-broadcast.js";
import type { ChatSendDiagnostics } from "./chat-send-diagnostics.js";
import { buildChatSendReplyInjectionText } from "./chat-send-reply-context.js";
import type { NormalizedChatSendRequest } from "./chat-send-request.js";
import type { PreparedChatSendSession } from "./chat-send-session.js";
import type { prepareChatSendUserTurn } from "./chat-send-user-turn.js";
import type { GatewayRequestContext } from "./types.js";

const mediaDocumentContextLoader = createLazyImportLoader(
  () => import("../../media-understanding/file-context.js"),
);

function isTalkAgentConsultInput(ctx: RuntimeMsgContext): boolean {
  return (
    ctx.InputProvenance?.kind === "internal_system" &&
    ctx.InputProvenance.sourceTool === REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME
  );
}

export async function finalizeSteeredTalkReply(params: {
  reply: Promise<ReplyMessageInjectionReply>;
  target: ReplyMessageInjectionTarget;
  sourceRef?: RpcSourceRef;
  context: GatewayRequestContext;
  session: Pick<PreparedChatSendSession, "agentId" | "clientRunId" | "sessionKey">;
}): Promise<void> {
  const { reply, target, sourceRef, context, session } = params;
  const { agentId, clientRunId, sessionKey } = session;
  const originalVoice = resolveClientVoiceRunBinding(target.runId);
  const incomingVoice = resolveClientVoiceRunBinding(clientRunId);
  const originalOwnsVoice =
    originalVoice !== undefined &&
    incomingVoice !== undefined &&
    originalVoice.agentId === incomingVoice.agentId &&
    originalVoice.voiceSessionId === incomingVoice.voiceSessionId &&
    originalVoice.sessionKey === incomingVoice.sessionKey;
  const expiresAt = sourceRef?.adapter.timing?.expiresAtMs;
  const timeoutMs = expiresAt === undefined ? undefined : expiresAt - Date.now();
  if (timeoutMs !== undefined && timeoutMs <= 0) {
    throw new Error("The voice request timed out before an answer was available.");
  }
  const deadline = buildTimeoutAbortSignal({
    timeoutMs,
    signal: sourceRef?.input.abortSignal,
    logTimeout: false,
  });
  try {
    const result = await waitForReplyMessageInjectionReply(reply, target, deadline.signal);
    if (sourceRef?.input.abortSignal.aborted || context.chatRunState.hasAbortMarker(clientRunId)) {
      return;
    }
    const silent = result.terminal && originalOwnsVoice;
    const terminalReply = silent
      ? { disposition: "silent" as const }
      : { disposition: "visible" as const, text: result.text };
    setGatewayDedupeEntry({
      dedupe: context.dedupe,
      key: `chat:${clientRunId}`,
      session: captureAgentJobSession(
        sourceRef
          ? {
              ...getRpcSourceIdentity(sourceRef),
              lifecycleGeneration: getRpcSourceLifecycleGeneration(sourceRef),
            }
          : undefined,
      ),
      entry: {
        ts: Date.now(),
        ok: true,
        payload: { runId: clientRunId, status: "ok", terminalReply },
      },
    });
    broadcastChatFinal({
      context,
      runId: clientRunId,
      sessionKey,
      agentId,
      terminalEntry: sourceRef,
      ...(!silent
        ? {
            suppressDisplay: true as const,
            message: {
              role: "assistant",
              content: [{ type: "text", text: result.text }],
              timestamp: Date.now(),
              stopReason: "stop",
            },
          }
        : {}),
    });
  } finally {
    deadline.cleanup();
  }
}

export async function prepareChatSendSteerDocumentContext(input: {
  steering: boolean;
  isInternalTextSlashCommandTurn: boolean;
  ctx: RuntimeMsgContext;
  cfg: PreparedChatSendSession["cfg"];
}) {
  if (!input.steering || input.isInternalTextSlashCommandTurn || !input.ctx.media?.length) {
    return undefined;
  }
  return mediaDocumentContextLoader
    .load()
    .then(async (runtime) => ({
      status: "rendered" as const,
      ...(await runtime.renderInboundDocumentContext({ ctx: input.ctx, cfg: input.cfg })),
    }))
    .catch((err: unknown) => {
      mediaDocumentContextLoader.clear();
      logVerbose(`steer document render failed, injecting raw content: ${formatErrorMessage(err)}`);
      return { status: "failed" as const };
    });
}

export function createChatSendMessageInjectionStarter(params: {
  target: ReplyMessageInjectionTarget | undefined;
  sourceRef: RpcSourceRef;
  abortSignal: AbortSignal;
  request: Pick<
    NormalizedChatSendRequest,
    "p" | "rawMessage" | "supportsTaskSuggestions" | "activeSteer" | "clientInfo"
  >;
  session: Pick<
    PreparedChatSendSession,
    "agentId" | "cfg" | "entry" | "sessionKey" | "storePath" | "clientRunId"
  >;
  admittedSessionSettings?: Readonly<Pick<SessionEntry, "permissionMode" | "toolOverrides">>;
  turn: Pick<
    Awaited<ReturnType<typeof prepareChatSendUserTurn>>,
    "ctx" | "isInternalTextSlashCommandTurn" | "replyOptionImages" | "replyOptionMedia"
  >;
  imageOrder: ReplyBackendQueueMessageOptions["imageOrder"];
  documentContext?: ({ status: "rendered" } & InboundDocumentContext) | { status: "failed" };
  userTurnTranscriptRecorder: NonNullable<
    ReplyBackendQueueMessageOptions["userTurnTranscriptRecorder"]
  >;
  replaceQuestion?: () => void;
  logGateway: GatewayRequestContext["logGateway"];
  assertCurrent?: () => void;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  diagnostics?: ChatSendDiagnostics;
}) {
  const { p, rawMessage, supportsTaskSuggestions, activeSteer } = params.request;
  const rejectionMessage = activeSteer
    ? "active-only steering rejected; no fallback"
    : "chat steering rejected; falling back to follow-up dispatch";
  const { agentId, cfg, entry, sessionKey, storePath, clientRunId } = params.session;
  const { ctx, isInternalTextSlashCommandTurn, replyOptionImages, replyOptionMedia } = params.turn;
  const input = params.sourceRef.input;
  const chatInput =
    isControlUiClient(params.request.clientInfo) &&
    !activeSteer &&
    !isInternalTextSlashCommandTurn &&
    (!ctx.InputProvenance || ctx.InputProvenance.kind === "external_user");
  const inputChannel = ctx.OriginatingChannel ?? ctx.Provider ?? INTERNAL_MESSAGE_CHANNEL;
  const waitsForAutomation = (target: ReplyMessageInjectionTarget | undefined) =>
    !activeSteer &&
    shouldWaitForAutomation(target?.runId, inputChannel, input.mailbox.owner.active);
  input.steer = {
    timing: chatInput ? "after-tool" : undefined,
    waitsForAutomation: () => waitsForAutomation(undefined),
    requestedAtSequence:
      chatInput &&
      input.policy.mode === "steer" &&
      p.queueMode === "steer" &&
      !(inputChannel === INTERNAL_MESSAGE_CHANNEL && input.scheduledAtAdmission) &&
      !waitsForAutomation(params.target)
        ? input.sequence
        : undefined,
    retry: async (target, assertCurrent) => {
      const followup = params.sourceRef.input.source;
      return followup ? start(assertCurrent, target, followup) : undefined;
    },
  };
  return start;

  function start(
    assertRetryCurrent: () => void,
    target: ReplyMessageInjectionTarget,
    followup: InternalFollowupRun,
  ): ReturnType<NonNullable<SessionControllerInput["steer"]>["retry"]>;
  function start(
    assertRetryCurrent?: () => void,
    target?: ReplyMessageInjectionTarget,
  ): Promise<ReplyMessageInjectionAttempt | undefined>;
  async function start(
    assertRetryCurrent?: () => void,
    target = params.target,
    followup?: InternalFollowupRun,
  ): ReturnType<NonNullable<SessionControllerInput["steer"]>["retry"]> {
    const waitForAutomation = waitsForAutomation(target);
    if (waitForAutomation && input.steer) {
      input.steer.requestedAtSequence = undefined;
    }
    const rejected = (reason: NonNullable<SessionControllerInput["steerOutcome"]>["reason"]) =>
      followup ? { status: "rejected" as const, reason } : undefined;
    const assertCurrent = () => {
      params.abortSignal.throwIfAborted();
      params.assertCurrent?.();
      assertRetryCurrent?.();
    };
    if (!target || isInternalTextSlashCommandTurn) {
      return rejected(target ? "incompatible" : "target_ended");
    }
    using phase = params.diagnostics?.scope("detail.run_admission.steer_authority");
    assertCurrent();
    const delivery = prepareSteeringDelivery({
      agentId,
      sessionKey,
      storePath,
      entry,
      assertCurrent,
      ...(followup ? { retryQueued: true as const } : {}),
    });
    let handedOff = false;
    let join: Awaited<ReturnType<typeof prepareReplyMessageContinuation>> | undefined;
    const release = () => {
      if (join?.kind === "prepared") {
        join.release();
      }
      delivery.release();
    };
    try {
      const canAdmit = () => {
        try {
          delivery.assertCurrent();
          return true;
        } catch (error) {
          const policyMismatch = error instanceof MessageInjectionPolicyMismatchError;
          if (!policyMismatch && !(error instanceof MessageInjectionTargetUnavailableError)) {
            throw error;
          }
          params.logGateway.warn(rejectionMessage, {
            reason: policyMismatch ? error.reason : "terminal-delivery-unavailable",
            runId: clientRunId,
            activeRunId: target.runId,
            sessionKey,
            error: error.message,
          });
          return false;
        }
      };
      const { debounceMs } = resolveQueueSettings({
        cfg,
        channel: ctx.Provider,
        sessionEntry: entry,
        inlineMode: p.queueMode,
      });
      const rendered =
        params.documentContext?.status === "rendered" ? params.documentContext : undefined;
      const documentImages = rendered?.images ?? [];
      const imageOrder = followup ? followup.imageOrder : params.imageOrder;
      const media = followup ? followup.media : replyOptionMedia;
      const preparedInlineSlots = followup?.mediaImageLayout?.slots.filter(
        (slot) => slot.kind === "inline",
      );
      const injectionImages: ChatImageContent[] | undefined = followup
        ? preparedInlineSlots && followup.images
          ? finalizeRuntimePromptImages(
              followup.images.map((image, index) => ({
                image,
                factIndex: preparedInlineSlots[index]?.factIndex ?? null,
              })),
            ).images
          : followup.images
        : documentImages.length > 0
          ? [
              ...(replyOptionImages ?? []),
              ...documentImages.map((image): ChatImageContent => ({
                type: "image",
                data: image.data,
                mimeType: image.mimeType,
              })),
            ]
          : replyOptionImages;
      const authorization = await resolveCommandAuthorizationAsync({
        ctx,
        cfg,
        commandAuthorized: ctx.CommandAuthorized === true,
      });
      const overlay = resolveInboundReplyToolAuthorityOverlay({
        ctx,
        sessionEntry: {
          spawnedBy: entry?.spawnedBy,
          permissionMode: params.admittedSessionSettings?.permissionMode,
          toolOverrides: params.admittedSessionSettings?.toolOverrides,
        },
        senderIsOwner: authorization.senderIsOwner,
        operatorAuthority: params.operatorAuthority,
        disableTools: false,
      });
      const {
        traceAuthorized: _trace,
        allowCollaborativeSteering: _collaboration,
        ...caller
      } = overlay;
      phase?.mark("detail.run_admission.steer_continuation");
      join = await prepareReplyMessageContinuation({
        target,
        assertCurrent,
        delivery,
        input: {
          kind: "continuation",
          caller,
          config: cfg,
          executionSelection: captureReplySessionExecutionSelection({
            config: cfg,
            agentId,
            sessionEntry: entry,
          }),
        },
      });
      if (join.kind === "deferred") {
        params.logGateway.warn(rejectionMessage, {
          reason: join.reason,
          error: join.errorMessage,
          runId: clientRunId,
          activeRunId: target.runId,
          sessionKey,
        });
        return rejected(
          join.reason === "reply-owner-ended"
            ? "target_ended"
            : join.reason === "injection_unavailable"
              ? "delivery_unavailable"
              : "incompatible",
        );
      }
      const preparedJoin = join.kind === "prepared" ? join : undefined;
      const replaceQuestion =
        !followup && preparedJoin && preparedJoin.allowPendingUserInputAnswer !== false
          ? params.replaceQuestion
          : undefined;
      phase?.mark("detail.run_admission.steer_delivery");
      try {
        await delivery.prepareCurrent();
      } catch (error) {
        assertCurrent();
        params.logGateway.warn(rejectionMessage, {
          reason:
            error instanceof MessageInjectionPolicyMismatchError
              ? error.reason
              : "terminal-delivery-unavailable",
          runId: clientRunId,
          activeRunId: target.runId,
          sessionKey,
          error: String(error),
        });
        return rejected("delivery_unavailable");
      }
      if (ctx.media?.some((fact) => fact.path) && !hasStagedMediaFacts(ctx.media)) {
        phase?.mark("detail.run_admission.steer_attachments");
        const { stageReplyMedia } = await import("../../auto-reply/reply/stage-reply-media.js");
        await stageReplyMedia({
          run: params,
          sourceInput: params.sourceRef.input,
          ctx,
          sessionCtx: ctx,
          cfg,
          agentId,
          sessionKey,
          workspaceDir: resolveAgentWorkspaceDir(cfg, agentId),
          sessionEntry: entry,
          skillOverrides: params.admittedSessionSettings?.toolOverrides?.skills,
          abortSignal: params.abortSignal,
          assertCurrent: () => {
            assertCurrent();
            delivery.assertCurrent();
          },
        });
      }
      const baseText = ctx.BodyForAgent ?? ctx.Body ?? rawMessage;
      const documentContext = rendered?.text.trim();
      const text =
        followup?.prompt ??
        (ctx.media?.length || documentContext || params.documentContext?.status === "failed"
          ? [buildInboundMediaNoteProjection(ctx).text, baseText.trim(), documentContext]
              .filter(Boolean)
              .join("\n\n")
          : baseText);
      let admissionRefused = false;
      phase?.mark("detail.run_admission.steer_admit");
      const steering: Parameters<typeof beginSessionControllerQueuedSteer>[0] = {
        input: params.sourceRef.input,
        target,
        text:
          !followup && p.replyToId
            ? buildChatSendReplyInjectionText({ body: text, cfg, ctx, sessionEntry: entry })
            : text,
        options: {
          currentInboundContext: followup
            ? followup.currentInboundContext
            : p.replyToId
              ? undefined
              : {
                  text: buildInboundUserContext(ctx, resolveEnvelopeFormatOptions(cfg), entry).text,
                },
          canAdmit: () => {
            admissionRefused = !canAdmit();
            return !admissionRefused;
          },
          assertCurrent:
            params.assertCurrent || params.operatorAuthority ? assertCurrent : undefined,
          toolAuthorityPreparation: bindPreparedToolAuthority(
            bindWorkerToolPreparation({
              authorityKind:
                params.assertCurrent || params.operatorAuthority
                  ? ("source-bound" as const)
                  : ("run" as const),
              assertCurrent,
              compatAssertCurrent: () => {
                assertCurrent();
                preparedJoin?.read();
              },
              prepareCurrent: async () => {
                await preparedJoin?.prepareCurrent();
                await delivery.prepareCurrent();
              },
            }),
          ),
          inboundAudio: hasInboundAudio(ctx),
          steeringMode: "all",
          steeringTiming: input.steer?.timing,
          isInboundUserMessage: true,
          ...(isTalkAgentConsultInput(ctx) ? { waitForReply: true as const } : {}),
          waitForAutomation,
          ...(ctx.ApprovalReviewerDeviceId
            ? { inputRequesterDeviceId: ctx.ApprovalReviewerDeviceId }
            : {}),
          allowPendingUserInputAnswer: replaceQuestion
            ? false
            : preparedJoin?.allowPendingUserInputAnswer,
          ...(replaceQuestion
            ? {
                onQueueAccepted: (accepted: boolean) => {
                  if (accepted && !params.abortSignal.aborted) {
                    try {
                      replaceQuestion();
                    } catch {
                      params.logGateway.warn(
                        "Could not replace the pending question with chat input.",
                      );
                    }
                  }
                },
              }
            : {}),
          allowCollaborativeSteering:
            cfg.messages?.queue?.allowCollaborativeSteering === true &&
            (!ctx.InputProvenance || ctx.InputProvenance.kind === "external_user"),
          ...(isProgressCardRefreshInputProvenance(ctx.InputProvenance)
            ? { allowPendingUserInputAnswer: false as const, debounceMs: 0 }
            : {}),
          ...(preparedJoin
            ? { toolAuthorityFingerprint: preparedJoin.fingerprint }
            : { toolAuthorityOverlay: overlay }),
          ...(injectionImages?.length ? { images: injectionImages } : {}),
          ...(imageOrder?.length ? { imageOrder } : {}),
          ...(media?.length ? { media } : {}),
          ...(activeSteer ? { debounceMs: 0 } : {}),
          waitForTranscriptCommit: true,
          abortSignal: params.abortSignal,
          ...(!activeSteer &&
          !isProgressCardRefreshInputProvenance(ctx.InputProvenance) &&
          debounceMs !== undefined
            ? { debounceMs }
            : {}),
          ...(preparedJoin
            ? {}
            : { taskSuggestionDeliveryMode: supportsTaskSuggestions ? "gateway" : undefined }),
          userTurnTranscriptRecorder: params.userTurnTranscriptRecorder,
        },
      };
      const attempt = followup
        ? await beginSessionControllerQueuedSteer(steering)
        : await beginSessionControllerSteer({
            ...steering,
            retry: (assertSendNowCurrent) => start(assertSendNowCurrent, target),
            retryWithdrawnSteer: assertRetryCurrent !== undefined,
          });
      if (!attempt) {
        return rejected("busy");
      }
      void attempt.outcome.then(release, release);
      handedOff = true;
      if (admissionRefused && followup) {
        await attempt.outcome;
      }
      return admissionRefused ? rejected("delivery_unavailable") : attempt;
    } finally {
      if (!handedOff) {
        release();
      }
    }
  }
}

export function createChatSendInjectionDisposition(
  run: Parameters<typeof refuseCollaborativeSteering>[0],
  queue: QueueConfig | undefined,
) {
  let collaborationBlocked = false;
  let rejection:
    | Extract<Awaited<ReplyMessageInjectionAttempt["outcome"]>, { status: "rejected" }>
    | undefined;
  const runState: ReplyOperationRunState = {};
  const isRefused = () =>
    (collaborationBlocked && queue?.collaborativeSteeringFallback === "reject") ||
    (runState.admission?.status === "skipped" &&
      runState.admission.reason === "collaborative-steering-disabled");
  return {
    runState,
    isRefused,
    replyOptions: (
      attempted: boolean,
    ): Pick<GetReplyOptions, "messageInjectionDisposition" | "messageInjectionRejection"> =>
      collaborationBlocked
        ? { messageInjectionDisposition: "collaborative-steering-disabled" }
        : attempted
          ? { messageInjectionDisposition: "rejected", messageInjectionRejection: rejection }
          : {},
    async observe(attempt: ReplyMessageInjectionAttempt | undefined) {
      const outcome = await attempt?.outcome;
      rejection = outcome?.status === "rejected" ? outcome : undefined;
      if (outcome?.status === "rejected" && outcome.reason === "collaborative_steering_disabled") {
        collaborationBlocked = true;
        if (queue?.collaborativeSteeringFallback === "reject") {
          runState.admission = { status: "skipped", reason: "collaborative-steering-disabled" };
        }
        return undefined;
      }
      return attempt;
    },
    async settleRefusal() {
      if (isRefused()) {
        await refuseCollaborativeSteering(run, runState);
      }
    },
  };
}

export async function settleChatSendMessageInjection(
  attempt: ReplyMessageInjectionAttempt | undefined,
): Promise<boolean> {
  if (!attempt) {
    return false;
  }
  const outcome = await attempt.outcome;
  if (outcome.status === "failed") {
    throw outcome.error;
  }
  return outcome.status !== "rejected";
}

export async function finalizeAcceptedChatSendMessageInjection(params: {
  attempt: ReplyMessageInjectionAttempt;
  sourceRef?: RpcSourceRef;
  context: GatewayRequestContext;
  ctx: RuntimeMsgContext;
  persistUserTurnTranscriptBestEffort: () => Promise<UserTurnTranscriptPersistResult | undefined>;
  session: Pick<
    PreparedChatSendSession,
    "agentId" | "cfg" | "clientRunId" | "entry" | "sessionKey" | "storePath"
  >;
  startedAt: number;
  target: ReplyMessageInjectionTarget;
}): Promise<boolean> {
  const { context, ctx, session } = params;
  const { agentId, cfg, clientRunId, entry, sessionKey, storePath } = session;
  const finalizedCtx = finalizeInboundContext(ctx);
  const progressRefresh = isProgressCardRefreshInputProvenance(ctx.InputProvenance);
  const finalization = await finalizeReplyMessageInjectionAttempt({
    attempt: params.attempt,
    target: params.target,
    inboundAudio: hasInboundAudio(finalizedCtx),
  });
  if (finalization.status === "rejected") {
    return false;
  }
  recordAcceptedSessionParticipantInput(ctx, { agentId, sessionKey, storePath });
  const channel = normalizeLowercaseStringOrEmpty(
    finalizedCtx.Surface ?? finalizedCtx.Provider ?? "unknown",
  );
  const chatId = finalizedCtx.To ?? finalizedCtx.From;
  const messageId =
    finalizedCtx.MessageSidFull ??
    finalizedCtx.MessageSid ??
    finalizedCtx.MessageSidFirst ??
    finalizedCtx.MessageSidLast;
  const indeterminate =
    finalization.status === "indeterminate" ? finalization.outcome.errorMessage : undefined;
  const outcomeReason = indeterminate
    ? progressRefresh
      ? "progress_refresh_receipt_unconfirmed"
      : "question_response_indeterminate"
    : "active_run_injected";
  await params.persistUserTurnTranscriptBestEffort();
  if (isDiagnosticsEnabled(cfg)) {
    logMessageReceived({
      sessionKey,
      channel,
      chatId,
      messageId,
      source: "dispatchInboundMessage",
    });
    logMessageProcessed({
      channel,
      chatId,
      messageId,
      sessionKey,
      durationMs: Math.max(0, Date.now() - params.startedAt),
      outcome: indeterminate ? "error" : "completed",
      reason: outcomeReason,
    });
  }
  emitMessageReceivedHooks({
    ctx: finalizedCtx,
    hookRunner: getGlobalHookRunner(),
    sessionKey,
    timestamp:
      typeof finalizedCtx.Timestamp === "number" && Number.isFinite(finalizedCtx.Timestamp)
        ? finalizedCtx.Timestamp
        : undefined,
  });
  emitInboundMessageAuditTerminal({
    cfg,
    counts: { tool: 0, block: 0, final: 0 },
    ctx: finalizedCtx,
    observedRunId: clientRunId,
    startedAt: params.startedAt,
    terminal: indeterminate
      ? { outcome: "error", options: { reason: outcomeReason, error: indeterminate } }
      : { outcome: "completed", options: { reason: outcomeReason } },
  });
  const updatedAt = Date.now();
  if (entry) {
    session.entry = { ...entry, updatedAt };
  }
  await updateSessionEntry({ storePath, sessionKey }, () => ({ updatedAt }), {
    skipMaintenance: true,
    takeCacheOwnership: true,
  }).catch((error: unknown) => {
    context.logGateway.warn(`failed to touch session after accepted steering: ${String(error)}`);
  });
  if (!context.chatRunState.hasAbortMarker(clientRunId)) {
    const pendingReply =
      finalization.status === "accepted" && isTalkAgentConsultInput(ctx)
        ? finalization.outcome.reply
        : undefined;
    if (pendingReply) {
      await finalizeSteeredTalkReply({
        reply: pendingReply,
        target: params.target,
        sourceRef: params.sourceRef,
        context,
        session,
      });
      return true;
    }
    setGatewayDedupeEntry({
      dedupe: context.dedupe,
      key: `chat:${clientRunId}`,
      session: captureAgentJobSession(
        params.sourceRef
          ? {
              ...getRpcSourceIdentity(params.sourceRef),
              lifecycleGeneration: getRpcSourceLifecycleGeneration(params.sourceRef),
            }
          : undefined,
      ),
      entry: {
        ts: Date.now(),
        ok: progressRefresh || !indeterminate,
        payload: {
          runId: clientRunId,
          status: progressRefresh ? "accepted" : indeterminate ? "error" : "ok",
          ...(indeterminate ? { summary: indeterminate } : {}),
        },
        ...(!progressRefresh && indeterminate
          ? { error: errorShape(ErrorCodes.UNAVAILABLE, indeterminate) }
          : {}),
      },
    });
    if (indeterminate) {
      broadcastChatError({
        terminalEntry: params.sourceRef,
        context,
        runId: clientRunId,
        sessionKey,
        agentId,
        errorMessage: indeterminate,
      });
    } else {
      broadcastChatFinal({
        context,
        runId: clientRunId,
        sessionKey,
        agentId,
        terminalEntry: params.sourceRef,
      });
    }
  }
  return true;
}
