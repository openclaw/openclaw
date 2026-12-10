import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import { runAgentHarnessBeforeMessageWriteHook } from "../../agents/harness/hook-helpers.js";
import { isKnowledgeScribeScope } from "../../agents/knowledge-scribe-scope.js";
import { captureRequesterOrigin } from "../../agents/requester-origin.js";
import { resolveSessionSubmittedModelRef } from "../../agents/session-model-ref.js";
import type { InternalGetReplyOptions } from "../../auto-reply/reply/get-reply.types.js";
import { normalizeMessageClientSources } from "../../chat/message-client-source.js";
import { hasSessionActiveAutoModelFallback } from "../../config/sessions/model-override-provenance.js";
import { bindUserTurnInputActor } from "../../config/sessions/session-input-actor.js";
import { createRestartResumeMarker } from "../../config/sessions/session-restart-resume-scope.js";
import {
  composeSessionSourceAssertion,
  prepareSessionSourceAuthority,
  type SessionSourceAssertion,
} from "../../config/sessions/session-source-authority.js";
import type { SessionTranscriptTurnLifecyclePatch } from "../../config/sessions/session-transcript-turn-lifecycle.types.js";
import {
  measureDiagnosticsTimelineSpan,
  observeDiagnosticsTimelinePhases,
} from "../../infra/diagnostics-timeline.js";
import { resolveReportedTimeZone } from "../../infra/format-time/format-datetime.js";
import { isProgressCardRefreshInputProvenance } from "../../sessions/input-provenance.js";
import { getRpcSourceIdentity } from "../../sessions/session-controller.rpc-sources.js";
import type {
  UserTurnInput,
  PersistedUserTurnMessage,
} from "../../sessions/user-turn-input.types.js";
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
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import type { MentionInbox } from "../mention-inbox.types.js";
import { captureQueuedOperatorRecoverySource } from "../operator-run-recovery-source.js";
import { hasGatewayAdminScope } from "../operator-scopes.js";
import { readQueuedChatInputAdmission } from "../queued-chat-input-admission.js";
import { captureWorkerTurnInputSource } from "../worker-environments/worker-turn-transcript-target.js";
import { formatForLog } from "../ws-log.js";
import type { AdmittedChatSend } from "./chat-send-admission.js";
import {
  requiresRuntimeApprovedChatInput,
  type createChatSendGoalCommitGuard,
} from "./chat-send-goal-admission.js";
import {
  resolveChatSendReplyContext,
  type ChatSendReplyContextFields,
} from "./chat-send-reply-context.js";
import { isChatSendTextCommand, type NormalizedChatSendRequest } from "./chat-send-request.js";
import type { PreparedChatSendSession } from "./chat-send-session.js";
import { gatewayClientSenderFields } from "./gateway-client-identity.js";
import { isSyntheticGatewayCaller } from "./gateway-personal-caller.js";
import type { GatewayClient } from "./shared-types.js";

export type GatewayChatUserTurnPersist = (options?: {
  contextFreeCommand?: true;
  sessionLifecyclePatch?: SessionTranscriptTurnLifecyclePatch;
}) => ReturnType<UserTurnTranscriptRecorder["persistFallback"]>;

