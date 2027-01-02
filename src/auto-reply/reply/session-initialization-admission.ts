import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { captureAgentWorkspaceReadiness } from "../../agents/workspace-readiness.js";
import { readConversationBindingRouteFacts } from "../../channels/conversation-binding-route-facts.js";
import { assertAgentInitializationComplete } from "../../config/sessions/agent-initialization.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { loadReplySessionInitializationSnapshot } from "../../config/sessions/session-accessor.reset.js";
import type { SessionAdmissionTransition } from "../../config/sessions/session-admission-transition.types.js";
import { resolveSessionStorePathForScope } from "../../config/sessions/session-store-path.js";
import { resolveSessionWorkStartBlock } from "../../config/sessions/session-work-start.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { withPostgresWriter } from "../../infra/database-engine/writer-operation.js";
import type { SessionBindingRecord } from "../../infra/outbound/session-binding-service.js";
import { isPluginOwnedSessionBindingRecord } from "../../plugins/conversation-binding-metadata.js";
import { isAcpSessionKey } from "../../routing/session-key.js";
import { resolveAgentHarnessSessionContextError } from "../../sessions/agent-harness-session-key.js";
import type { ReplyOperation } from "../../sessions/session-controller.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import { acknowledgeReplySessionTransition } from "../../sessions/session-controller.session-reader.js";
import { getReplyOperationSessionReader } from "../../sessions/session-controller.state.js";
import { cancelSelfSnooze } from "../../sessions/session-self-snooze.js";
import type { FinalizedRuntimeMsgContext } from "../templating.js";
import { shouldBypassAcpDispatchForCommand } from "./dispatch-acp-command-bypass.js";
import type { InternalGetReplyOptions } from "./get-reply.types.js";
import { selectReplySession } from "./reply-session-selection.js";
import { resolveSessionConversationBinding } from "./session-conversation-binding.js";
import type { resolveSessionConversationBindingContext } from "./session-conversation-binding.js";
import { resolveSessionInputDeliveryKey } from "./session-delivery.js";
import type { SessionEventExecution } from "./session-event-contract.js";
import type { ReplySessionPreprocessingState } from "./session-init.types.js";

export type InitSessionStateParams = {
  operatorAuthority?: InternalGetReplyOptions["operatorAuthority"];
  providerReviewAcknowledgment?: import("../../sessions/provider-review.js").ProviderReviewAcknowledgment;
  replyOperation?: ReplyOperation;
  cfg: OpenClawConfig;
  commandAuthorized: boolean;
  ctx: FinalizedRuntimeMsgContext;
  expectedExistingSessionId?: string;
  recordedSessionActivity?: InternalGetReplyOptions["recordedSessionActivity"];
  pinnedMainDmRouteSessionKey?: string;
  inputOwnedByRecorder?: boolean;
  pinExpectedExistingSession?: boolean;
  newlyCreatedSessionId?: string;
  requestedSessionId?: string;
  resumeRequestedSession?: boolean;
  signal?: AbortSignal;
  bindSessionCreation?: SessionEventExecution["bindSessionCreation"];
  onSessionCreated?: InternalGetReplyOptions["onSessionCreated"];
  adoptConcurrentSessionCreation?: InternalGetReplyOptions["adoptConcurrentSessionCreation"];
};

export type InitSessionStateAttemptContext = {
  agentId: string;
  conversationBinding?: SessionBindingRecord;
  conversationBindingContext: ReturnType<typeof resolveSessionConversationBindingContext>;
  isSystemEvent: boolean;
  retargetedSession: boolean;
  sessionKey: string;
  inputDeliveryKey?: string;
  sessionCtxForState: FinalizedRuntimeMsgContext;
  storePath: string;
};

