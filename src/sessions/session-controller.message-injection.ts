import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  bindReplyQueueInputAdapter,
  bindWorkerToolPreparation,
  readReplyQueueInputAdapter,
} from "../agents/harness/host-private-capabilities.js";
import { bindPreparedToolAuthority } from "../agents/harness/tool-authority-preparation.js";
import {
  captureRequesterOrigin,
  resolveRequesterPrincipalKey,
  type RequesterOrigin,
} from "../agents/requester-origin.js";
import { hasInboundAudio } from "../auto-reply/reply/inbound-media.js";
import {
  enqueueMessageInjection,
  MessageInjectionAuthorityError,
  MessageInjectionTargetUnavailableError,
} from "../auto-reply/reply/message-injection-authority.js";
import { promptAnswerMediaKind, promptInputMedia } from "../media/prompt-image-input.js";
import { recordRunInjectedInputDevice } from "../plugins/hook-requester-device.js";
import { createDeferredCore } from "../shared/deferred.js";
import { markReplyOperationUserReplyAccepted } from "./reply-operation-accepted-reply.js";
import { isReplyOperationOfferingReminders } from "./reply-operation-reminder-offer.js";
import {
  noteReplyOperationSteeredUserInput,
  recordAcceptedSteeredInput,
} from "./reply-operation-steered-input.js";
import type { ReplyToolAuthorityRoute } from "./session-controller.backend-contracts.js";
import {
  replyMessageInjectionTargetOwner,
  type ReplyBackendQueueMessageOptions,
  type ReplyMessageInjectionAttempt,
  type ReplyMessageInjectionOptions,
  type ReplyMessageInjectionOutcome,
  type ReplyMessageInjectionResolution,
  type ReplyMessageInjectionTarget,
  type ReplyOperation,
  type ReplyToolAuthorityOverlay,
  type ReplyToolAuthorityPreparation,
} from "./session-controller.contracts.js";
import { resolveReplyBackendMessageInjectionRejection } from "./session-controller.message-injection-backend.js";
import { resolveReplyMessageInjectionFailure } from "./session-controller.message-injection-failure.js";
import {
  getSessionControllerOperation,
  getAttachedBackendAttachment,
  isReplyRunEvidenceStale,
  isCurrentSessionControllerOperation,
  getSessionControllerEntryForOperation,
  readSessionControllerOperationState,
} from "./session-controller.state.js";
import { messageAdmissionsByAttachment } from "./session-controller.storage.js";
import { bindCapturedReplyToolAuthorityCallerRead } from "./session-controller.tool-authority.js";
import { getUserTurnTranscriptAdmissionOwner } from "./user-turn-transcript-admission.js";
import type { NativeSteerInputIdentity } from "./user-turn-transcript.types.js";

type ReplyOperationBackendAuthority = {
  operation: ReplyOperation;
  route: ReplyToolAuthorityRoute;
  fingerprint: string;
};
const replyOperationBackendAuthority = new WeakMap<object, ReplyOperationBackendAuthority>();

/** Steering authority source: CLI and route-bound native backends use the reply operation's own binding. */
function usesReplyOperationToolAuthority(
  operation: ReplyOperation,
  attachment: ReturnType<typeof getSessionControllerEntryForOperation>["attachment"],
  backend: { kind?: string } | undefined,
): boolean {
  if (attachment && "toolAuthority" in attachment && attachment.toolAuthority) {
    return false;
  }
  if (backend?.kind === "cli") {
    return true;
  }
  const bound =
    attachment && "handle" in attachment
      ? replyOperationBackendAuthority.get(attachment.handle)
      : undefined;
  return Boolean(
    bound &&
    bound.operation === operation &&
    operation.toolAuthorityRoute === bound.route &&
    operation.toolAuthorityFingerprint === bound.fingerprint,
  );
}

export { canInjectReplyMessageTarget } from "./session-controller.message-injection-backend.js";