type GatewayChatUserTurnController = {
  recoverySource: ReturnType<typeof captureQueuedOperatorRecoverySource>;
  baseInput: UserTurnInput;
  persist: GatewayChatUserTurnPersist;
  persistBestEffort: GatewayChatUserTurnPersist;
  recorder: UserTurnTranscriptRecorder;
  titleInput?: Promise<UserTurnOriginalInputCommit>;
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
  /** The durable projection is separate from the original command execution input. */
  commandTranscriptInput?: { text: string | undefined };
  admission: AdmittedChatSend;
  commitInitialInput?: boolean;
  isDirectExternalUser?: boolean;
  client: GatewayClient | null;
  request: NormalizedChatSendRequest;
  session: PreparedChatSendSession;
  transcript?: Pick<UserTurnInput, "display" | "excludeFromContext">;
  startedAt: number;
  warn: (message: string) => void;
  mentionInbox?: MentionInbox;
  goalCommitGuard?: ReturnType<typeof createChatSendGoalCommitGuard>;
  assertOriginalInputCommit?: SessionSourceAssertion;
  onMessagePersisted?: () => void;
}): GatewayChatUserTurnController {
  const { admission, request, session } = params;
  const recoveredInput = readQueuedChatInputAdmission(session.clientRunId);
  const entry = session.entry;
  const originProvider = entry?.modelOverrideFallbackOriginProvider;
  const originModel = entry?.modelOverrideFallbackOriginModel;
  const fallbackOrigin =
    originProvider && originModel && hasSessionActiveAutoModelFallback(entry)
      ? { provider: originProvider, model: originModel }
      : undefined;
  // Automatic failover has its own notice; capture the user's underlying selection.
  const selectedModel = fallbackOrigin ?? session.resolvedSessionModel;
  const previousModel = resolveSessionSubmittedModelRef(entry);
  const modelSelection = {
    ...selectedModel,
    ...(previousModel ? { previous: previousModel } : {}),
  };
  const progressRefresh = isProgressCardRefreshInputProvenance(request.systemInputProvenance);
  const sender =
    request.goalOperation?.action === "resume"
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
  // Recovery has restored this exact human source and current operator authority.
  // Its transport is synthetic; only the private admission may reuse human mention policy.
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
    ...(request.goalOperation?.action === "resume" ? { display: false } : {}),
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
  const captureWorkerGoalSource = () =>
    captureWorkerTurnInputSource({
      agentId: session.agentId,
      sessionId: getRpcSourceIdentity(admission.sourceRef).sessionId,
      sessionKey: session.sessionKey,
    });
  const prepareWorkerGoalSource = async () =>
    prepareSessionSourceAuthority(captureWorkerGoalSource());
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
  const workerGoalSource: SessionSourceAssertion | undefined =
    admission.runtimeGoal === "worker"
      ? Object.assign(() => captureWorkerGoalSource()(), {
          prepareSessionSource: prepareWorkerGoalSource,
          prepareSessionSourceScope: prepareWorkerGoalSource,
        })
      : undefined;
  const requiresRuntimeApproval = requiresRuntimeApprovedChatInput(params.client);
  const deferTranscript =
    requiresRuntimeApproval && !isChatSendTextCommand(request) && !request.humanAddressed;
  const committedInput =
    requiresRuntimeApproval || !admission.admittedSessionEntry
      ? createDeferredCore<UserTurnOriginalInputCommit>()
      : undefined;
  const submittedInput =
    requiresRuntimeApproval && !deferTranscript ? createDeferredCore() : undefined;
  const scribe = request.toolBindings?.knowledge_scribe;
  const localChat =
    humanInput &&
    (recoveredInput ||
      (params.client?.internal?.authenticatedOperator &&
        !isSyntheticGatewayCaller(params.client))) &&
    admission.originatingRoute.originatingChannel === INTERNAL_MESSAGE_CHANNEL &&
    (!request.toolBindings || isKnowledgeScribeScope(scribe))
      ? { ...(isKnowledgeScribeScope(scribe) && { knowledgeScribe: scribe }) }
      : undefined;
  const recoverySource = localChat
    ? captureQueuedOperatorRecoverySource(admission.operatorAuthority, localChat)
    : undefined;
  const recorder: UserTurnTranscriptRecorder = createUserTurnTranscriptRecorder({
    restartMarker:
      recoverySource?.kind === "gateway" && recoverySource.localChat
        ? createRestartResumeMarker({
            sourceRunId: session.clientRunId,
            admittedSource: recoverySource,
          })
        : undefined,
    onMessagePersisted: params.onMessagePersisted,
    onInputSubmitted: submittedInput?.resolve,
    onOriginalInputCommitted: committedInput?.resolve,
    ...(request.activeSteer ? { trackInputCompletion: true } : {}),
    ...(recoveredInput ? { message: recoveredInput.target.message } : {}),
    // Attribution and submitted bytes survive reconnect; generated state does not.
    pendingInputRequestFingerprint:
      recoveredInput?.requestFingerprint ??
      request.goalOperation?.requestFingerprint ??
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
    ...(request.goalOperation
      ? {
          sessionTurnMutation: {
            kind: "goal",
            operation: request.goalOperation,
            runId: session.clientRunId,
            ...params.goalCommitGuard,
            assertCurrent:
              admission.runtimeGoal === "worker"
                ? composeSessionSourceAssertion([
                    params.goalCommitGuard?.assertCurrent,
                    workerGoalSource,
                  ])
                : params.goalCommitGuard?.assertCurrent,
          },
        }
      : {}),
    input: baseInput,
    resolveInput: async () => {
      using _ = observeDiagnosticsTimelinePhases("persist.resolveInput");
      return await inputPromise;
    },
    target: () => {
      // Retain only the current binding; transcript writers recheck it at commit.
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
    // Commands record activity only; fresh plain input overrides this at its commit boundary.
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
            ...(request.p.thinking !== undefined ||
            request.p.fastMode !== undefined ||
            request.p.fastAutoOnSeconds !== undefined ||
            request.p.timeoutMs !== undefined
              ? {
                  chatSendRuntime: {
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
            committedInput?.resolve(commit);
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
                // The original message and invitation already committed. Inbox reports
                // mentions.failed; notification delivery must not cancel agent dispatch.
                params.warn(`gateway mention notification delivery failed: ${formatForLog(error)}`);
              });
          },
        }
      : {}),
  });
  bindUserTurnInputActor(recorder, { phase: "acceptInput", acquire: admission.acquireInputActor });
  if (deferTranscript) {
    bindDeferredUserTurnAdmission(recorder);
  }
  const persist: GatewayChatUserTurnController["persist"] = async (options) => {
    if (options?.contextFreeCommand === true && !recorder.hasPersisted()) {
      contextFreeCommand = true;
    }
    // A setup/error fallback must not activate a Goal before placement admission.
    // The selected runtime promotes staged input through persistApproved.
    if (admission.runtimeGoal && !recorder.hasPersisted()) {
      return undefined;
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
    recoverySource:
      recoverySource?.kind === "gateway" && !recoverySource.localChat?.knowledgeScribe
        ? { kind: "gateway", snapshot: recoverySource.snapshot }
        : recoverySource,
    persist,
    persistBestEffort: async (options) => {
      return await persist(options).catch(() => undefined);
    },
    recorder,
    titleInput:
      committedInput && submittedInput
        ? submittedInput.promise.then(() => committedInput.promise)
        : committedInput?.promise,
    replyContextFieldsPromise,
    getSessionInitializationOptions: () => ({
      requestedSessionId: session.requestedSessionId,
      resumeRequestedSession: request.reconnectResumeRequested,
      ...(admission.localInputAdmission || admission.runtimeGoal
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