export async function loadReplySessionInitializationForAttempt(
  target: Parameters<typeof loadReplySessionInitializationSnapshot>[0],
  params: InitSessionStateParams,
  attemptContext: InitSessionStateAttemptContext,
  mainSessionKey: string,
) {
  const snapshot = await withPostgresWriter(() =>
    loadReplySessionInitializationSnapshot(target, {
      reader: resolveInitializationSessionReader(params, attemptContext),
      includeLifecycle: true,
      assertCurrent: () => params.signal?.throwIfAborted(),
    }),
  );
  assertAgentInitializationComplete(snapshot.readEntry(mainSessionKey));
  return snapshot;
}

export function acknowledgeCommittedReplyInitialization(
  params: Pick<InitSessionStateParams, "replyOperation" | "inputOwnedByRecorder">,
  target: Pick<InitSessionStateAttemptContext, "agentId" | "storePath" | "sessionKey">,
  transition: SessionAdmissionTransition,
  isUserInput: boolean,
) {
  if (isUserInput && !params.inputOwnedByRecorder) {
    cancelSelfSnooze(target);
  }
  return acknowledgeReplySessionTransition(
    params.replyOperation,
    transition,
    captureSessionTarget({ ...target, storeScope: target.storePath }),
  );
}

export function assertReplySessionInitializationAllowed(
  sessionKey: string,
  entry: Parameters<typeof resolveSessionWorkStartBlock>[1],
  params: Pick<InitSessionStateParams, "providerReviewAcknowledgment">,
  resetTriggered: boolean,
) {
  const error = resolveSessionWorkStartBlock(sessionKey, entry, {
    providerReviewAcknowledgment: params.providerReviewAcknowledgment,
    ...(resetTriggered ? { purpose: "lifecycle-reset" as const } : {}),
    allowPendingWorkspace: captureAgentWorkspaceReadiness(sessionKey) ? true : undefined,
  });
  if (error) {
    throw error;
  }
}

export async function resolveInitSessionStateAttemptContext(
  params: Pick<InitSessionStateParams, "cfg" | "ctx">,
  mode: "preprocessing" | "initialization",
): Promise<InitSessionStateAttemptContext> {
  const { cfg, ctx } = params;
  const {
    isSystemEvent,
    conversationBindingContext,
    commandTargetSessionKey,
    conversationBinding,
  } = await resolveSessionConversationBinding({ cfg, ctx, mode });
  const boundSessionKey =
    conversationBinding &&
    !isPluginOwnedSessionBindingRecord(conversationBinding) &&
    !(
      isAcpSessionKey(conversationBinding.targetSessionKey) &&
      shouldBypassAcpDispatchForCommand(ctx, cfg)
    )
      ? readConversationBindingRouteFacts(ctx)?.kind === "agent"
        ? ctx.SessionKey
        : conversationBinding.targetSessionKey
      : undefined;
  const targetSessionKey = commandTargetSessionKey ?? boundSessionKey;
  const sessionCtxForState =
    targetSessionKey && targetSessionKey !== ctx.SessionKey
      ? { ...ctx, SessionKey: targetSessionKey }
      : ctx;
  const { agentId, sessionKey } = selectReplySession(cfg, sessionCtxForState);
  return {
    agentId,
    inputDeliveryKey: resolveSessionInputDeliveryKey(ctx),
    conversationBinding,
    conversationBindingContext,
    isSystemEvent,
    retargetedSession: sessionCtxForState !== ctx,
    sessionKey,
    sessionCtxForState,
    storePath: resolveSessionStorePathForScope({
      agentId,
      sessionKey: sessionCtxForState.SessionKey,
      storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId }),
    }),
  };
}

function resolveInitializationSessionReader(
  params: InitSessionStateParams,
  attemptContext: InitSessionStateAttemptContext,
) {
  const reader = getReplyOperationSessionReader(params.replyOperation);
  if (attemptContext.retargetedSession && reader?.sessionKey !== attemptContext.sessionKey) {
    return undefined;
  }
  return reader;
}