export function captureReplyMessageInjectionTarget(
  operation: ReplyOperation | undefined,
  childReport?: true,
): ReplyMessageInjectionTarget | undefined {
  const resolved = resolveReplyMessageInjectionRejection({ operation, childReport });
  const backend = "injection" in resolved ? resolved.backend : undefined;
  if (!operation || !backend) {
    return undefined;
  }
  const entry = getSessionControllerEntryForOperation(operation);
  const attachment = entry.attachment;
  const backendAttachment = getAttachedBackendAttachment(operation);
  if (!attachment || !backendAttachment) {
    return undefined;
  }
  const toolAuthority = "toolAuthority" in attachment ? attachment.toolAuthority : undefined;
  const attemptAuthority = toolAuthority?.source === "attempt" ? toolAuthority : undefined;
  const operationAuthority = () => usesReplyOperationToolAuthority(operation, attachment, backend);
  const participants = attemptAuthority
    ? attemptAuthority.personalToolParticipants
    : operation.personalToolParticipants;
  const sourceTurnId = entry.sourceTurnId;
  const operationState = readSessionControllerOperationState(operation);
  const projectOverlay = (overlay: ReplyToolAuthorityOverlay) =>
    operationState?.turnKind === "direct" ? { ...overlay, traceAuthorized: false } : overlay;
  const projectAsync = async (overlay: ReplyToolAuthorityOverlay) => {
    try {
      return toolAuthority
        ? await toolAuthority.projectAsync(projectOverlay(overlay))
        : await operation.projectToolAuthorityFingerprintAsync(projectOverlay(overlay));
    } catch {
      toolAuthority?.assertActive();
      return undefined;
    }
  };
  bindCapturedReplyToolAuthorityCallerRead({
    projector: projectAsync,
    operation,
    backendAttachment,
    toolAuthority,
  });
  const target: ReplyMessageInjectionTarget = {
    [replyMessageInjectionTargetOwner]: {
      backendIdentity: backend,
      ownerSettlement: operation.ownerSettlement,
      admissionIdentity: backendAttachment,
      get toolAuthorityFingerprint() {
        return "handle" in attachment && !operationAuthority()
          ? backend.toolAuthorityFingerprint
          : (backend.toolAuthorityFingerprint ?? operation.toolAuthorityFingerprint);
      },
      get requesterPrincipalKey() {
        return "handle" in attachment && !operationAuthority()
          ? toolAuthority?.requesterPrincipalKey
          : operation.requesterPrincipalKey;
      },
      acceptParticipant: (overlay) => participants?.accept(overlay),
      projectToolAuthorityFingerprint: (overlay) => {
        try {
          return toolAuthority
            ? toolAuthority.project(projectOverlay(overlay))
            : operation.projectToolAuthorityFingerprint(projectOverlay(overlay));
        } catch {
          toolAuthority?.assertActive();
          return undefined;
        }
      },
      projectToolAuthorityFingerprintAsync: projectAsync,
      projectRequesterToolAuthorityFingerprint: (requester) => {
        try {
          return operationAuthority()
            ? operation.projectRequesterToolAuthorityFingerprint?.(requester)
            : toolAuthority?.projectRequester?.(requester);
        } catch {
          toolAuthority?.assertActive();
          return undefined;
        }
      },
      projectRequesterToolAuthorityFingerprintAsync: async (requester) => {
        try {
          return operationAuthority()
            ? await operation.projectRequesterToolAuthorityFingerprintAsync?.(requester)
            : await toolAuthority?.projectRequesterAsync?.(requester);
        } catch {
          toolAuthority?.assertActive();
          return undefined;
        }
      },
      resolve: (params) =>
        getAttachedBackendAttachment(operation) === backendAttachment
          ? resolveReplyMessageInjectionRejection({ ...params, operation, childReport })
          : { reason: "no_active_run" },
      recordAccepted: (options) => {
        operation.watchdog.progress("source_arrival");
        operation.markSteeredInputAccepted({ inboundAudio: options?.inboundAudio === true });
      },
      recordUserInput: (recorder, imageOnly) =>
        recordAcceptedSteeredInput(operation, recorder, imageOnly),
      acceptUserReply: (expectation) => {
        markReplyOperationUserReplyAccepted(operation, expectation);
        noteReplyOperationSteeredUserInput(operation);
      },
      abort: () => operation.abortByUser(),
    },
    ...(backend.runId ? { runId: backend.runId } : {}),
    ...(sourceTurnId ? { sourceTurnId } : {}),
  };
  bindReplyQueueInputAdapter(
    target[replyMessageInjectionTargetOwner],
    readReplyQueueInputAdapter(toolAuthority),
  );
  return target;
}

