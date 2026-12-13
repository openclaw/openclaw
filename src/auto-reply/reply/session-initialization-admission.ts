import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import { captureAgentWorkspaceReadiness } from "../../agents/workspace-readiness.js";
import { readConversationBindingRouteFacts } from "../../channels/conversation-binding-route-facts.js";
import { assertAgentInitializationComplete } from "../../config/sessions/agent-initialization.js";
import { canonicalizeMainSessionAlias } from "../../config/sessions/main-session.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { loadReplySessionInitializationSnapshot } from "../../config/sessions/session-accessor.reset.js";
import type { SessionAdmissionTransition } from "../../config/sessions/session-admission-transition.types.js";
import { resolveSessionKey } from "../../config/sessions/session-key.js";
import { resolveSessionStorePathForScope } from "../../config/sessions/session-store-path.js";
import { resolveSessionWorkStartBlock } from "../../config/sessions/session-work-start.js";
import { clearOrphanedTemplateInitialization } from "../../config/sessions/template-initialization-recovery.js";
import { isRecoverableOrphanedTemplateInitialization } from "../../config/sessions/template-initialization-state.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { SessionBindingRecord } from "../../infra/outbound/session-binding-service.js";
import { isPluginOwnedSessionBindingRecord } from "../../plugins/conversation-binding-metadata.js";
import { isAcpSessionKey, normalizeMainKey } from "../../routing/session-key.js";
import { resolveAgentHarnessSessionContextError } from "../../sessions/agent-harness-session-key.js";
import type { ReplyOperation } from "../../sessions/session-controller.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import { acknowledgeReplySessionTransition } from "../../sessions/session-controller.session-reader.js";
import { getReplyOperationSessionReader } from "../../sessions/session-controller.state.js";
import { cancelSelfSnooze } from "../../sessions/session-self-snooze.js";
import type { FinalizedRuntimeMsgContext } from "../templating.js";
import { shouldBypassAcpDispatchForCommand } from "./dispatch-acp-command-bypass.js";
import type { InternalGetReplyOptions } from "./get-reply.types.js";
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
  inputOwnedByRecorder?: boolean;
  pinExpectedExistingSession?: boolean;
  newlyCreatedSessionId?: string;
  requestedSessionId?: string;
  resumeRequestedSession?: boolean;
  signal?: AbortSignal;
  bindSessionCreation?: SessionEventExecution["bindSessionCreation"];
  onSessionCreated?: InternalGetReplyOptions["onSessionCreated"];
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
  const snapshot = await loadReplySessionInitializationSnapshot(target, {
    reader: resolveInitializationSessionReader(params, attemptContext),
    includeLifecycle: true,
    assertCurrent: () => params.signal?.throwIfAborted(),
  });
  assertAgentInitializationComplete(snapshot.readEntry(mainSessionKey), attemptContext.agentId);
  await clearReplySessionOrphanedInitialization(params, attemptContext, mainSessionKey, snapshot);
  return snapshot;
}

/**
 * The reply reached admission only after its conversation was authorized (the
 * Gateway authorizes chat.send, and an inbound channel owns its own route).
 * Clear the exact row that work admission already proved is orphaned, so the
 * pending marker does not outlive the turn that recovered it.
 */
async function clearReplySessionOrphanedInitialization(
  params: InitSessionStateParams,
  attemptContext: InitSessionStateAttemptContext,
  mainSessionKey: string,
  snapshot: Awaited<ReturnType<typeof loadReplySessionInitializationSnapshot>>,
): Promise<void> {
  const entry = snapshot.readEntry(mainSessionKey);
  if (!entry || !isRecoverableOrphanedTemplateInitialization(entry, attemptContext.agentId)) {
    return;
  }
  await clearOrphanedTemplateInitialization(
    {
      agentId: attemptContext.agentId,
      sessionKey: mainSessionKey,
      storePath: attemptContext.storePath,
    },
    entry,
    { assertCurrent: () => params.signal?.throwIfAborted() },
  );
}

export function acknowledgeCommittedReplyInitialization(
  params: Pick<InitSessionStateParams, "replyOperation" | "inputOwnedByRecorder">,
  target: Pick<InitSessionStateAttemptContext, "agentId" | "storePath" | "sessionKey">,
  transition: SessionAdmissionTransition,
  isUserInput: boolean,
) {
  // Gateway/recorded inputs transfer custody upstream, not again at dispatch.
  // Plain channel inputs without a recorder are accepted by this initialization.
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
    // A typed reset ends the paused lifecycle and starts no model work for it.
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
  // Escaped ACP commands run under the source model owner. Their handlers resolve
  // the bound target separately; initialization must not mix that key with the source owner.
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
  const agentId = resolveSessionAgentId({
    sessionKey: sessionCtxForState.SessionKey,
    config: cfg,
    fallbackAgentId: sessionCtxForState.AgentId,
  });
  return {
    agentId,
    inputDeliveryKey: resolveSessionInputDeliveryKey(ctx),
    conversationBinding,
    conversationBindingContext,
    isSystemEvent,
    retargetedSession: sessionCtxForState !== ctx,
    sessionKey: canonicalizeMainSessionAlias({
      cfg,
      agentId,
      sessionKey: resolveSessionKey(
        cfg.session?.scope ?? "per-sender",
        sessionCtxForState,
        normalizeMainKey(cfg.session?.mainKey),
        agentId,
      ),
    }),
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
  // A bound or command target has its own owner; never redirect the source borrow.
  if (attemptContext.retargetedSession && reader?.sessionKey !== attemptContext.sessionKey) {
    return undefined;
  }
  return reader;
}

/** Reset hooks and parent forks require hot transcripts before taking the writer lane. */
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
  const snapshot = await loadReplySessionInitializationSnapshot(
    {
      agentId: attemptContext.agentId,
      storePath: attemptContext.storePath,
      sessionKey: attemptContext.sessionKey,
      relatedSessionKeys: parentSessionKey ? [parentSessionKey] : [],
    },
    {
      reader,
      includeColdMetadata: true,
      assertCurrent,
    },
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
      await restoreSessionColdTranscript(
        {
          sessionKey,
          sessionId,
          agentId: attemptContext.agentId,
          storePath: attemptContext.storePath,
        },
        assertCurrent,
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
    inputOwnedByRecorder: opts?.userTurnTranscriptRecorder !== undefined,
    ...(opts?.expectedExistingSessionId
      ? { expectedExistingSessionId: opts.expectedExistingSessionId }
      : {}),
    pinExpectedExistingSession: opts?.pinExpectedExistingSession === true,
    newlyCreatedSessionId: opts?.newlyCreatedSessionId,
    bindSessionCreation:
      opts?.internalEventExecution?.bindSessionCreation ?? opts?.bindSessionCreation,
    onSessionCreated: opts?.onSessionCreated,
    requestedSessionId: opts?.requestedSessionId,
    resumeRequestedSession: opts?.resumeRequestedSession,
    signal: opts?.abortSignal,
  };
}

/** Resolves durable ownership before utility preprocessing can invoke another model. */
export async function resolveReplySessionPreprocessingState(
  params: Pick<InitSessionStateParams, "cfg" | "ctx">,
): Promise<ReplySessionPreprocessingState> {
  const attemptContext = await resolveInitSessionStateAttemptContext(params, "preprocessing");
  const { sessionKey } = attemptContext;
  const { currentEntry: sessionEntry } = await loadReplySessionInitializationSnapshot({
    agentId: attemptContext.agentId,
    storePath: attemptContext.storePath,
    sessionKey,
  });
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
