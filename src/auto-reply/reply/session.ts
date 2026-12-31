import crypto from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { assertOperatorAccessProgramAllowed } from "../../agents/admitted-run-context.js";
import { retireSessionMcpRuntime } from "../../agents/agent-bundle-mcp-tools.js";
import { resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import { clearAllCliSessions } from "../../agents/cli-session.js";
import { resetRegisteredAgentHarnessSessions } from "../../agents/harness/registry.js";
import { cleanupBrowserSessionsForLifecycleEnd } from "../../browser-lifecycle-cleanup.js";
import { normalizeChatType } from "../../channels/chat-type.js";
import { deliveryRoutesShareConversation } from "../../channels/conversation-resolution.js";
import { resolveChannelDefaultAccountId } from "../../channels/plugins/helpers.js";
import { getChannelPlugin } from "../../channels/plugins/registry.js";
import { resolveSessionParentSessionKey } from "../../channels/plugins/session-conversation.js";
import { conversationIdentityFromSessionEntry } from "../../config/sessions/conversation-identity.js";
import { conversationRouteContextFromMsgContext } from "../../config/sessions/conversation-route-context.js";
import { hasProviderOwnedSession } from "../../config/sessions/entry-freshness.js";
import { resolveGroupSessionKey } from "../../config/sessions/group.js";
import {
  hasTerminalMainSessionTranscriptNewerThanRegistryAsync,
  resolveSessionLifecycleTimestampsAsync,
} from "../../config/sessions/lifecycle-read.js";
import { deriveSessionMetaPatch } from "../../config/sessions/metadata.js";
import {
  resolveChannelResetConfig,
  resolveSessionResetPolicy,
  resolveSessionResetType,
  resolveThreadFlag,
} from "../../config/sessions/reset.js";
import { commitReplySessionInitialization } from "../../config/sessions/session-accessor.js";
import { buildNewSessionCreationFields } from "../../config/sessions/session-diff-baseline-capture.js";
import { sessionEntryForkedFromParent } from "../../config/sessions/session-entry-lineage.js";
import { SESSION_RUN_USAGE_CLEAR_PATCH } from "../../config/sessions/session-entry-projection.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { selectSessionModelOverride } from "../../config/sessions/session-entry-selection.js";
import { normalizeStoreSessionKey } from "../../config/sessions/store-entry.js";
import { resolveMaintenanceConfigFromInput } from "../../config/sessions/store-maintenance.js";
import { runExclusiveSessionStoreWrite } from "../../config/sessions/store-writer.js";
import {
  isRecoverableTerminalSessionStatus,
  recoverTerminalSessionEntryForVisibleTurn,
} from "../../config/sessions/terminal-status.js";
import {
  DEFAULT_RESET_TRIGGERS,
  SESSION_TOTAL_TOKENS_VERSION,
  type SessionEntry,
} from "../../config/sessions/types.js";
import {
  forgetActiveSessionForShutdown,
  noteActiveSessionForShutdown,
} from "../../gateway/active-sessions-shutdown-tracker.js";
import { admitOperatorSessionTarget } from "../../gateway/operator-admission.js";
import {
  captureSessionMemoryTranscript,
  type SessionMemoryTranscript,
} from "../../hooks/bundled/session-memory/capture.js";
import { hasInternalHookListeners } from "../../hooks/internal-hooks.js";
import { emitSessionAutoResetHook } from "../../hooks/session-auto-reset.js";
import { isDiagnosticFlagEnabled } from "../../infra/diagnostic-flags.js";
import { measureDiagnosticsTimelineSpan } from "../../infra/diagnostics-timeline.js";
import { getSessionBindingService } from "../../infra/outbound/session-binding-service.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  type ChannelRouteRef,
  channelRoutesMatchExact,
  normalizeChannelRouteRef,
  normalizeChannelRouteTarget,
  stringifyRouteThreadId,
} from "../../plugin-sdk/channel-route.js";
import { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import { runWithGatewayIndependentRootWorkContinuation } from "../../process/gateway-work-admission.js";
import {
  buildAgentMainSessionKey,
  isAcpSessionKey,
  normalizeMainKey,
  toAgentStoreSessionKey,
} from "../../routing/session-key.js";
import {
  isCronExecutionInputProvenance,
  isInterSessionInputProvenance,
} from "../../sessions/input-provenance.js";
import {
  isModelSelectionLocked,
  MODEL_SELECTION_LOCKED_RESET_MESSAGE,
  ModelSelectionLockedError,
} from "../../sessions/model-overrides.js";
import {
  captureSessionTarget,
  shouldDeferImplicitReset,
} from "../../sessions/session-controller.lifecycle.js";
import { recordSessionCreated } from "../../sessions/session-created.js";
import { recordAcceptedSessionParticipantInput } from "../../sessions/session-participant-input-recording.js";
import { prepareChannelParticipantObservation } from "../../sessions/session-participant-input.js";
import { registerMainSessionGroupWatch } from "../../sessions/session-state-events.js";
import { assertPreparedSkillLibrarySelection } from "../../skills/library/selection.js";
import {
  deliveryContextFromSession,
  sessionDeliveryOrigin,
  sessionDeliveryRoute,
} from "../../utils/delivery-context.read.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { resolveCommandTurnTargetSessionKey } from "../command-turn-context.js";
import type { FinalizedTemplateContext as TemplateContext } from "../templating.js";
import { resolveEffectiveResetTargetSessionKey } from "./acp-reset-target.js";
import { readBeforeResetMessages } from "./commands-reset-hooks.js";
import { normalizeInboundTextNewlines } from "./inbound-text.js";
import { resolveRuntimePolicySessionKey } from "./runtime-policy-session-key.js";
import {
  assertPreparedConversationBindingRouteCurrent,
  resolveSessionDefaultAccountId,
  resolveBoundAcpSessionForCommandReset,
} from "./session-conversation-binding.js";
import {
  maybeRetireLegacyMainDeliveryRoute,
  resolveSessionDeliveryRoute,
} from "./session-delivery.js";
import { createReplySessionEntryHandle } from "./session-entry-handle.js";
import {
  createReplySessionResetBoundary,
  emitReplySessionEndHook,
  emitReplySessionStartHook,
  resolveExplicitSessionEndReason,
} from "./session-hooks.js";
import {
  ReplySessionInitConflictError,
  runWithSessionInitConflictRetry,
} from "./session-init-conflict-retry.js";
import type {
  InitSessionLifecycleMutation,
  InitSessionStateAttemptOutcome,
  SessionInitResult,
} from "./session-init.types.js";
import {
  acknowledgeCommittedReplyInitialization,
  assertReplySessionInitializationAllowed,
  loadReplySessionInitializationForAttempt,
  prepareReplySessionInitialization,
  resolveInitSessionStateAttemptContext,
  type InitSessionStateParams,
  type InitSessionStateAttemptContext,
} from "./session-initialization-admission.js";
import { prepareReplySessionParentFork } from "./session-parent-fork-prepare.js";
import {
  clearCommittedSessionResetRuntimeState,
  prepareSessionResetCleanupGuard,
  SessionResetCleanupConflictError,
  stopSessionResetWork,
} from "./session-reset-cleanup.js";
import { resolveAuthorizedSessionResetCommand } from "./session-reset-command.js";
import { runReplySessionRolloverMutation, type StopChildren } from "./session-rollover-mutation.js";
import {
  resolveReplySessionFreshness,
  resolveReplySessionRolloverState,
} from "./session-rollover-state.js";
import { withoutThreadDelivery } from "./session-route-reset.js";

const log = createSubsystemLogger("session-init");

export { resolveReplySessionPreprocessingState } from "./session-initialization-admission.js";

function resolveRolloverThread(channel: string, threadId?: string | number) {
  if (typeof threadId !== "string") {
    return threadId;
  }
  return (
    getChannelPlugin(channel)?.messaging?.resolveDeliveryTarget?.({
      conversationId: threadId,
    })?.threadId ?? threadId
  );
}

function matchesStoredDeliveryRoute(
  stored: ChannelRouteRef,
  { cfg, ctx }: Pick<InitSessionStateParams, "cfg" | "ctx">,
): boolean {
  const channel = normalizeOptionalLowercaseString(ctx.OriginatingChannel);
  if (!channel || channel !== stored.channel || !stored.target?.to || !ctx.OriginatingTo) {
    return false;
  }
  const accountId = normalizeOptionalString(ctx.AccountId);
  const plugin = getChannelPlugin(channel);
  const requested = normalizeChannelRouteTarget({
    channel,
    to: ctx.OriginatingTo,
    accountId:
      accountId ??
      (plugin && stored.accountId
        ? resolveChannelDefaultAccountId({ plugin, cfg })
        : resolveSessionDefaultAccountId({ cfg, channelRaw: channel })),
    threadId: ctx.MessageThreadId ?? ctx.TransportThreadId,
  });
  if (!requested?.target?.to || stored.accountId !== requested.accountId) {
    return false;
  }
  if (stored.target.to !== requested.target.to && (stored.thread || requested.thread)) {
    const resolveRecipient = (to: string) =>
      plugin?.messaging?.resolveInboundConversation?.({ to, conversationId: to, isGroup: true })
        ?.conversationId;
    if (!resolveRecipient(stored.target.to) || !resolveRecipient(requested.target.to)) {
      return false;
    }
  }
  const comparisonRoute = (to: string, threadId?: string | number) => {
    const resolved = resolveRolloverThread(channel, threadId);
    const thread = stringifyRouteThreadId(resolved);
    const encodedThread = thread
      ? plugin?.messaging?.resolveDeliveryTarget?.({ conversationId: to })?.threadId
      : undefined;
    return { to, threadId: thread === encodedThread ? undefined : resolved, transport: true };
  };
  return (
    deliveryRoutesShareConversation({
      channel,
      left: comparisonRoute(stored.target.to, stored.thread?.id),
      right: comparisonRoute(requested.target.to, requested.thread?.id),
    }) ?? channelRoutesMatchExact({ left: stored, right: requested })
  );
}

export async function initSessionState(params: InitSessionStateParams): Promise<SessionInitResult> {
  prepareChannelParticipantObservation(params.ctx);
  return await runWithSessionInitConflictRetry(async () => await initSessionStateAttempt(params), {
    signal: params.signal,
  });
}

async function initSessionStateAttempt(params: InitSessionStateParams): Promise<SessionInitResult> {
  const attemptContext = await measureDiagnosticsTimelineSpan("reply.session.binding", () =>
    resolveInitSessionStateAttemptContext(params, "initialization"),
  );
  params.signal?.throwIfAborted();
  const binding = attemptContext.conversationBinding;
  if (binding) {
    await getSessionBindingService().touchAsync(binding.bindingId, undefined, binding.conversation);
    await assertPreparedConversationBindingRouteCurrent(params.ctx);
  }
  params.signal?.throwIfAborted();
  const parentSessionKey = await measureDiagnosticsTimelineSpan("reply.session.hydrate", () =>
    prepareReplySessionInitialization(params, attemptContext),
  );
  const storeWriterIdentity =
    !parentSessionKey &&
    ((params.cfg.session?.dmScope ?? "main") === "main" || !attemptContext.inputDeliveryKey)
      ? attemptContext.sessionKey
      : undefined;
  const runLockedAttempt = (
    lifecycleMutationIdentity?: InitSessionLifecycleMutation,
    writerIdentity?: string,
  ) =>
    measureDiagnosticsTimelineSpan("reply.session.writer", () =>
      runExclusiveSessionStoreWrite(
        attemptContext.storePath,
        async () =>
          await measureDiagnosticsTimelineSpan("reply.session.initialize", () =>
            initSessionStateAttemptLocked(params, attemptContext, lifecycleMutationIdentity),
          ),
        { identities: writerIdentity ? [writerIdentity] : undefined, signal: params.signal },
      ),
    );
  let rollover = await runLockedAttempt(undefined, storeWriterIdentity);
  while (rollover.kind !== "complete") {
    const candidate = rollover;
    let preparedOutcome: InitSessionStateAttemptOutcome | undefined;
    let stopResetSubagents: StopChildren = async (applyParentStop) => {
      await applyParentStop();
      return { stopped: 0, failed: 0 };
    };
    rollover = await runReplySessionRolloverMutation<InitSessionStateAttemptOutcome>({
      storePath: attemptContext.storePath,
      sessionKey: candidate.sessionKey,
      sessionId: candidate.sessionId,
      explicitReset: candidate.resetTriggered,
      signal: params.signal,
      shouldPreempt: () => {
        assertOperatorAccessProgramAllowed(params.operatorAuthority, candidate.cyberAccessProgram);
        return preparedOutcome === undefined;
      },
      stopChildren: async (...args) => await stopResetSubagents(...args),
      prepare: async () => {
        const currentEntry = await readSessionEntryReadOnlyInWorker({
          agentId: attemptContext.agentId,
          storePath: attemptContext.storePath,
          sessionKey: candidate.sessionKey,
        });
        if (
          currentEntry?.sessionId !== candidate.sessionId ||
          currentEntry.lifecycleRevision !== candidate.lifecycleRevision
        ) {
          preparedOutcome = await runLockedAttempt();
          return;
        }
        if (candidate.resetTriggered) {
          stopResetSubagents = async (applyParentStop, onSaveWait) => {
            const current = await runLockedAttempt();
            if (
              current.kind === "complete" ||
              current.sessionId !== candidate.sessionId ||
              current.lifecycleRevision !== candidate.lifecycleRevision
            ) {
              throw new ReplySessionInitConflictError(candidate.sessionKey);
            }
            const cleanup = await prepareSessionResetCleanupGuard({
              agentId: attemptContext.agentId,
              sessionKey: candidate.sessionKey,
              storePath: attemptContext.storePath,
              expectedSession: current,
              assertCurrent: () => params.signal?.throwIfAborted(),
            });
            try {
              return await stopSessionResetWork({
                cfg: params.cfg,
                sessionKey: candidate.sessionKey,
                agentId: attemptContext.agentId,
                storePath: attemptContext.storePath,
                assertCurrent: cleanup.assertCurrent,
                beforeKill: async () => {
                  assertOperatorAccessProgramAllowed(
                    params.operatorAuthority,
                    current.cyberAccessProgram,
                  );
                  return await applyParentStop();
                },
                onSaveWait,
              });
            } finally {
              cleanup.release();
            }
          };
        }
      },
      run: async () => {
        if (preparedOutcome) {
          return preparedOutcome;
        }
        const current = await runLockedAttempt();
        if (current.kind === "complete") {
          return current;
        }
        let cleanup: Awaited<ReturnType<typeof prepareSessionResetCleanupGuard>> | undefined;
        try {
          cleanup = await prepareSessionResetCleanupGuard({
            agentId: attemptContext.agentId,
            sessionKey: current.sessionKey,
            storePath: attemptContext.storePath,
            expectedSession: candidate,
            assertCurrent: () => params.signal?.throwIfAborted(),
          });
          cleanup.assertCurrent();
        } catch (error) {
          cleanup?.release();
          if (!(error instanceof SessionResetCleanupConflictError)) {
            throw error;
          }
          cleanup = undefined;
        }
        if (!cleanup) {
          return current;
        }
        try {
          await resetRegisteredAgentHarnessSessions({
            agentId: attemptContext.agentId,
            sessionId: current.sessionId,
            sessionKey: current.sessionKey,
            sessionFile: current.sessionKey,
            reason: current.endReason,
          });
          cleanup.assertCurrent();
          return await runLockedAttempt(current);
        } finally {
          cleanup.release();
        }
      },
    });
  }
  return rollover.result;
}

async function initSessionStateAttemptLocked(
  params: InitSessionStateParams,
  attemptContext: InitSessionStateAttemptContext,
  lifecycleMutationIdentity: InitSessionLifecycleMutation | undefined,
): Promise<InitSessionStateAttemptOutcome> {
  const { ctx, cfg, commandAuthorized } = params;
  const {
    agentId,
    conversationBindingContext,
    isSystemEvent,
    retargetedSession,
    sessionKey,
    sessionCtxForState,
    storePath,
  } = attemptContext;
  const sessionTarget = { agentId, sessionKey, storePath };
  const sessionCfg = cfg.session;
  const maintenanceConfig = resolveMaintenanceConfigFromInput(sessionCfg?.maintenance);
  const mainKey = normalizeMainKey(sessionCfg?.mainKey);
  const groupResolution = resolveGroupSessionKey(sessionCtxForState) ?? undefined;
  const sessionScope = sessionCfg?.scope ?? "per-sender";
  const ingressTimingEnabled = isDiagnosticFlagEnabled("ingress.timing", cfg);

  const normalizedChatType = normalizeChatType(ctx.ChatType);
  const isGroup =
    normalizedChatType != null && normalizedChatType !== "direct" ? true : Boolean(groupResolution);
  const { resetAuthorized, resetCommand } = await resolveAuthorizedSessionResetCommand({
    ctx,
    cfg,
    agentId,
    isGroup,
    commandAuthorized,
  });
  const boundAcpSessionForCommandReset = await resolveBoundAcpSessionForCommandReset({
    cfg,
    ctx: sessionCtxForState,
    bindingContext: conversationBindingContext,
  });
  const shouldDeferResetToBoundAcpCommand =
    Boolean(boundAcpSessionForCommandReset) &&
    resetCommand.matchedResetTriggerLower !== undefined &&
    DEFAULT_RESET_TRIGGERS.some(
      (defaultTrigger) =>
        normalizeOptionalLowercaseString(defaultTrigger) === resetCommand.matchedResetTriggerLower,
    );
  const matchedResetTriggerLower = shouldDeferResetToBoundAcpCommand
    ? undefined
    : resetCommand.matchedResetTriggerLower;
  const { softResetMatched, triggerBodyNormalized } = resetCommand;
  const resetTriggered = matchedResetTriggerLower !== undefined;
  const bodyStripped = resetTriggered ? (resetCommand.payload ?? "") : undefined;

  const softResetAllowed =
    softResetMatched &&
    resetAuthorized &&
    !isAcpSessionKey(
      (await resolveEffectiveResetTargetSessionKey({
        cfg,
        ...conversationBindingContext,
        commandTargetSessionKey: resolveCommandTurnTargetSessionKey(sessionCtxForState),
        activeSessionKey: sessionKey,
        allowNonAcpBindingSessionKey: false,
        skipConfiguredFallbackWhenActiveSessionNonAcp: false,
      })) ?? "",
    );

  params.signal?.throwIfAborted();
  const sessionStoreLoadStartMs = ingressTimingEnabled ? Date.now() : 0;
  const mainSessionKey = buildAgentMainSessionKey({ agentId, mainKey });
  const relatedSessionKeys = [
    mainSessionKey,
    ctx.ParentSessionKey,
    ctx.ModelParentSessionKey,
    ctx.CommandTargetSessionKey,
    resolveSessionParentSessionKey(sessionKey),
  ].filter((key): key is string => typeof key === "string");
  const initializationSnapshot = await measureDiagnosticsTimelineSpan(
    "reply.session.snapshot",
    () =>
      loadReplySessionInitializationForAttempt(
        { ...sessionTarget, relatedSessionKeys },
        params,
        attemptContext,
        mainSessionKey,
      ),
  );
  if (ingressTimingEnabled) {
    log.info(
      `session-init store-load agent=${agentId} session=${sessionCtxForState.SessionKey ?? "(no-session)"} ` +
        `elapsedMs=${Date.now() - sessionStoreLoadStartMs} path=${storePath}`,
    );
  }
  const retiredLegacyMainDelivery = maybeRetireLegacyMainDeliveryRoute({
    sessionCfg,
    sessionKey,
    legacyMain: initializationSnapshot.readEntry(mainSessionKey),
    agentId,
    mainKey,
    isGroup,
    inputDeliveryKey: attemptContext.inputDeliveryKey,
  });
  const entry = initializationSnapshot.currentEntry;
  const creationSandbox =
    !entry && params.operatorAuthority?.rolePolicy?.sandboxRequired ? "required" : undefined;
  admitOperatorSessionTarget(params.operatorAuthority, {
    agentId,
    sessionKey,
    entry,
    sandbox: entry?.sandbox ?? creationSandbox,
    creationSandbox: ctx.SessionCreation?.sandbox,
  });
  const parentSessionKey = normalizeOptionalString(ctx.ParentSessionKey);
  assertReplySessionInitializationAllowed(sessionKey, entry, params, resetTriggered);
  const lockedModelSelection = isModelSelectionLocked(entry);
  if (resetTriggered && lockedModelSelection) {
    throw new ModelSelectionLockedError(MODEL_SELECTION_LOCKED_RESET_MESSAGE);
  }
  const now = Date.now();
  const isThread = resolveThreadFlag({
    sessionKey,
    messageThreadId: ctx.MessageThreadId,
    threadLabel: ctx.ThreadLabel,
    threadStarterBody: ctx.ThreadStarterBody,
    parentSessionKey: ctx.ParentSessionKey,
  });
  const resetType = resolveSessionResetType({ sessionKey, isGroup, isThread });
  const channelReset = resolveChannelResetConfig({
    sessionCfg,
    channel:
      groupResolution?.channel ??
      (ctx.OriginatingChannel as string | undefined) ??
      ctx.Surface ??
      ctx.Provider,
  });
  const resetPolicy = resolveSessionResetPolicy({
    sessionCfg,
    resetType,
    resetOverride: channelReset,
  });
  const canReuseExistingEntry =
    Boolean(entry?.sessionId) &&
    typeof entry?.updatedAt === "number" &&
    Number.isFinite(entry.updatedAt);
  const expectedExistingSessionId = retargetedSession
    ? undefined
    : params.expectedExistingSessionId?.trim() || undefined;
  if (expectedExistingSessionId && entry?.sessionId !== expectedExistingSessionId) {
    throw new Error(`session rebound for sessionKey: ${sessionKey}`);
  }
  const pinExpectedExistingSession =
    params.pinExpectedExistingSession === true && expectedExistingSessionId !== undefined;
  const requestedSessionId = params.requestedSessionId?.trim() || undefined;
  const reconnectResumeRequested =
    params.resumeRequestedSession === true &&
    requestedSessionId !== undefined &&
    entry?.sessionId === requestedSessionId;
  const skipImplicitExpiry =
    lockedModelSelection || (hasProviderOwnedSession(entry) && resetPolicy.configured !== true);
  const lifecycleTimestamps =
    initializationSnapshot.lifecycleTimestamps ??
    (await resolveSessionLifecycleTimestampsAsync({
      entry,
      ...sessionTarget,
      signal: params.signal,
    }));
  const entryFreshness = resolveReplySessionFreshness({
    entry,
    skipImplicitExpiry,
    lifecycleTimestamps,
    now,
    resetPolicy,
  });
  const terminalMainTranscriptNewerThanRegistry =
    !isSystemEvent &&
    (await hasTerminalMainSessionTranscriptNewerThanRegistryAsync({
      entry,
      sessionScope,
      ...sessionTarget,
      mainKey,
      signal: params.signal,
    }));
  const recoverTerminalVisibleEntry =
    canReuseExistingEntry &&
    !isSystemEvent &&
    !resetTriggered &&
    (entryFreshness?.fresh ?? false) &&
    isRecoverableTerminalSessionStatus(entry?.status);
  const freshEntry =
    ((lockedModelSelection || isSystemEvent) && canReuseExistingEntry) ||
    ((((pinExpectedExistingSession || reconnectResumeRequested || softResetAllowed) &&
      canReuseExistingEntry) ||
      (entryFreshness?.fresh ?? false)) &&
      !terminalMainTranscriptNewerThanRegistry);
  const deferImplicitRollover = shouldDeferImplicitReset(
    captureSessionTarget({ storeScope: storePath, sessionKey, agentId }),
    !resetTriggered && !freshEntry && canReuseExistingEntry && entryFreshness?.fresh === false
      ? entry?.sessionId
      : undefined,
  );
  const effectiveFreshEntry = deferImplicitRollover || freshEntry;
  const retainPendingResetMarker = deferImplicitRollover && entry?.updatedAt === 0;
  const previousSessionEntry =
    (resetTriggered || !effectiveFreshEntry) && entry ? { ...entry } : undefined;
  const previousSessionEndReason = resetTriggered
    ? resolveExplicitSessionEndReason(matchedResetTriggerLower)
    : entryFreshness?.staleReason;
  const lifecycleMutationMatches = Boolean(
    previousSessionEntry &&
    lifecycleMutationIdentity?.sessionKey === sessionKey &&
    lifecycleMutationIdentity.sessionId === previousSessionEntry.sessionId &&
    lifecycleMutationIdentity.lifecycleRevision === previousSessionEntry.lifecycleRevision,
  );
  if (previousSessionEntry && !lifecycleMutationMatches) {
    assertOperatorAccessProgramAllowed(
      params.operatorAuthority,
      previousSessionEntry.cyberAccessProgram,
    );
    return {
      kind: "lifecycle-mutation",
      sessionId: previousSessionEntry.sessionId,
      sessionKey,
      lifecycleRevision: previousSessionEntry.lifecycleRevision,
      resetTriggered,
      endReason: previousSessionEndReason ?? "unknown",
      cyberAccessProgram: previousSessionEntry.cyberAccessProgram,
    };
  }
  const recoveredTerminalEntry =
    entry && recoverTerminalVisibleEntry
      ? recoverTerminalSessionEntryForVisibleTurn(entry)
      : undefined;
  const baseEntry =
    !resetTriggered && effectiveFreshEntry && canReuseExistingEntry
      ? (recoveredTerminalEntry ?? entry)
      : undefined;
  const isNewSession = !baseEntry;
  const systemSent = baseEntry?.systemSent ?? false;
  const abortedLastRun = baseEntry?.abortedLastRun ?? false;
  const retainedTranscript = baseEntry ?? (isAcpSessionKey(sessionKey) ? undefined : entry);
  let sessionId = retainedTranscript?.sessionId ?? crypto.randomUUID();
  const preservedState: Partial<SessionEntry> | undefined = baseEntry
    ? selectSessionModelOverride(baseEntry)
    : entry
      ? resolveReplySessionRolloverState(entry, sessionKey)
      : undefined;
  if (isNewSession && !resetTriggered && entry && preservedState) {
    if (entry.repositoryWorkspaceId) {
      preservedState.repositoryWorkspaceId = entry.repositoryWorkspaceId;
    }
  }

  const usageFamilyKey = previousSessionEntry
    ? (previousSessionEntry.usageFamilyKey ?? sessionKey)
    : baseEntry?.usageFamilyKey;
  const usageFamilySessionIds = previousSessionEntry
    ? Array.from(
        new Set([
          ...(previousSessionEntry.usageFamilySessionIds ?? []),
          previousSessionEntry.sessionId,
          sessionId,
        ]),
      )
    : baseEntry?.usageFamilySessionIds;
  const originatingChannelRaw = ctx.OriginatingChannel as string | undefined;
  const isInterSession = isInterSessionInputProvenance(ctx.InputProvenance);
  const pinnedMainDmRoute = params.pinnedMainDmRouteSessionKey === sessionKey;
  const storedRoute = isNewSession && !isSystemEvent ? sessionDeliveryRoute(entry) : undefined;
  const requestsStoredRoute =
    storedRoute &&
    isInternalMessageChannel(ctx.Provider) &&
    matchesStoredDeliveryRoute(storedRoute, { cfg, ctx });
  const retainedExternalEntry =
    storedRoute?.target?.to &&
    storedRoute.target.to !== sessionKey &&
    (isInternalMessageChannel(originatingChannelRaw ?? ctx.Provider) || requestsStoredRoute)
      ? entry
      : undefined;
  const preserveRoute = pinnedMainDmRoute || Boolean(retainedExternalEntry);
  const keepDeliveryRoute = isSystemEvent || preserveRoute;
  const deliverySource = preserveRoute ? (baseEntry ?? entry) : baseEntry;
  let deliveryContext = deliveryContextFromSession(deliverySource);
  let baseDeliveryOrigin = sessionDeliveryOrigin(deliverySource);
  let deliveryRoute = keepDeliveryRoute ? sessionDeliveryRoute(deliverySource) : undefined;
  const internalThread =
    retainedExternalEntry && isInternalMessageChannel(originatingChannelRaw ?? ctx.Provider)
      ? (ctx.MessageThreadId ?? ctx.TransportThreadId)
      : undefined;
  if (
    deliveryRoute &&
    internalThread != null &&
    stringifyRouteThreadId(internalThread) !== stringifyRouteThreadId(deliveryRoute.thread?.id)
  ) {
    deliveryRoute = { ...deliveryRoute, thread: { id: internalThread, source: "explicit" } };
    baseDeliveryOrigin = { ...baseDeliveryOrigin, threadId: internalThread };
  }
  if (!keepDeliveryRoute) {
    const { channel, to } = resolveSessionDeliveryRoute({
      originatingChannelRaw,
      originatingToRaw: ctx.OriginatingTo,
      toRaw: ctx.To,
      persistedLastTo: deliveryContext?.to,
      persistedLastChannel: deliveryContext?.channel,
      sessionKey,
      isInterSession,
    });
    const preservePersistedThread = isThread || isInternalMessageChannel(originatingChannelRaw);
    deliveryContext = {
      channel,
      to,
      accountId: resolveSessionDefaultAccountId({
        cfg,
        channelRaw: channel,
        accountIdRaw: ctx.AccountId,
        persistedLastAccountId: deliveryContext?.accountId,
      }),
      threadId:
        ctx.MessageThreadId ??
        ctx.TransportThreadId ??
        (preservePersistedThread ? deliveryContext?.threadId : undefined),
    };
    if (
      storedRoute &&
      channel &&
      to &&
      ctx.ExplicitDeliverRoute &&
      isInternalMessageChannel(ctx.Provider) &&
      channel === storedRoute.channel &&
      to === storedRoute.target?.to &&
      deliveryContext.accountId === storedRoute.accountId &&
      deliveryContext.threadId != null
    ) {
      const threadId = resolveRolloverThread(channel, deliveryContext.threadId);
      const plugin = getChannelPlugin(channel);
      const scopedTo = plugin?.threading?.resolveCurrentChannelId?.({ to, threadId });
      const encoded =
        scopedTo && scopedTo !== to
          ? plugin?.messaging?.resolveDeliveryTarget?.({ conversationId: scopedTo })
          : undefined;
      deliveryRoute = normalizeChannelRouteRef({
        ...deliveryContext,
        to: encoded?.threadId === stringifyRouteThreadId(threadId) ? (scopedTo ?? to) : to,
        threadId,
        threadSource: "explicit",
      });
    }
  }
  const delivery =
    isSystemEvent && !isThread
      ? withoutThreadDelivery(baseEntry)
      : normalizeSessionDeliveryState({
          route: deliveryRoute,
          context: deliveryContext,
          origin: baseDeliveryOrigin,
        });
  const creationStamp =
    !entry && ctx.SessionCreation ? buildNewSessionCreationFields(ctx.SessionCreation) : undefined;
  const recordedActivity =
    !isNewSession &&
    params.recordedSessionActivity?.sessionId === sessionId &&
    params.recordedSessionActivity.sessionKey === sessionKey
      ? params.recordedSessionActivity
      : undefined;
  const preserveAutomationActivity = isCronExecutionInputProvenance(ctx.InputProvenance);
  let sessionEntry: SessionEntry = {
    ...baseEntry,
    ...preservedState,
    ...(retainedExternalEntry && {
      chatType: retainedExternalEntry.chatType,
      groupId: retainedExternalEntry.groupId,
      subject: retainedExternalEntry.subject,
      groupChannel: retainedExternalEntry.groupChannel,
      space: retainedExternalEntry.space,
    }),
    ...creationStamp,
    ...(creationSandbox ? { sandbox: creationSandbox } : {}),
    sessionId,
    previousSessionId: retainedTranscript?.previousSessionId,
    lifecycleRevision: isNewSession ? crypto.randomUUID() : baseEntry?.lifecycleRevision,
    updatedAt: retainPendingResetMarker
      ? 0
      : recordedActivity
        ? (baseEntry?.updatedAt ?? recordedActivity.at)
        : preserveAutomationActivity && baseEntry
          ? baseEntry.updatedAt
          : Date.now(),
    sessionStartedAt: isNewSession
      ? now
      : (baseEntry?.sessionStartedAt ?? lifecycleTimestamps.sessionStartedAt),
    ...(!isSystemEvent && {
      lastInteractionAt: Math.max(baseEntry?.lastInteractionAt ?? 0, recordedActivity?.at ?? now),
      lastActivityAt: Math.max(baseEntry?.lastActivityAt ?? 0, recordedActivity?.at ?? now),
    }),
    agentStatus: isSystemEvent ? baseEntry?.agentStatus : undefined,
    pinnedAt: entry?.pinnedAt,
    snoozedUntil: isSystemEvent ? entry?.snoozedUntil : undefined,
    snoozedAt: isSystemEvent ? entry?.snoozedAt : undefined,
    systemSent,
    abortedLastRun: recoveredTerminalEntry ? recoveredTerminalEntry.abortedLastRun : abortedLastRun,
    usageFamilyKey,
    usageFamilySessionIds,
    delivery,
    groupActivation: entry?.groupActivation,
    groupActivationNeedsSystemIntro: entry?.groupActivationNeedsSystemIntro,
  };
  const metaPatch = deriveSessionMetaPatch({
    ctx: sessionCtxForState,
    sessionKey,
    existing: sessionEntry,
    groupResolution,
    skipSystemEventOrigin: isSystemEvent,
    keepDeliveryRoute: preserveRoute,
  });
  if (metaPatch) {
    sessionEntry = { ...sessionEntry, ...metaPatch };
  }
  sessionEntry.chatType ||= "direct";
  const threadLabel = normalizeOptionalString(ctx.ThreadLabel);
  if (threadLabel && !sessionEntry.displayName) {
    sessionEntry.displayName = threadLabel;
  }
  const alreadyForked = sessionEntryForkedFromParent(sessionEntry);
  if (params.signal?.aborted === true) {
    throw new Error("reply session initialization aborted");
  }
  if (isNewSession) {
    sessionEntry.compactionCount = 0;
    sessionEntry.memoryFlush = undefined;
    sessionEntry.modelProvider = undefined;
    sessionEntry.model = undefined;
    sessionEntry.fallbackNotice = undefined;
    sessionEntry.systemPromptReport = undefined;
    sessionEntry.startedAt = undefined;
    sessionEntry.endedAt = undefined;
    sessionEntry.runtimeMs = undefined;
    sessionEntry.status = undefined;
    sessionEntry.totalTokens = 0;
    sessionEntry.totalTokensFresh = true;
    sessionEntry.totalTokensVersion = SESSION_TOTAL_TOKENS_VERSION;
    Object.assign(sessionEntry, SESSION_RUN_USAGE_CLEAR_PATCH);
    sessionEntry.contextTokens = undefined;
    sessionEntry.contextTokensSource = undefined;
    sessionEntry.contextBudgetStatus = undefined;
    sessionEntry.goal = undefined;
    sessionEntry.skillsSnapshot = undefined;
  }
  const resetBoundary = previousSessionEntry
    ? createReplySessionResetBoundary({
        cwd: resolveAgentWorkspaceDir(cfg, agentId),
        explicitReason: resolveExplicitSessionEndReason(matchedResetTriggerLower),
        previousReason: previousSessionEndReason,
        resetTriggered,
      })
    : undefined;
  let previousSessionMemory: SessionMemoryTranscript | undefined;
  let previousSessionResetMessages: unknown[] | undefined;
  const prepareParentFork = parentSessionKey && parentSessionKey !== sessionKey && !alreadyForked;
  const routeContext =
    !isSystemEvent &&
    sessionCtxForState.InboundAccessAuthorized === true &&
    sessionCtxForState.ConversationRouteContextObserved === true
      ? (conversationRouteContextFromMsgContext(sessionCtxForState) ?? null)
      : undefined;
  let bindSessionCreation = params.bindSessionCreation;
  if (entry && bindSessionCreation && params.adoptConcurrentSessionCreation) {
    await params.adoptConcurrentSessionCreation();
    bindSessionCreation = undefined;
  }
  const committed = await measureDiagnosticsTimelineSpan("reply.session.commit", () => {
    if (
      entry &&
      recordedActivity &&
      !previousSessionEntry &&
      !prepareParentFork &&
      !retiredLegacyMainDelivery &&
      !bindSessionCreation &&
      routeContext === undefined &&
      !conversationIdentityFromSessionEntry(sessionEntry) &&
      // SAFETY: sessionEntry is assembled solely from SessionEntry fields.
      (Object.keys(sessionEntry) as Array<keyof SessionEntry>).every((key) =>
        isDeepStrictEqual(sessionEntry[key], entry[key]),
      )
    ) {
      const sessionStoreView: Record<string, SessionEntry> = {};
      for (const key of new Set([sessionKey, ...relatedSessionKeys, entry.parentSessionKey])) {
        if (!key) {
          continue;
        }
        const relatedEntry = initializationSnapshot.readEntry(key);
        if (relatedEntry) {
          sessionStoreView[normalizeStoreSessionKey(key)] = relatedEntry;
        }
      }
      return { ok: true as const, sessionEntry: entry, sessionStoreView };
    }
    return commitReplySessionInitialization({
      bindCreation: bindSessionCreation,
      onCreated: params.onSessionCreated,
      ...sessionTarget,
      commitGuard: () => {
        params.signal?.throwIfAborted();
        assertOperatorAccessProgramAllowed(
          params.operatorAuthority,
          sessionEntry.cyberAccessProgram,
        );
        if (!entry) {
          assertPreparedSkillLibrarySelection(ctx.SessionCreation?.skillLibrarySelections);
        }
      },
      activeSessionKey: sessionKey,
      expectedRevision: initializationSnapshot.revision,
      relatedSessionKeys,
      maintenanceConfig,
      prepareSessionEntry: prepareParentFork
        ? async ({ readEntry, sessionEntry: entryToCommit }) => {
            if (params.signal?.aborted === true) {
              throw new Error("reply session initialization aborted");
            }
            return await prepareReplySessionParentFork({
              ...sessionTarget,
              alreadyForked,
              config: cfg,
              parentSessionKey,
              readEntry,
              sessionEntry: entryToCommit,
              warn: (message) => log.warn(message),
            });
          }
        : undefined,
      ...(resetBoundary ? { resetBoundary } : {}),
      beforeEntryMutation: async ({ currentEntry, sessionEntry: entryToCommit }) => {
        if (params.signal?.aborted === true) {
          throw new Error("reply session initialization aborted");
        }
        if (!previousSessionEntry || !currentEntry) {
          return;
        }
        const memoryEvent = resetTriggered ? "command" : "session";
        const memoryAction = resetTriggered ? (previousSessionEndReason ?? "new") : "auto-reset";
        if (hasInternalHookListeners(memoryEvent, memoryAction)) {
          previousSessionMemory = await captureSessionMemoryTranscript(
            {
              ...sessionTarget,
              sessionId: currentEntry.sessionId,
            },
            cfg,
          );
        }
        if (resetTriggered && getGlobalHookRunner()?.hasHooks("before_reset")) {
          previousSessionResetMessages = await readBeforeResetMessages({
            ...sessionTarget,
            sessionId: currentEntry.sessionId,
          });
        }
        if (resetBoundary) {
          clearAllCliSessions(entryToCommit);
          entryToCommit.agentHarnessId = undefined;
        }
      },
      previousEntry: previousSessionEntry,
      ...(routeContext !== undefined ? { routeContext } : {}),
      retiredEntry: retiredLegacyMainDelivery,
      sessionEntry,
      snapshotEntry: initializationSnapshot.currentEntry,
    });
  });
  if (!committed.ok) {
    throw new ReplySessionInitConflictError(sessionKey);
  }
  await acknowledgeCommittedReplyInitialization(
    params,
    sessionTarget,
    { previous: entry, current: committed.sessionEntry },
    !isSystemEvent && !isInterSession,
  );
  clearCommittedSessionResetRuntimeState({
    ...sessionTarget,
    previousSessionEntry,
    signal: params.signal,
    onError: (error) =>
      log.warn(`failed to clear reset runtime state for session ${sessionKey}: ${String(error)}`),
  });
  sessionEntry = committed.sessionEntry;
  sessionId = sessionEntry.sessionId;
  const createdByAdmission =
    pinExpectedExistingSession &&
    params.newlyCreatedSessionId === sessionId &&
    !previousSessionEntry;
  const isFirstSessionTurn = isNewSession || createdByAdmission;
  if (!isSystemEvent && !isInterSession) {
    recordAcceptedSessionParticipantInput(ctx, {
      ...sessionTarget,
      onError: (error) => log.warn("failed to record session participant", { error }),
    });
  }
  if (!entry) {
    await recordSessionCreated(cfg, { sessionKey, agentId, entry: sessionEntry });
  }
  await registerMainSessionGroupWatch({
    sessionKey,
    agentId,
    entry: sessionEntry,
    mainKey,
    isSystemEvent,
    inputProvenance: ctx.InputProvenance,
    signal: params.signal,
  });
  params.signal?.throwIfAborted();
  const sessionStore = committed.sessionStoreView;
  const sessionEntryHandle = createReplySessionEntryHandle({
    sessionEntry,
    sessionKey,
    sessionStore,
  });
  const runtimePolicySessionKey =
    resolveRuntimePolicySessionKey({ agentId, cfg, ctx: sessionCtxForState, sessionKey }) ??
    sessionKey;
  if (previousSessionEntry?.sessionId) {
    emitSessionAutoResetHook({
      ...sessionTarget,
      cfg,
      sessionId: previousSessionEntry.sessionId,
      reason: previousSessionEndReason,
      nextSessionId: sessionId,
      nextSessionKey: sessionKey,
      workspaceDir: previousSessionEntry.spawnedWorkspaceDir,
      previousSessionMemory,
    });
    await retireSessionMcpRuntime({
      sessionId: previousSessionEntry.sessionId,
      reason: "reply-session-rollover",
      onError: (error, sessionIdLocal) => {
        log.warn(`failed to dispose bundle MCP runtime for session ${sessionIdLocal}`, {
          error: String(error),
        });
      },
    });
    void runWithGatewayIndependentRootWorkContinuation(async () => {
      await cleanupBrowserSessionsForLifecycleEnd({
        cfg,
        sessionKeys: [previousSessionEntry.sessionId, sessionKey, runtimePolicySessionKey].map(
          (requestKey) => toAgentStoreSessionKey({ agentId, requestKey }),
        ),
        onWarn: (message) => log.warn(message),
        onError: (error) => log.warn(`browser tab cleanup failed: ${String(error)}`),
      });
    }, "session:browser-cleanup").catch((error: unknown) => {
      log.warn(`browser tab cleanup admission failed: ${String(error)}`);
    });
  }

  const sessionCtx: TemplateContext = {
    ...sessionCtxForState,
    agentText: normalizeInboundTextNewlines(bodyStripped ?? sessionCtxForState.agentText),
    BodyStripped: normalizeInboundTextNewlines(bodyStripped ?? sessionCtxForState.agentText),
    SessionId: sessionId,
    IsNewSession: isFirstSessionTurn ? "true" : "false",
  };

  const hookRunner = getGlobalHookRunner();
  if (hookRunner && isFirstSessionTurn) {
    if (previousSessionEntry?.sessionId) {
      forgetActiveSessionForShutdown(previousSessionEntry.sessionId);
      if (hookRunner.hasHooks("session_end")) {
        emitReplySessionEndHook({
          ...sessionTarget,
          hookRunner,
          sessionId: previousSessionEntry.sessionId,
          reason: previousSessionEndReason,
          nextSessionId: sessionId,
          resetBoundaryId: resetBoundary?.boundaryId,
        });
      }
    }

    if (sessionId) {
      noteActiveSessionForShutdown({
        ...sessionTarget,
        sessionId,
        sessionFile: sessionKey,
      });
    }
    if (hookRunner.hasHooks("session_start")) {
      emitReplySessionStartHook(hookRunner, {
        sessionId,
        sessionKey,
        agentId,
        resumedFrom: previousSessionEntry?.sessionId,
      });
    }
  }

  return {
    kind: "complete",
    result: {
      sessionCtx,
      sessionEntry,
      sessionEntryHandle,
      previousSessionEntry,
      sessionStore,
      previousSessionMemory,
      previousSessionResetMessages,
      sessionKey,
      runtimePolicySessionKey,
      sessionId,
      isNewSession: isFirstSessionTurn,
      resetTriggered,
      systemSent,
      abortedLastRun,
      storePath,
      sessionScope,
      groupResolution,
      isGroup,
      bodyStripped,
      triggerBodyNormalized,
    },
  };
}