/** Sender ceiling of the agent run this operation serves, recorded on its source adapter. */
export function readReplyOperationPermissionCeiling(operation: ReplyOperation) {
  const claim = getSessionControllerEntryForOperation(operation).mailbox?.claim;
  return claim?.operation === operation
    ? claim.inputs.find((input) => input.sourceAdapter?.permissionCeiling)?.sourceAdapter
        ?.permissionCeiling
    : undefined;
}

function resolveReplyMessageInjectionRejection(params: {
  operation: ReplyOperation | undefined;
  options?: ReplyBackendQueueMessageOptions;
  requesterToolAuthority?: ReplyMessageInjectionOptions["requesterToolAuthority"];
  inboundAudio?: boolean;
  fromChatWindow?: true;
  personalToolParticipant?: ReplyMessageInjectionOptions["personalToolParticipant"];
  allowPendingUserInputAnswer?: false;
  assertCurrent?: () => void;
  preparation?: ReplyToolAuthorityPreparation;
  childReport?: true;
}): ReplyMessageInjectionResolution {
  const { operation } = params;
  if (!operation || !isCurrentSessionControllerOperation(operation)) {
    return { reason: "no_active_run" };
  }
  const operationState = readSessionControllerOperationState(operation);
  if (operation.result || operation.abortSignal.aborted || operationState?.phase !== "running") {
    return { reason: "not_running" };
  }
  if (isReplyRunEvidenceStale(operation)) {
    return { reason: "stale_run" };
  }
  // A turn narrowed to a restricted sender's mode never takes broader input; it queues as its
  // own next turn with its own grant. A child's report to its completion owner still joins.
  if (!params.childReport && readReplyOperationPermissionCeiling(operation)) {
    return { reason: "injection_unavailable", runtimeReason: "turn_not_steerable" };
  }
  const attachment = getSessionControllerEntryForOperation(operation).attachment;
  const backendAttachment = getAttachedBackendAttachment(operation);
  const backend = backendAttachment?.handle;
  const native = attachment && "handle" in attachment ? attachment.handle : undefined;
  const supportsTranscriptCommitWait = backend
    ? backend.supportsTranscriptCommitWait !== false
    : native?.supportsTranscriptCommitWait === true;
  if (params.options?.waitForTranscriptCommit === true && !supportsTranscriptCommitWait) {
    return { reason: "transcript_commit_wait_unsupported" };
  }
  const toolAuthority =
    attachment && "toolAuthority" in attachment ? attachment.toolAuthority : undefined;
  const acceptsRequesterOrigin = (origin: RequesterOrigin) =>
    usesReplyOperationToolAuthority(operation, attachment, backend)
      ? operation.requesterPrincipalKey !== undefined &&
        operation.requesterPrincipalKey ===
          resolveRequesterPrincipalKey({ requesterOrigin: origin })
      : toolAuthority?.acceptsRequesterOrigin(origin) === true;
  if (params.requesterToolAuthority) {
    if (backend?.messageInjectionV2?.version !== 2) {
      return { reason: "guarded_injection_unsupported" };
    }
    try {
      if (!acceptsRequesterOrigin(params.requesterToolAuthority.requesterOrigin)) {
        return { reason: "requester_origin_mismatch" };
      }
    } catch {
      return { reason: "requester_origin_mismatch" };
    }
    const projected = normalizeOptionalString(params.options?.toolAuthorityFingerprint);
    if (
      !projected ||
      projected !==
        normalizeOptionalString(
          backend.toolAuthorityFingerprint ?? operation.toolAuthorityFingerprint,
        )
    ) {
      return { reason: "tool_authority_mismatch" };
    }
  }
  const canInject = () => {
    if (
      !isCurrentSessionControllerOperation(operation) ||
      operation.result ||
      operation.abortSignal.aborted ||
      operationState?.phase !== "running" ||
      getAttachedBackendAttachment(operation) !== backendAttachment
    ) {
      throw new MessageInjectionTargetUnavailableError(
        "Reply steering target is no longer running",
      );
    }
    toolAuthority?.assertActive();
    if (
      params.requesterToolAuthority &&
      !acceptsRequesterOrigin(params.requesterToolAuthority.requesterOrigin)
    ) {
      return false;
    }
    return true;
  };
  const directTurn = operationState.turnKind === "direct";
  if (
    directTurn &&
    (hasInboundAudio({ media: params.options?.media }) ||
      (params.inboundAudio && backend?.kind === "cli")) &&
    !promptInputMedia(params.options).audio
  ) {
    return { reason: "audio_input_unsupported" };
  }
  return resolveReplyBackendMessageInjectionRejection({
    ...params,
    directTurn,
    offeringReminders: isReplyOperationOfferingReminders(operation),
    options:
      directTurn &&
      params.options?.isInboundUserMessage &&
      params.allowPendingUserInputAnswer !== false
        ? {
            ...params.options,
            terminalReplyExpectation:
              backend?.terminalReplyExpectation === "result-required"
                ? "result-required"
                : (params.options.terminalReplyExpectation ?? "required"),
          }
        : params.options,
    sessionId: operation.sessionId,
    backend,
    canInject,
    toolAuthorityFingerprint: operation.toolAuthorityFingerprint,
    personalToolParticipants:
      toolAuthority?.source === "attempt"
        ? toolAuthority.personalToolParticipants
        : operation.personalToolParticipants,
  });
}