export async function prepareReplySessionInitialization(
  params: InitSessionStateParams,
  attemptContext: InitSessionStateAttemptContext,
) {
  const reader = resolveInitializationSessionReader(params, attemptContext);
  const assertCurrent = () => {
    params.signal?.throwIfAborted();
    reader?.assertCurrent();
  };
  const parentSessionKey = normalizeOptionalString(params.ctx.ParentSessionKey);
  const snapshot = await withPostgresWriter(() =>
    loadReplySessionInitializationSnapshot(
      {
        agentId: attemptContext.agentId,
        storePath: attemptContext.storePath,
        sessionKey: attemptContext.sessionKey,
        relatedSessionKeys: parentSessionKey ? [parentSessionKey] : [],
      },
      {
        reader,
        includeColdMetadata: true,
        readerSnapshotFields: [],
        assertCurrent,
      },
    ),
  );
  const { restoreSessionColdTranscript } =
    await import("../../config/sessions/session-cold-storage.js");
  const restoreTargets = [
    attemptContext.sessionKey,
    ...(parentSessionKey ? [parentSessionKey] : []),
  ].map((sessionKey) => ({ sessionKey, sessionId: snapshot.readEntry(sessionKey)?.sessionId }));
  for (const { sessionKey, sessionId } of restoreTargets) {
    if (
      sessionId &&
      (snapshot.coldArchives === undefined ||
        snapshot.coldArchives.some((archive) => archive.session_id === sessionId))
    ) {
      assertCurrent();
      await withPostgresWriter(() =>
        restoreSessionColdTranscript(
          {
            sessionKey,
            sessionId,
            agentId: attemptContext.agentId,
            storePath: attemptContext.storePath,
          },
          assertCurrent,
        ),
      );
    }
  }
  assertCurrent();
  return parentSessionKey;
}

export function resolveReplySessionInitializationOptions(
  opts: InternalGetReplyOptions | undefined,
) {
  return {
    operatorAuthority: opts?.operatorAuthority,
    providerReviewAcknowledgment: opts?.providerReviewAcknowledgment,
    replyOperation: opts?.replyOperation,
    recordedSessionActivity: opts?.recordedSessionActivity,
    pinnedMainDmRouteSessionKey: opts?.pinnedMainDmRouteSessionKey,
    inputOwnedByRecorder: opts?.userTurnTranscriptRecorder !== undefined,
    ...(opts?.expectedExistingSessionId
      ? { expectedExistingSessionId: opts.expectedExistingSessionId }
      : {}),
    pinExpectedExistingSession: opts?.pinExpectedExistingSession === true,
    newlyCreatedSessionId: opts?.newlyCreatedSessionId,
    bindSessionCreation:
      opts?.internalEventExecution?.bindSessionCreation ?? opts?.bindSessionCreation,
    onSessionCreated: opts?.onSessionCreated,
    adoptConcurrentSessionCreation: opts?.internalEventExecution?.bindSessionCreation
      ? undefined
      : opts?.adoptConcurrentSessionCreation,
    requestedSessionId: opts?.requestedSessionId,
    resumeRequestedSession: opts?.resumeRequestedSession,
    signal: opts?.abortSignal,
  };
}

export async function resolveReplySessionPreprocessingState(
  params: Pick<InitSessionStateParams, "cfg" | "ctx">,
): Promise<ReplySessionPreprocessingState> {
  const attemptContext = await resolveInitSessionStateAttemptContext(params, "preprocessing");
  const { sessionKey } = attemptContext;
  const { currentEntry: sessionEntry } = await withPostgresWriter(() =>
    loadReplySessionInitializationSnapshot({
      agentId: attemptContext.agentId,
      storePath: attemptContext.storePath,
      sessionKey,
    }),
  );
  const contextError = resolveAgentHarnessSessionContextError(sessionKey, sessionEntry);
  if (contextError) {
    throw new Error(contextError);
  }
  return {
    sessionEntry,
    sessionKey,
    storePath: attemptContext.storePath,
  };
}
