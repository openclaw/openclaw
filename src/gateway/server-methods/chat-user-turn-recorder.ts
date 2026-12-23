import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import { runAgentHarnessBeforeMessageWriteHook } from "../../agents/harness/hook-helpers.js";
import { isMemoryScribeSelection } from "../../agents/knowledge-scribe-scope.js";
import { captureRequesterOrigin } from "../../agents/requester-origin.js";
import { resolveSessionSubmittedModelRef } from "../../agents/session-model-ref.js";
import type { InternalGetReplyOptions } from "../../auto-reply/reply/get-reply.types.js";
import { stripInboundMetadata } from "../../auto-reply/reply/strip-inbound-meta.js";
import { normalizeMessageClientSources } from "../../chat/message-client-source.js";
import { readMessageWorkContext } from "../../chat/work-context.js";
import { hasSessionActiveAutoModelFallback } from "../../config/sessions/model-override-provenance.js";
import { bindUserTurnInputActor } from "../../config/sessions/session-input-actor.js";
import type { SessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import type { SessionTranscriptTurnLifecyclePatch } from "../../config/sessions/session-transcript-turn-lifecycle.types.js";
import {
  measureDiagnosticsTimelineSpan,
  observeDiagnosticsTimelinePhases,
} from "../../infra/diagnostics-timeline.js";
import { resolveReportedTimeZone } from "../../infra/format-time/format-datetime.js";
import { isProgressCardRefreshInputProvenance } from "../../sessions/input-provenance.js";
import { getRpcSourceIdentity } from "../../sessions/session-controller.rpc-sources.js";
import { isVisibleUserInput } from "../../sessions/session-self-snooze.js";
import type {
  UserTurnInput,
  PersistedUserTurnMessage,
} from "../../sessions/user-turn-input.types.js";
import { getUserTurnTranscriptAdmissionOwner } from "../../sessions/user-turn-transcript-admission.js";
import { settleUserTurnPendingInput } from "../../sessions/user-turn-transcript-processing.js";
import {
  bindDeferredUserTurnAdmission,
  buildRunUserTurnIdempotencyKey,
  createUserTurnTranscriptRecorder,
  type UserTurnTranscriptRecorder,
} from "../../sessions/user-turn-transcript.js";
import { readSuggestedBy } from "../../sessions/user-turn-transcript.metadata.js";
import type { UserTurnOriginalInputCommit } from "../../sessions/user-turn-transcript.types.js";
import { extractTextFromChatContent } from "../../shared/chat-content.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { isThinTitleOpening } from "../../shared/session-title-opening.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import type { MentionInbox } from "../mention-inbox.types.js";
import { hasGatewayAdminScope } from "../operator-scopes.js";
import { readQueuedChatInputAdmission } from "../queued-chat-input-admission.js";
import { formatForLog } from "../ws-log.js";
import type { AdmittedChatSend } from "./chat-send-admission.js";
import { requiresRuntimeApprovedChatInput } from "./chat-send-local-input.js";
import {
  resolveChatSendReplyContext,
  type ChatSendReplyContextFields,
} from "./chat-send-reply-context.js";
import { isChatSendTextCommand, type NormalizedChatSendRequest } from "./chat-send-request.js";
import type { PreparedChatSendSession } from "./chat-send-session.js";
import { gatewayClientSenderFields } from "./gateway-client-identity.js";
import type { GatewayClient } from "./shared-types.js";

export type GatewayChatUserTurnPersist = (options?: {
  contextFreeCommand?: true;
  sessionLifecyclePatch?: SessionTranscriptTurnLifecyclePatch;
}) => ReturnType<UserTurnTranscriptRecorder["persistFallback"]>;

type GatewayChatUserTurnController = {
  baseInput: UserTurnInput;
  persist: GatewayChatUserTurnPersist;
  persistBestEffort: GatewayChatUserTurnPersist;
  recorder: UserTurnTranscriptRecorder;
  titleInput?: Promise<UserTurnOriginalInputCommit> | null;
  replyContextFieldsPromise?: Promise<ChatSendReplyContextFields>;
  getSessionInitializationOptions: () => Pick<
    InternalGetReplyOptions,
    | "requestedSessionId"
    | "resumeRequestedSession"
    | "expectedExistingSessionId"
    | "pinExpectedExistingSession"
    | "newlyCreatedSessionId"
    | "recordedSessionActivity"
  >;
  setInputPromise: (input: Promise<UserTurnInput>) => void;
};

export function createGatewayChatUserTurnController(params: {
  commandTranscriptInput?: { text: string | undefined };
  admission: AdmittedChatSend;
  commitInitialInput?: boolean;
  isDirectExternalUser?: boolean;
  client: GatewayClient | null;
  request: NormalizedChatSendRequest;
  recordingRevision?: string;
  session: PreparedChatSendSession;
  transcript?: Pick<UserTurnInput, "display" | "excludeFromContext">;
  startedAt: number;
  warn: (message: string) => void;
  mentionInbox?: MentionInbox;
  assertOriginalInputCommit?: SessionSourceAssertion;
  onMessagePersisted?: () => void;
}): GatewayChatUserTurnController {
  const { admission, request, session, recordingRevision } = params;
  const recoveredInput = readQueuedChatInputAdmission(session.clientRunId);
  const entry = session.entry;
  const originProvider = entry?.modelOverrideFallbackOriginProvider;
  const originModel = entry?.modelOverrideFallbackOriginModel;
  const fallbackOrigin =
    originProvider && originModel && hasSessionActiveAutoModelFallback(entry)
      ? { provider: originProvider, model: originModel }
      : undefined;
  const selectedModel = fallbackOrigin ?? session.resolvedSessionModel;
  const previousModel = resolveSessionSubmittedModelRef(entry);
  const modelSelection = {
    ...(selectedModel ? { provider: selectedModel.provider, model: selectedModel.model } : {}),
    ...(previousModel
      ? { previous: { provider: previousModel.provider, model: previousModel.model } }
      : {}),
  };
  const progressRefresh = isProgressCardRefreshInputProvenance(request.systemInputProvenance);
  const sender = request.goalContinuation
    ? undefined
    : gatewayClientSenderFields(params.client).sender;
  const senderProfileId = recoveredInput
    ? recoveredInput.requesterProfile?.id
    : params.client?.authenticatedUserProfile?.profileId;
  const suggestedBy = readSuggestedBy(
    recoveredInput
      ? recoveredInput.target.message["__openclaw"]?.suggestedBy
      : params.client?.internal?.suggestedBy,
  );
  const toolCaller = params.client?.internal?.agentToolCaller;
  const requesterOrigin = captureRequesterOrigin({
    requesterOrigin: toolCaller?.requesterOrigin,
    sessionKey: session.sessionKey,
    operatorProfileId: toolCaller ? undefined : admission.operatorAuthority?.profileId,
    messageProvider: INTERNAL_MESSAGE_CHANNEL,
    agentAccountId: admission.originatingRoute.accountId,
    chatType: "direct",
    messageThreadId: admission.originatingRoute.messageThreadId,
    senderId: toolCaller ? undefined : sender?.id,
    senderName: toolCaller ? undefined : sender?.name,
  });
  const mentionInbox = params.mentionInbox;
  const sourceId = buildRunUserTurnIdempotencyKey(session.clientRunId);
  const mentionClient =
    recoveredInput && params.client
      ? { ...params.client, internal: { ...params.client.internal, syntheticClient: undefined } }
      : params.client;
  const selectedMentions =
    recoveredInput?.target.message["__openclaw"]?.humanMentions ?? request.mentions;
  const humanInput =
    !mentionClient?.internal?.syntheticClient &&
    (!request.systemInputProvenance || request.systemInputProvenance.kind === "external_user");
  const sourceClients = humanInput ? normalizeMessageClientSources([request.clientInfo]) : [];
  const recordedZone = asOptionalRecord(
    recoveredInput?.target.message["__openclaw"]?.transport,
  )?.senderTimeZone;
  const senderTimeZone = recoveredInput
    ? recordedZone === null
      ? null
      : resolveReportedTimeZone(recordedZone)
    : admission.senderTimeZone;
  const baseInput: UserTurnInput = {
    ...params.transcript,
    ...(request.goalContinuation ? { display: false } : {}),
    text: request.rawMessage,
    requesterOrigin,
    ...(request.workContext ? { workContext: request.workContext } : {}),
    ...(request.appContext ? { appContext: request.appContext } : {}),
    ...(request.mentions ? { mentions: request.mentions } : {}),
    ...(request.humanAddressed ? { humanAddressed: true } : {}),
    timestamp: recoveredInput?.target.message.timestamp ?? session.now,
    idempotencyKey: sourceId,
    ...(request.p.replyToId ? { replyToId: request.p.replyToId } : {}),
    ...(sender ? { sender } : {}),
    ...(suggestedBy ? { suggestedBy } : {}),
    ...(sourceClients.length ? { transport: { clients: sourceClients, senderTimeZone } } : {}),
    ...(admission.operatorAuthority?.grant.owner
      ? { senderIsOwner: admission.operatorAuthority.grant.owner }
      : {}),
    provenance:
      request.systemInputProvenance ??
      (params.client?.internal?.syntheticClient ? undefined : { kind: "external_user" }),
  };
  const replyContextFieldsPromise = request.p.replyToId
    ? resolveChatSendReplyContext({
        replyToId: request.p.replyToId,
        cfg: session.cfg,
        agentId: session.agentId,
        sessionKey: session.sessionKey,
        sessionEntry: session.entry,
        storePath: session.storePath,
        userSenderLabel: request.clientInfo?.displayName,
        warn: params.warn,
      })
    : undefined;
  let inputPromise = replyContextFieldsPromise
    ? replyContextFieldsPromise.then((fields): UserTurnInput => ({
        ...baseInput,
        ...(fields.ReplyToBody
          ? {
              replyToPreview: {
                text: fields.ReplyToBody,
                ...(fields.ReplyToSender ? { senderLabel: fields.ReplyToSender } : {}),
              },
            }
          : {}),
      }))
    : Promise.resolve(baseInput);
  let contextFreeCommand = false;
  let mentionCommit: Promise<void> | undefined;
  const onPersistenceError = (error: unknown) =>
    params.warn(`gateway user transcript persistence failed: ${formatForLog(error)}`);
  const selectedCommittedMentions = (message: UserTurnOriginalInputCommit["message"]) => {
    const stored = message["__openclaw"]?.humanMentions;
    const text =
      extractTextFromChatContent(message.content, {
        joinWith: "\n",
        normalizeText: (value) => value,
      }) ?? "";
    const retained = recoveredInput
      ? (selectedMentions ?? [])
      : (selectedMentions ?? []).filter(
          (mention) =>
            Array.isArray(stored) &&
            stored.some((value) => {
              const span = asOptionalRecord(value);
              return (
                span?.profileId === mention.profileId &&
                span.start === mention.start &&
                span.end === mention.end &&
                text.slice(mention.start, mention.end) ===
                  request.rawMessage.slice(mention.start, mention.end)
              );
            }),
        );
    return { retained, text };
  };
  const requiresRuntimeApproval = requiresRuntimeApprovedChatInput(params.client);
  const deferTranscript =
    requiresRuntimeApproval && !isChatSendTextCommand(request) && !request.humanAddressed;
  const committedInput = createDeferredCore<UserTurnOriginalInputCommit>();
  const submittedInput =
    requiresRuntimeApproval && !deferTranscript ? createDeferredCore() : undefined;
  const recorder: UserTurnTranscriptRecorder = createUserTurnTranscriptRecorder({
    onMessagePersisted: params.onMessagePersisted,
    onInputSubmitted: submittedInput?.resolve,
    onOriginalInputCommitted: committedInput.resolve,
    ...(request.activeSteer ? { trackInputCompletion: true } : {}),
    ...(recoveredInput ? { message: recoveredInput.target.message } : {}),
    pendingInputRequestFingerprint:
      recoveredInput?.requestFingerprint ??
      (sender?.id
        ? sha256Hex(
            stableStringify([
              {
                ...request.p,
                sessionId: getRpcSourceIdentity(admission.sourceRef).sessionId,
                expectedLeafEntryId: undefined,
                ...(request.activeSteer ? { activeSteer: request.activeSteer } : {}),
              },
              sender.identity ?? sender.id,
              hasGatewayAdminScope(params.client),
            ]),
          )
        : undefined),
    input: baseInput,
    resolveInput: async () => {
      using _ = observeDiagnosticsTimelinePhases("persist.resolveInput");
      return await inputPromise;
    },
    target: () => {
      const target = session.sessionTarget;
      const sessionId = getRpcSourceIdentity(admission.sourceRef).sessionId;
      return {
        sessionId,
        expectedSessionId: sessionId,
        initialSessionEntry: admission.initialSessionEntry,
        sessionKey: target.storeKey,
        sessionEntry: undefined,
        storePath: target.storePath,
        agentId: session.agentId,
        config: session.cfg,
      };
    },
    ...((admission.localInputAdmission || params.commitInitialInput) && !progressRefresh
      ? { sessionLifecyclePatch: { lastInteractionAt: params.startedAt } }
      : {}),
    errorContext: "gateway chat user turn transcript",
    assertOriginalInputCommit: params.assertOriginalInputCommit,
    beforeMessageWrite: (event) => {
      if (recoveredInput) {
        return event.message;
      }
      const originalInput = event.message.idempotencyKey === sourceId;
      const next = runAgentHarnessBeforeMessageWriteHook(event);
      if (originalInput && next?.role === "user") {
        if (params.commandTranscriptInput?.text === undefined && params.commandTranscriptInput) {
          return null;
        }
        const userMessage: PersistedUserTurnMessage = next;
        const metadata = { ...asOptionalRecord(Reflect.get(next, "__openclaw")) };
        delete metadata.activeSteer;
        delete metadata.chatRequestIdentity;
        delete metadata.suppressCommandInterpretation;
        delete metadata.widgetPrompt;
        delete metadata.chatSendDelivery;
        delete metadata.chatSendRuntime;
        delete metadata.modelSelection;
        delete metadata.knowledgeMemorySources;
        const scribe = request.toolBindings?.knowledge_scribe;
        if (isMemoryScribeSelection(scribe)) {
          metadata.knowledgeMemorySources = [...scribe.sources];
        }
        const visibleHumanInput =
          !params.client?.internal?.syntheticClient &&
          !contextFreeCommand &&
          userMessage.display !== false &&
          userMessage.excludeFromContext !== true &&
          (!userMessage.provenance || userMessage.provenance.kind === "external_user");
        return {
          ...next,
          ...(params.commandTranscriptInput
            ? {
                content: [
                  { type: "text" as const, text: params.commandTranscriptInput.text ?? "" },
                ],
              }
            : {}),
          ...(contextFreeCommand ? { excludeFromContext: true } : {}),
          __openclaw: {
            ...metadata,
            ...(request.activeSteer
              ? {
                  activeSteer: {
                    ...request.activeSteer,
                    sessionId: request.p.sessionId,
                    textUnchanged:
                      extractTextFromChatContent(next.content, {
                        joinWith: "\n",
                        normalizeText: (text) => text,
                      }) === request.p.message,
                  },
                }
              : {}),
            ...(request.requestIdentity ? { chatRequestIdentity: request.requestIdentity } : {}),
            ...(request.suppressCommandInterpretation || request.participating
              ? { suppressCommandInterpretation: true }
              : {}),
            ...(request.widgetPrompt ? { widgetPrompt: true } : {}),
            ...(request.p.deliver !== undefined || request.explicitOrigin
              ? {
                  chatSendDelivery: {
                    deliver: request.p.deliver,
                    originatingChannel: request.p.originatingChannel,
                    originatingTo: request.p.originatingTo,
                    originatingAccountId: request.p.originatingAccountId,
                    originatingThreadId: request.p.originatingThreadId,
                  },
                }
              : {}),
            ...(recordingRevision !== undefined ||
            request.p.thinking !== undefined ||
            request.p.fastMode !== undefined ||
            request.p.fastAutoOnSeconds !== undefined ||
            request.p.timeoutMs !== undefined
              ? {
                  chatSendRuntime: {
                    recordingRevision,
                    thinking: request.p.thinking,
                    fastMode: request.p.fastMode,
                    fastAutoOnSeconds: request.p.fastAutoOnSeconds,
                    timeoutMs: request.p.timeoutMs,
                  },
                }
              : {}),
            ...(visibleHumanInput ? { modelSelection } : {}),
            ...(contextFreeCommand ? { contextFreeCommand: true } : {}),
          },
        };
      }
      return next;
    },
    onPersistenceError,
    ...(selectedMentions && senderProfileId && mentionInbox
      ? {
          ...(humanInput
            ? {
                prepareMentionInvitation: (message: UserTurnOriginalInputCommit["message"]) => {
                  if (message.idempotencyKey !== sourceId) {
                    return undefined;
                  }
                  const { retained, text } = selectedCommittedMentions(message);
                  if (!retained.length) {
                    return undefined;
                  }
                  return mentionInbox.prepareInvitation(
                    mentionClient,
                    {
                      agentId: session.agentId,
                      sessionKey: session.sessionKey,
                      entry:
                        admission.admittedSessionEntry ??
                        admission.initialSessionEntry ??
                        session.entry,
                    },
                    retained.map((mention) => ({
                      profileId: mention.profileId,
                      access: mention.access,
                      token: text.slice(mention.start, mention.end),
                    })),
                  );
                },
              }
            : {}),
          onOriginalInputCommitted: (commit: UserTurnOriginalInputCommit) => {
            committedInput.resolve(commit);
            const { message, anchor } = commit;
            const { retained, text } = selectedCommittedMentions(message);
            if (!retained.length) {
              params.warn(
                "Human mentions skipped because the committed text no longer contains the selected tokens.",
              );
              return;
            }
            mentionCommit = mentionInbox
              .recordCommittedInputAsync(
                {
                  sourceId,
                  committedSource: {
                    generation: anchor.generation,
                    sequence: anchor.rawSeq,
                    timestamp: message.timestamp,
                  },
                  agentId: anchor.agentId,
                  sessionKey: session.sessionKey,
                  sessionId: anchor.sessionId,
                  messageId: anchor.entryId,
                  senderProfileId,
                  recipientProfileIds: retained.map((mention) => mention.profileId),
                  excerpt: text,
                },
                humanInput ? mentionClient : undefined,
              )
              .catch((error: unknown) => {
                params.warn(`gateway mention notification delivery failed: ${formatForLog(error)}`);
              });
          },
        }
      : {}),
  });
  admission.sourceRef.adapter.cancelQueuedInput = async (signal) => {
    const owner = getUserTurnTranscriptAdmissionOwner(recorder);
    const publication = owner?.pendingInputPublication;
    let publicationFailure: { error: unknown } | undefined;
    if (publication) {
      try {
        await publication;
      } catch (error) {
        publicationFailure = { error };
      }
    }
    const pending = owner?.pendingInput();
    if (!pending) {
      if (publicationFailure) {
        throw publicationFailure.error;
      }
      return recoveredInput?.cancelBeforeReattach?.(signal);
    }
    if (pending.state === "queued") {
      try {
        await settleUserTurnPendingInput(recorder, signal);
      } catch (error) {
        if (!publicationFailure || publicationFailure.error !== error) {
          throw error;
        }
      }
      if (owner?.withdrawnInputId() !== pending.inputId) {
        if (publicationFailure) {
          throw publicationFailure.error;
        }
        throw new Error("Queued input cancellation was not confirmed");
      }
    }
  };
  bindUserTurnInputActor(recorder, { phase: "acceptInput", acquire: admission.acquireInputActor });
  if (deferTranscript) {
    bindDeferredUserTurnAdmission(recorder);
  }
  const persist: GatewayChatUserTurnController["persist"] = async (options) => {
    if (options?.contextFreeCommand === true && !recorder.hasPersisted()) {
      contextFreeCommand = true;
    }
    const persisted = await measureDiagnosticsTimelineSpan(
      "gateway.chat_send.persist_user_transcript",
      () =>
        contextFreeCommand
          ? recorder.persistApproved({ sessionLifecyclePatch: options?.sessionLifecyclePatch })
          : recorder.persistFallback({ sessionLifecyclePatch: options?.sessionLifecyclePatch }),
      {
        phase: "agent-turn",
        config: session.cfg,
        attributes: admission.chatSendTraceAttributes,
      },
    );
    using _ = observeDiagnosticsTimelinePhases("persist.mentionPublication");
    await mentionCommit;
    return persisted;
  };
  return {
    baseInput,
    persist,
    persistBestEffort: async (options) => {
      return await persist(options).catch(() => undefined);
    },
    recorder,
    get titleInput() {
      if (submittedInput) {
        return submittedInput.promise.then(() => committedInput.promise);
      }
      if (requiresRuntimeApproval || recordingRevision) {
        return committedInput.promise;
      }
      const anchor = recorder.getAdmissionReceipt();
      const message = recorder.getPersistedMessage?.();
      const pending = recorder.getPendingInputMessage?.();
      const input = message ?? pending;
      if (input) {
        if (!isVisibleUserInput(input)) {
          return null;
        }
        const origin = input.provenance;
        if (origin && origin.kind !== "external_user") {
          return origin.kind === "inter_session" &&
            (origin.sourceTool === "sessions_spawn" || origin.sourceTool === "sessions_create")
            ? undefined
            : null;
        }
      }
      if (anchor && message) {
        return Promise.resolve({ anchor: { ...anchor, storePath: session.storePath }, message });
      }
      if (!admission.admittedSessionEntry) {
        return committedInput.promise;
      }
      if (pending && !admission.admittedSessionEntry.titleFallbackReady) {
        const text =
          readMessageWorkContext(pending)?.text ??
          extractTextFromChatContent(pending.content, {
            joinWith: "\n",
            normalizeText: (value) => value,
          }) ??
          "";
        if (isThinTitleOpening(stripInboundMetadata(text))) {
          return committedInput.promise;
        }
      }
      return undefined;
    },
    replyContextFieldsPromise,
    getSessionInitializationOptions: () => ({
      requestedSessionId: session.requestedSessionId,
      resumeRequestedSession: request.reconnectResumeRequested,
      ...(admission.localInputAdmission
        ? {
            expectedExistingSessionId: admission.admittedSessionId,
            pinExpectedExistingSession: true,
            newlyCreatedSessionId: admission.initialSessionEntry?.sessionId,
            ...(recorder.hasPersisted() && !progressRefresh
              ? {
                  recordedSessionActivity: {
                    sessionId: admission.admittedSessionId,
                    sessionKey: session.sessionKey,
                    at: params.startedAt,
                  },
                }
              : {}),
          }
        : session.entry?.sessionId
          ? { expectedExistingSessionId: session.entry.sessionId }
          : {}),
    }),
    setInputPromise: (input) => {
      const previousInputPromise = inputPromise;
      inputPromise = Promise.all([previousInputPromise, input]).then(([previous, next]) => ({
        ...previous,
        ...next,
        requesterOrigin: previous.requesterOrigin,
      }));
    },
  };
}