export function beginReplyMessageInjectionTarget(
  target: ReplyMessageInjectionTarget,
  text: string,
  options?: ReplyMessageInjectionOptions,
): Promise<ReplyMessageInjectionAttempt> {
  return enqueueMessageInjection(target[replyMessageInjectionTargetOwner].backendIdentity, () =>
    beginPreparedReplyMessageInjectionTarget(target, text, options),
  );
}

async function beginPreparedReplyMessageInjectionTarget(
  target: ReplyMessageInjectionTarget,
  text: string,
  options?: ReplyMessageInjectionOptions,
): Promise<ReplyMessageInjectionAttempt> {
  const owner = target[replyMessageInjectionTargetOwner];
  const assertSourceCurrent =
    options?.toolAuthorityPreparation || options?.assertCurrent
      ? () => {
          options?.toolAuthorityPreparation?.assertCurrent();
          options?.assertCurrent?.();
        }
      : undefined;
  const assertFailureSourceCurrent = options?.assertCurrent ?? assertSourceCurrent;
  const resolvePreAcceptanceFailure = (error: unknown): ReplyMessageInjectionOutcome => {
    const failure = resolveReplyMessageInjectionFailure(error, {
      assertCurrent: assertFailureSourceCurrent,
      accepted: false,
    });
    if (failure) {
      return failure;
    }
    assertSourceCurrent?.();
    const current = owner.resolve({});
    if (
      !("injection" in current) &&
      (current.reason === "no_active_run" ||
        current.reason === "not_running" ||
        current.reason === "stale_run")
    ) {
      return { status: "rejected", reason: current.reason };
    }
    throw error;
  };
  let preparedText: string;
  try {
    assertSourceCurrent?.();
    preparedText = (await options?.toolAuthorityPreparation?.prepareMessage?.()) ?? text;
    assertSourceCurrent?.();
    await options?.toolAuthorityPreparation?.prepareCurrent();
    assertSourceCurrent?.();
  } catch (error) {
    const failure = resolvePreAcceptanceFailure(error);
    return {
      targetRunId: target.runId,
      acceptance: Promise.resolve(false),
      outcome: Promise.resolve(failure),
    };
  }
  const {
    canAdmit,
    waitForAutomation,
    toolAuthorityOverlay: incomingOverlay,
    allowCollaborativeSteering,
    requesterToolAuthority,
    toolAuthorityPreparation,
    personalToolParticipant,
    inputRequesterDeviceId,
    assertCurrent,
    allowPendingUserInputAnswer: requestedPendingUserInputAnswer,
    inboundAudio,
    fromChatWindow,
    ...backendOptions
  } = options ?? {};
  const incomingRequester = incomingOverlay
    ? resolveRequesterPrincipalKey({
        ...incomingOverlay,
        messageChannel: incomingOverlay.originatingChannel,
      })
    : undefined;
  if (
    !requesterToolAuthority &&
    allowCollaborativeSteering === false &&
    backendOptions.isInboundUserMessage &&
    (!incomingOverlay?.inputProvenance ||
      incomingOverlay.inputProvenance.kind === "external_user") &&
    incomingRequester &&
    owner.requesterPrincipalKey &&
    incomingRequester !== owner.requesterPrincipalKey
  ) {
    assertSourceCurrent?.();
    const availability =
      canAdmit?.() === false
        ? { reason: "injection_unavailable" as const }
        : owner.resolve({ inboundAudio, fromChatWindow, assertCurrent: assertSourceCurrent });
    const acceptance = Promise.resolve(false);
    void acceptance.then((accepted) => backendOptions.onQueueAccepted?.(accepted));
    return {
      targetRunId: target.runId,
      acceptance,
      outcome: Promise.resolve({
        status: "rejected",
        reason:
          "injection" in availability ? "collaborative_steering_disabled" : availability.reason,
      }),
    };
  }
  let selectedOverlay = incomingOverlay;
  let allowPendingUserInputAnswer = requestedPendingUserInputAnswer;
  let projectedToolAuthorityFingerprint: string | undefined;
  try {
    projectedToolAuthorityFingerprint = requesterToolAuthority
      ? await owner.projectRequesterToolAuthorityFingerprintAsync(requesterToolAuthority)
      : selectedOverlay
        ? await owner.projectToolAuthorityFingerprintAsync(selectedOverlay)
        : backendOptions.toolAuthorityFingerprint;
    if (
      !requesterToolAuthority &&
      allowCollaborativeSteering &&
      backendOptions.isInboundUserMessage &&
      incomingOverlay &&
      incomingRequester &&
      owner.requesterPrincipalKey &&
      incomingRequester !== owner.requesterPrincipalKey &&
      (!projectedToolAuthorityFingerprint ||
        projectedToolAuthorityFingerprint !== owner.toolAuthorityFingerprint)
    ) {
      const collaborativeOverlay = {
        ...incomingOverlay,
        allowCollaborativeSteering: true as const,
      };
      const incumbentFingerprint =
        await owner.projectToolAuthorityFingerprintAsync(collaborativeOverlay);
      if (incumbentFingerprint && incumbentFingerprint !== projectedToolAuthorityFingerprint) {
        selectedOverlay = collaborativeOverlay;
        projectedToolAuthorityFingerprint = incumbentFingerprint;
        allowPendingUserInputAnswer = false;
      }
    }
  } catch (error) {
    const failure = resolvePreAcceptanceFailure(error);
    return {
      targetRunId: target.runId,
      acceptance: Promise.resolve(false),
      outcome: Promise.resolve(failure),
    };
  }
  const toolAuthorityOverlay = selectedOverlay;
  const currentToolAuthorityOverlay = () => {
    const overlay = options?.toolAuthorityOverlay;
    return overlay && toolAuthorityOverlay?.allowCollaborativeSteering
      ? { ...overlay, allowCollaborativeSteering: true as const }
      : overlay;
  };
  const sourceBound =
    assertCurrent !== undefined ||
    (toolAuthorityPreparation !== undefined && toolAuthorityPreparation.authorityKind !== "run");
  assertSourceCurrent?.();
  const assertPolicy = (projected: string | undefined) => {
    assertSourceCurrent?.();
    if (!projected || projected !== projectedToolAuthorityFingerprint) {
      throw new MessageInjectionAuthorityError();
    }
  };
  const queueOptions: ReplyBackendQueueMessageOptions | undefined = options
    ? {
        ...backendOptions,
        ...(requesterToolAuthority || toolAuthorityOverlay
          ? { toolAuthorityFingerprint: projectedToolAuthorityFingerprint }
          : {}),
      }
    : undefined;
  const resolved: ReplyMessageInjectionResolution = waitForAutomation
    ? { reason: "input_visibility_mismatch" }
    : canAdmit?.() === false
      ? { reason: "injection_unavailable" }
      : owner.resolve({
          options: queueOptions,
          requesterToolAuthority,
          personalToolParticipant: toolAuthorityOverlay ?? personalToolParticipant,
          inboundAudio,
          fromChatWindow,
          allowPendingUserInputAnswer,
          assertCurrent: sourceBound ? assertSourceCurrent : undefined,
          preparation:
            requesterToolAuthority || toolAuthorityOverlay
              ? bindPreparedToolAuthority(
                  bindWorkerToolPreparation(
                    {
                      assertCurrent: () => assertSourceCurrent?.(),
                      compatAssertCurrent: () => {
                        toolAuthorityPreparation?.compatAssertCurrent();
                        const requester = options?.requesterToolAuthority;
                        const overlay = currentToolAuthorityOverlay();
                        assertPolicy(
                          requester
                            ? owner.projectRequesterToolAuthorityFingerprint(requester)
                            : overlay && owner.projectToolAuthorityFingerprint(overlay),
                        );
                      },
                      prepareCurrent: async () => {
                        await toolAuthorityPreparation?.prepareCurrent();
                        const requester = options?.requesterToolAuthority;
                        const overlay = currentToolAuthorityOverlay();
                        assertPolicy(
                          requester
                            ? await owner.projectRequesterToolAuthorityFingerprintAsync(requester)
                            : overlay &&
                                (await owner.projectToolAuthorityFingerprintAsync(overlay)),
                        );
                      },
                    },
                    toolAuthorityPreparation ? [toolAuthorityPreparation] : [],
                  ),
                )
              : toolAuthorityPreparation,
        });
  if (!("injection" in resolved)) {
    const immediateRejection = {
      status: "rejected" as const,
      reason: resolved.reason,
      ...(resolved.runtimeReason ? { runtimeReason: resolved.runtimeReason } : {}),
      ...(resolved.errorMessage ? { errorMessage: resolved.errorMessage } : {}),
    };
    const mediaKind = promptAnswerMediaKind(options);
    const cancelPendingMedia =
      allowPendingUserInputAnswer !== false &&
      options?.isInboundUserMessage === true &&
      mediaKind &&
      (resolved.reason === "tool_authority_mismatch" ||
        resolved.reason === "input_visibility_mismatch" ||
        resolved.reason === "audio_input_unsupported" ||
        resolved.reason === "image_input_unsupported")
        ? resolved.cancelPendingUserInput
        : undefined;
    let outcome: Promise<ReplyMessageInjectionOutcome> = Promise.resolve(immediateRejection);
    if (cancelPendingMedia) {
      try {
        outcome = Promise.resolve(cancelPendingMedia(`${mediaKind}-reply`)).then(
          () => immediateRejection,
          resolvePreAcceptanceFailure,
        );
      } catch (error) {
        outcome = Promise.resolve(resolvePreAcceptanceFailure(error));
      }
    }
    const acceptance = outcome.then(
      (result) => result.status === "indeterminate",
      () => false,
    );
    void acceptance.then((accepted) => queueOptions?.onQueueAccepted?.(accepted));
    return { targetRunId: target.runId, acceptance, outcome };
  }
  const targetRunId = normalizeOptionalString(resolved.backend.runId);
  const userTurnTranscriptRecorder = queueOptions?.userTurnTranscriptRecorder;
  const idempotencyKey = userTurnTranscriptRecorder?.message?.idempotencyKey;
  let admissions = idempotencyKey
    ? messageAdmissionsByAttachment.get(owner.admissionIdentity)
    : undefined;
  if (idempotencyKey && !admissions) {
    admissions = new Map();
    messageAdmissionsByAttachment.set(owner.admissionIdentity, admissions);
  }
  const existing = idempotencyKey && admissions?.get(idempotencyKey);
  if (existing) {
    const acceptance = existing.acceptance.then((accepted) => {
      assertSourceCurrent?.();
      queueOptions?.onQueueAccepted?.(accepted);
      return accepted;
    });
    const outcome = existing.outcome.then((result) => {
      assertSourceCurrent?.();
      if (result.status === "accepted" || result.status === "indeterminate") {
        queueOptions?.onQueueSettled?.();
      }
      return result;
    });
    void acceptance.catch(() => {});
    void outcome.catch(() => {});
    return { targetRunId: existing.targetRunId, acceptance, outcome };
  }
  const acceptance = createDeferredCore<boolean>();
  let releaseUnreadInput: (() => void) | undefined;
  let acceptanceSettled = false;
  let queueAccepted = false;
  let participantRecorded = false;
  const recordParticipant = () => {
    if (participantRecorded || !queueOptions?.isInboundUserMessage) {
      return;
    }
    recordRunInjectedInputDevice(targetRunId, inputRequesterDeviceId);
    const participant = incomingOverlay
      ? {
          ...incomingOverlay,
          requesterOrigin: captureRequesterOrigin({
            ...incomingOverlay,
            messageChannel: incomingOverlay.originatingChannel,
            operatorProfileId: incomingOverlay.operatorAuthority?.profileId,
          }),
        }
      : personalToolParticipant;
    if (participant) {
      participantRecorded = true;
      owner.acceptParticipant?.(participant);
    }
  };
  const settleAcceptance = (accepted: boolean) => {
    if (acceptanceSettled) {
      return;
    }
    acceptanceSettled = true;
    if (accepted && queueOptions?.userTurnTranscriptRecorder) {
      const recorder = queueOptions.userTurnTranscriptRecorder;
      if (queueOptions.isInboundUserMessage) {
        releaseUnreadInput = owner.recordUserInput(recorder);
      } else if (!options?.childReport) {
        const provenance = getUserTurnTranscriptAdmissionOwner(recorder)?.inputProvenance;
        if (provenance?.kind === "inter_session" && provenance.sourceTool === "sessions_send") {
          releaseUnreadInput = owner.recordUserInput(recorder, true);
        }
      }
    }
    if (
      accepted &&
      resolved.backend.supportsUserReplyPromotion === true &&
      queueOptions?.isInboundUserMessage === true &&
      queueOptions.terminalReplyExpectation !== "optional"
    ) {
      owner.acceptUserReply(
        queueOptions.terminalReplyExpectation === "result-required"
          ? "result-required"
          : "required",
      );
    }
    acceptance.resolve(accepted);
    queueOptions?.onQueueAccepted?.(accepted);
  };
  let nativeInputIdentity: NativeSteerInputIdentity | undefined;
  const runtimeQueueOptions: ReplyBackendQueueMessageOptions = {
    ...queueOptions,
    ...(options?.childReport ? { completionReport: true } : {}),
    isInboundUserReply: queueOptions?.isInboundUserMessage === true,
    ...(allowPendingUserInputAnswer === false
      ? {
          allowPendingUserInputAnswer,
          ...(readReplyQueueInputAdapter(owner) === "legacy-question-category"
            ? { isInboundUserMessage: false }
            : {}),
        }
      : {}),
    onQueueAccepted: (accepted) => {
      if (accepted) {
        queueAccepted = true;
        recordParticipant();
        settleAcceptance(true);
      }
    },
    onQueueSettled:
      queueOptions?.waitForTranscriptCommit === false || queueOptions?.onQueueSettled
        ? (error, reason) => {
            if (error !== undefined && releaseUnreadInput) {
              resolveReplyMessageInjectionFailure(error, {
                accepted: queueAccepted,
                onWithdrawn: releaseUnreadInput,
              });
            }
            queueOptions?.onQueueSettled?.(error, reason);
          }
        : undefined,
    onNativeInputCommitted: (identity) => {
      nativeInputIdentity = identity;
      queueOptions?.onNativeInputCommitted?.(identity);
    },
  };
  const failed = (error: unknown): ReplyMessageInjectionOutcome => {
    let outcome: ReplyMessageInjectionOutcome = resolveReplyMessageInjectionFailure(error, {
      assertCurrent: assertFailureSourceCurrent,
      accepted: queueAccepted,
      onWithdrawn: releaseUnreadInput,
    }) ?? { status: "rejected", reason: "runtime_rejected", errorMessage: String(error) };
    if (
      options?.steeringTiming === "after-tool" &&
      !queueAccepted &&
      outcome.status === "failed" &&
      outcome.error instanceof MessageInjectionAuthorityError
    ) {
      const current = owner.resolve({});
      if (!("injection" in current) && current.reason === "no_active_run") {
        outcome = { status: "rejected", reason: current.reason };
      }
    }
    settleAcceptance(outcome.status === "indeterminate");
    return outcome;
  };
  let outcome: Promise<ReplyMessageInjectionOutcome>;
  try {
    if (resolved.prepareQueueMessage) {
      await resolved.prepareQueueMessage();
    }
    outcome = resolved.injection
      .queueMessage(preparedText, runtimeQueueOptions)
      .then(async (result): Promise<ReplyMessageInjectionOutcome> => {
        queueAccepted = true;
        recordParticipant();
        settleAcceptance(true);
        if (result?.transcriptCommit === "unconfirmed") {
          return { status: "indeterminate", errorMessage: result.errorMessage };
        }
        if (targetRunId) {
          await userTurnTranscriptRecorder?.confirmSteerTargetRunIdForPersistence?.(
            targetRunId,
            nativeInputIdentity,
          );
        }
        return { status: "accepted" };
      })
      .catch(failed);
  } catch (error) {
    outcome = Promise.resolve().then(() => failed(error));
  }
  const attempt = { targetRunId, acceptance: acceptance.promise, outcome };
  if (idempotencyKey && admissions) {
    const receipts = admissions;
    receipts.set(idempotencyKey, attempt);
    void outcome.then(
      (result) => {
        if (result.status === "rejected" || result.status === "failed") {
          receipts.delete(idempotencyKey);
        }
      },
      () => receipts.delete(idempotencyKey),
    );
  }
  return attempt;
}

