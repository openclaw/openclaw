import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import {
  hasLegacyAutoFallbackWithoutOrigin,
  hasSessionAutoModelFallbackProvenance,
  resolveAgentWorkspaceDir,
} from "../../agents/agent-scope.js";
import { bindWorkerToolPreparation } from "../../agents/harness/host-private-capabilities.js";
import { bindPreparedToolAuthority } from "../../agents/harness/tool-authority-preparation.js";
import { resolveModelFallbackAvailability } from "../../agents/model-selection-config.js";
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
} from "../../auto-reply/reply/message-injection-authority.js";
import { emitMessageReceivedHooks } from "../../auto-reply/reply/message-received-hooks.js";
import { refuseCollaborativeSteering } from "../../auto-reply/reply/queue/lifecycle.js";
import { resolveQueueSettings } from "../../auto-reply/reply/queue/settings-runtime.js";
import type { InternalFollowupRun } from "../../auto-reply/reply/queue/types.js";
import type { ReplyOperationRunState } from "../../auto-reply/reply/reply-operation-run-state.js";
import { resolveInboundReplyToolAuthorityOverlay } from "../../auto-reply/reply/reply-tool-authority.js";
import { prepareSteeringDelivery } from "../../auto-reply/reply/steering-delivery-preparation.js";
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
import { captureAgentJobSession, setGatewayDedupeEntry } from "../agent-turn/agent-job.js";
import {
  stripOffloadedMediaMarkers,
  type ChatImageContent,
  type OffloadedRef,
} from "../chat-attachments.js";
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

/** Rendering can fail independently of admission; preserve the raw steer on failure. */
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

/** Captures admitted request data for the detached injection attempt. */
export function createChatSendMessageInjectionStarter(params: {
  target: ReplyMessageInjectionTarget | undefined;
  sourceRef: RpcSourceRef;
  abortSignal: AbortSignal;
  request: Pick<
    NormalizedChatSendRequest,
    "p" | "rawMessage" | "supportsTaskSuggestions" | "activeSteer"
  >;
  session: Pick<
    PreparedChatSendSession,
    | "agentId"
    | "cfg"
    | "entry"
    | "sessionKey"
    | "storePath"
    | "clientRunId"
    | "resolvedSessionModel"
  >;
  admittedSessionSettings?: Readonly<Pick<SessionEntry, "permissionMode" | "toolOverrides">>;
  turn: Pick<
    Awaited<ReturnType<typeof prepareChatSendUserTurn>>,
    "ctx" | "isInternalTextSlashCommandTurn" | "replyOptionImages" | "replyOptionMedia"
  >;
  offloadedRefs?: readonly OffloadedRef[];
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
  const { agentId, cfg, entry, sessionKey, storePath, clientRunId, resolvedSessionModel } =
    params.session;
  const { ctx, isInternalTextSlashCommandTurn, replyOptionImages, replyOptionMedia } = params.turn;
  let originalMediaUrls: Array<string | undefined> | undefined;
  params.sourceRef.input.steer = {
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
    const rejected = (reason: NonNullable<SessionControllerInput["steerOutcome"]>["reason"]) =>
      followup ? { status: "rejected" as const, reason } : undefined;
    const assertCurrent = () => {
      params.abortSignal.throwIfAborted();
      params.assertCurrent?.();
      assertRetryCurrent?.();
    };
    // Without a configured model, follow-up dispatch reports the missing model.
    if (!target || isInternalTextSlashCommandTurn || !resolvedSessionModel) {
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
              // Keep the same inline-then-extracted ordering reply dispatch produces.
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
          selectedRoute: resolvedSessionModel,
          fallbackAvailability: resolveModelFallbackAvailability({
            cfg,
            agentId,
            sessionKey,
            selectedModel: resolvedSessionModel,
            hasSessionModelOverride:
              entry?.modelOverrideSource !== "default" &&
              Boolean(entry?.modelOverride || entry?.providerOverride) &&
              !hasLegacyAutoFallbackWithoutOrigin(entry),
            modelOverrideSource:
              entry?.modelOverrideSource === "default" ? undefined : entry?.modelOverrideSource,
            hasAutoFallbackProvenance: hasSessionAutoModelFallbackProvenance(entry),
            modelSelectionLocked: entry?.modelSelectionLocked,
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
      // Staging can rewrite URLs while keeping the original attachment slots.
      originalMediaUrls ??= ctx.media?.map((fact) => fact.url);
      if (ctx.media?.some((fact) => fact.path) && !hasStagedMediaFacts(ctx.media)) {
        phase?.mark("detail.run_admission.steer_attachments");
        const { stageReplyMedia } = await import("../../auto-reply/reply/stage-reply-media.js");
        await stageReplyMedia({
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
      let text = followup?.prompt ?? baseText;
      if (
        !followup &&
        (ctx.media?.length || documentContext || params.documentContext?.status === "failed")
      ) {
        const mediaNote = buildInboundMediaNoteProjection(ctx);
        const describedRefs = new Set(
          mediaNote.mediaIndexes.map((index) => originalMediaUrls?.[index]),
        );
        const steerBody = stripOffloadedMediaMarkers(
          baseText,
          params.offloadedRefs?.filter((ref) => describedRefs.has(ref.mediaRef)) ?? [],
        );
        text = [mediaNote.text, steerBody.trim(), documentContext].filter(Boolean).join("\n\n");
      }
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
          // Reply-target injection already includes this prefix in its text.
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
          isInboundUserMessage: true,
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
                    // Admit the actual message before waking the waiting tool.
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
          // A prepared continuation keeps the incumbent's negotiated tool
          // surface, so this connection's capability must not retarget it.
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

/** Keep a terminal injection decision through detached preparation and reply dispatch. */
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

/** Join steering before fallible source preparation can trigger a separate reply. */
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

/** Finish an accepted steer without entering reply dispatch, or return false for fallback. */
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
    // Rejection also covers withdrawing a canceled queued steer. Fallback
    // dispatch retains the source run's abort signal and skips canceled input.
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
          // An accepted refresh steer is not a completed status turn, even if
          // its transcript receipt is unconfirmed. Retrying must not replay it.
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