export async function finalizeReplyMessageInjectionAttempt(params: {
  attempt: ReplyMessageInjectionAttempt;
  target: ReplyMessageInjectionTarget;
  inboundAudio?: boolean;
  onOutcome?: (outcome: "accepted" | "indeterminate") => void;
  onAdopted?: () => void | Promise<void>;
  shouldAbortOnAdoptionError?: (error: unknown) => boolean;
}) {
  const outcome = await params.attempt.outcome;
  if (outcome.status === "failed") {
    throw outcome.error;
  }
  if (outcome.status === "rejected") {
    return { status: "rejected" as const, outcome, targetRunId: params.attempt.targetRunId };
  }
  params.onOutcome?.(outcome.status);
  const accepted = outcome.status === "accepted";
  const owner = accepted ? params.target[replyMessageInjectionTargetOwner] : undefined;
  owner?.recordAccepted({ inboundAudio: params.inboundAudio });
  let aborted = false;
  let adoptionError: unknown;
  try {
    await params.onAdopted?.();
  } catch (error) {
    adoptionError = error;
    if (owner && params.shouldAbortOnAdoptionError?.(error)) {
      owner.abort();
      aborted = true;
    }
  }
  if (!accepted) {
    return {
      status: "indeterminate" as const,
      outcome,
      targetRunId: params.attempt.targetRunId,
      adoptionError,
    };
  }
  return {
    status: "accepted" as const,
    outcome,
    targetRunId: params.attempt.targetRunId,
    aborted,
    ...(adoptionError === undefined ? {} : { adoptionError }),
  };
}

export function captureCurrentReplyMessageInjectionTarget(
  sessionKey: string,
): ReplyMessageInjectionTarget | undefined {
  return captureReplyMessageInjectionTarget(getSessionControllerOperation(sessionKey));
}
