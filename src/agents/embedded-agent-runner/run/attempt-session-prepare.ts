import { isOpenAIResponsesApi } from "@openclaw/ai/transports";
import { getOwnedSessionTranscriptReader } from "../../../config/sessions/transcript-write-context.js";
import { OPENCLAW_EMBEDDED_CONTEXT_ENGINE_HOST } from "../../../context-engine/host-compat.js";
import type { ContextEngine } from "../../../context-engine/types.js";
import { registerTurnObject } from "../../../infra/turn-object-census.js";
import { toolRepeatDiagnostics } from "../../../logging/diagnostic-tool-loop.js";
import { getGlobalHookRunner } from "../../../plugins/hook-runner-global.js";
import type { PluginMetadataSnapshot } from "../../../plugins/plugin-metadata-snapshot.types.js";
import {
  isProgressCardRefreshInputProvenance,
  normalizeInputProvenance,
  shouldPreserveUserFacingSessionStateForInputProvenance,
} from "../../../sessions/input-provenance.js";
import { trackSteeredRecording } from "../../../sessions/reply-operation-steered-input.js";
import {
  otherBackgroundRequests,
  backgroundRequestRunIds,
  getBackgroundSessionOwner,
} from "../../../sessions/session-controller.background.js";
import type { PersistedUserTurnMessage } from "../../../sessions/user-turn-input.types.js";
import { createPreparedEmbeddedAgentSettingsManager } from "../../agent-project-settings.js";
import { isAgentToolRepeatGuardEnabled } from "../../agent-scope.js";
import { sanitizeCompactionReplayMessages } from "../../compaction-replay.js";
import { resolveUserTimezone } from "../../date-time.js";
import { bootstrapHarnessContextEngine } from "../../harness/context-engine-lifecycle.js";
import { isLocalBaseUrl } from "../../model-catalog-route.js";
import { isOptionalTopLevelSettleWake } from "../../reply-completion.js";
import type { AgentMessage } from "../../runtime/index.js";
import { guardSessionManager } from "../../session-tool-result-guard-wrapper.js";
import type { AgentSession } from "../../sessions/agent-session.js";
import { DefaultResourceLoader } from "../../sessions/resource-loader.js";
import { createAgentSession, type CreateAgentSessionOptions } from "../../sessions/sdk.js";
import { withSessionManagerAppend } from "../../sessions/session-manager-append-admission.js";
import { isOutOfTurnHistoryEntry } from "../../sessions/session-manager-codec.js";
import { sessionManagerOpenTranscriptCohort } from "../../sessions/session-manager-core.js";
import { sessionManagerReadInitialContext } from "../../sessions/session-manager-current-turn.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { runContextEngineMaintenance } from "../context-engine-maintenance.js";
import { buildEmbeddedExtensionFactories } from "../extensions.js";
import { log } from "../logger.js";
import { projectCompletedProjectMoves } from "../project-move-replay.js";
import { prepareEmbeddedAttemptClientTools } from "./attempt-client-tools.js";
import { createAttemptCompactionThinkingResolver } from "./attempt-compaction-thinking.js";
import { createAttemptDeferredToolResolver } from "./attempt-deferred-tool-resolver.js";
import { contentMatchesTimestampOverride, findActiveUserMessageIndex } from "./attempt-history.js";
import { createLlmBoundaryMessageNormalizer } from "./attempt-llm-boundary.js";
import type { LlmBoundaryOptions } from "./attempt-llm-boundary.types.js";
import {
  replayTrailingEntriesForOrphanRepair,
  resolveOrphanRepairPlan,
} from "./attempt-orphan-repair.js";
import {
  installAttemptPermissionPrompt,
  type SystemPromptUpdatePreparation,
} from "./attempt-permission-prompt.js";
import { buildAfterTurnRuntimeContext } from "./attempt-prompt-helpers.js";
import type {
  EmbeddedAttemptSessionBoundaryInput,
  EmbeddedAttemptSessionPreparationInput,
} from "./attempt-session-prepare-input.js";
import { openSessionAfterProjectionRecovery } from "./attempt-session-projection-recovery.js";
import { resolveExistingAttemptTranscriptState } from "./attempt-transcript-helpers.js";
import type { EmbeddedAttemptTranscriptLifecycle } from "./attempt-transcript-lifecycle.js";
import { createUserTranscriptContextRegistry } from "./attempt-user-transcript-context-registry.js";
import type { EmbeddedRunAttemptInternalParams } from "./internal-params.js";
import {
  installMessageToolTerminalHook,
  installSwarmCollectorTerminalHook,
} from "./message-tool-terminal.js";
import {
  type InitialUserTurnReplayPreparation,
  prepareInitialPersistedUserTurnCohort,
  prepareForeignPendingUserTurns,
  preparePersistedCurrentUserTurn,
  reconcilePrePersistedCurrentUserTurn,
} from "./pre-persisted-user-turn.js";
import { buildRuntimeContextCustomMessage } from "./runtime-context-prompt.js";
import { resolveSessionBoundaryPromptCacheKey } from "./session-boundary-prompt-cache-key.js";
import { resolveEmbeddedSessionContextLimits } from "./session-context-limits.js";

export async function prepareEmbeddedAttemptAgentSession(input: {
  attempt: EmbeddedRunAttemptInternalParams;
  activeContextEngineInfo?: ContextEngine["info"];
  agentCoreThinkingLevel: CreateAgentSessionOptions["thinkingLevel"];
  agentDir: string;
  callableToolNames: ReadonlySet<string>;
  clientToolPreparation: Omit<Parameters<typeof prepareEmbeddedAttemptClientTools>[0], "attempt">;
  effectiveCwd: string;
  effectiveWorkspace: string;
  getCurrentAttemptPluginMetadataSnapshot: () => PluginMetadataSnapshot | undefined;
  initialSystemPrompt: string;
  preserveSignedThinkingBeforeCompaction?: boolean;
  markStage: (stage: string) => void;
  onSessionCreated: (session: AgentSession) => void;
  onSystemPromptChanged: (systemPrompt: string) => void;
  runAbortSignal: AbortSignal;
  sessionAgentId: string;
  transcriptLifecycle: EmbeddedAttemptTranscriptLifecycle;
  sessionManager: ReturnType<typeof guardSessionManager>;
  prepareInitialUserTurnReplay?: InitialUserTurnReplayPreparation;
  prepareSystemPromptUpdate?: SystemPromptUpdatePreparation;
}) {
  const { attempt, prepareSystemPromptUpdate, clientToolPreparation: clientTools } = input;
  const settingsManager = createPreparedEmbeddedAgentSettingsManager({
    agentId: input.sessionAgentId,
    sessionId: attempt.sessionId,
    cwd: input.effectiveCwd,
    agentDir: input.agentDir,
    cfg: attempt.config,
    pluginMetadataSnapshot: input.getCurrentAttemptPluginMetadataSnapshot(),
    contextTokenBudget: attempt.contextTokenBudget,
  });
  const compactionEnabled =
    !attempt.compactionForbidden &&
    attempt.operation !== "settled-tool-finalization" &&
    settingsManager.getCompactionEnabled();

  const resourceLoader = new DefaultResourceLoader({
    cwd: input.effectiveCwd,
    agentDir: input.agentDir,
    extensionFactories: buildEmbeddedExtensionFactories({
      sessionManager: input.sessionManager,
      agentId: input.sessionAgentId,
      sessionId: attempt.sessionId,
      sessionKey: attempt.sessionKey ?? attempt.sandboxSessionKey,
      runId: attempt.runId,
      formatScribeReport:
        attempt.completionCheck?.memoryScribe?.formatReport ??
        (attempt.toolBindings?.knowledge_scribe === "conversations"
          ? (text) => attempt.completionCheck?.conversationScribe?.formatReport(text)
          : undefined),
    }),
  });
  await resourceLoader.reload();
  input.markStage("session-resource-loader");

  const hookRunner = getGlobalHookRunner();
  const preparedClientTools = prepareEmbeddedAttemptClientTools({
    attempt,
    ...clientTools,
  });
  const { allCustomTools, sessionToolAllowlist, ...clientToolRuntime } = preparedClientTools;
  const deferredToolInput = {
    attempt,
    clientTools,
    customTools: allCustomTools,
    runAbortSignal: input.runAbortSignal,
    sessionAgentId: input.sessionAgentId,
  };

  const { session: activeSession } = await createAgentSession({
    systemPrompt: input.initialSystemPrompt.trim(),
    initialHistoryGuard:
      compactionEnabled &&
      !input.activeContextEngineInfo?.ownsCompaction &&
      attempt.trigger !== "memory",
    cwd: input.effectiveCwd,
    modelRegistry: attempt.modelRegistry,
    model: attempt.model,
    thinkingLevel: input.agentCoreThinkingLevel,
    thinkingExplicit: attempt.thinkingExplicit,
    tools: sessionToolAllowlist,
    customTools: allCustomTools,
    sessionManager: input.sessionManager,
    settingsManager,
    resourceLoader,
    callableToolNames: input.callableToolNames,
    resolveDeferredTool: createAttemptDeferredToolResolver(deferredToolInput),
    withSessionWriteSettlement: (operation) =>
      input.transcriptLifecycle.withTranscriptWrite(operation),
    preserveSignedThinkingBeforeCompaction: input.preserveSignedThinkingBeforeCompaction,
    resolveCompactionThinkingLevel: createAttemptCompactionThinkingResolver(
      attempt,
      input.sessionAgentId,
    ),
    toolRepeatPolicy: {
      enabled: isAgentToolRepeatGuardEnabled(attempt.config, input.sessionAgentId),
      onVerdict: toolRepeatDiagnostics({ ...attempt, agentId: input.sessionAgentId }),
    },
  });
  input.onSessionCreated(activeSession);
  const setActiveSessionSystemPrompt = (nextSystemPrompt: string) => {
    input.onSystemPromptChanged(nextSystemPrompt);
    activeSession.setBaseSystemPrompt(nextSystemPrompt.trim());
    return nextSystemPrompt;
  };
  const setPermissionPromptPreparation = installAttemptPermissionPrompt({
    activeSession,
    attempt,
    runAbortSignal: input.runAbortSignal,
    setActiveSessionSystemPrompt,
    prepareInitialUserTurnReplay: input.prepareInitialUserTurnReplay,
    prepareSystemPromptUpdate,
  });
  input.onSystemPromptChanged(input.initialSystemPrompt);
  let didDeliverSourceReplyViaMessageTool = false;
  const markSourceReplyDelivered = () => {
    didDeliverSourceReplyViaMessageTool = true;
  };
  installMessageToolTerminalHook({
    agent: activeSession.agent,
    progressCardRefreshOperation: isProgressCardRefreshInputProvenance(attempt.inputProvenance)
      ? attempt.replyOperation
      : undefined,
    sourceReplyDeliveryMode: attempt.sourceReplyDeliveryMode,
    messageToolFinalByDefault: attempt.messageToolFinalByDefault,
    onDeliveredSourceReply: markSourceReplyDelivered,
    config: attempt.config,
    currentProvider: attempt.messageChannel ?? attempt.messageProvider,
    currentAccountId: attempt.agentAccountId,
    currentChannelId: attempt.currentChannelId,
    currentMessagingTarget: attempt.currentMessagingTarget,
    currentThreadId: attempt.currentThreadTs,
    currentMessageId: attempt.currentMessageId,
    replyToMode: attempt.replyToMode,
    hasRepliedRef: attempt.hasRepliedRef,
    sessionKey: attempt.sessionKey,
    isOptionalSettleWake: () => isOptionalTopLevelSettleWake(attempt),
  });
  if (attempt.swarmCollector) {
    installSwarmCollectorTerminalHook(activeSession.agent);
  }
  input.markStage("agent-session");

  return {
    activeSession,
    compactionEnabled,
    allCustomTools,
    ...clientToolRuntime,
    hasDeliveredSourceReply: () => didDeliverSourceReplyViaMessageTool,
    hookRunner,
    markSourceReplyDelivered,
    setActiveSessionSystemPrompt,
    settingsManager,
    refreshTools: () => {
      const currentPrompt = activeSession.agent.state.systemPrompt;
      preparedClientTools.refreshTools();
      activeSession.replaceCustomTools(allCustomTools, sessionToolAllowlist);
      setActiveSessionSystemPrompt(currentPrompt);
    },
    setPermissionPromptPreparation,
  };
}

type CurrentUserTimestampOverride = NonNullable<LlmBoundaryOptions["currentUserTimestampOverride"]>;

export async function prepareEmbeddedAttemptSessionBoundary(
  input: EmbeddedAttemptSessionBoundaryInput,
): Promise<{
  getUserTranscriptContexts?: () => LlmBoundaryOptions["userTranscriptContexts"];
  boundaryTimezone: string | undefined;
  includeBoundaryTimestamp: boolean;
  orphanRepair: ReturnType<typeof resolveOrphanRepairPlan>;
  setCurrentUserTimestampOverride: (override: CurrentUserTimestampOverride | undefined) => void;
}> {
  const { activeSession, attempt, isRawModelRun, recordPrepWait, sessionManager } = input;
  const preserveExactPrompt = isRawModelRun || attempt.operation === "settled-tool-finalization";
  const foreignStartedAt = Date.now();
  const peers = preserveExactPrompt
    ? []
    : Array.from(otherBackgroundRequests(attempt.replyOperation));
  const omittedRuns = [...new Set(peers.flatMap((peer) => peer.runIds))];
  const instruction =
    "These earlier requests were running in the background in this chat when the turn started. Refer to them when relevant. Do not repeat them. If the user asks to cancel one, suggest Stop beside that request if the button is available.";
  const requests = peers.length ? JSON.stringify(peers.map((peer) => peer.text)) : undefined;
  const running =
    requests &&
    buildRuntimeContextCustomMessage(instruction + "\n" + requests, [
      { kind: "runtime-instruction", text: instruction },
      { kind: "conversation-data", text: requests },
    ]);
  const moved = attempt.replyOperation && getBackgroundSessionOwner(attempt.replyOperation);
  attempt.promptHistoryBranch =
    moved?.backendRunId ?? (omittedRuns.length ? JSON.stringify(omittedRuns) : undefined);
  const reconcileForeign = preserveExactPrompt
    ? undefined
    : await prepareForeignPendingUserTurns(
        sessionManager,
        input.abortSignal,
        omittedRuns,
        moved && backgroundRequestRunIds(moved.operation),
      );
  if (!preserveExactPrompt) {
    recordPrepWait?.("stream-setup.foreign-pending-user-turns", foreignStartedAt);
  }
  if (isRawModelRun) {
    activeSession.agent.reset();
    input.setActiveSessionSystemPrompt("");
  }

  let repairedTarget: ReturnType<typeof sessionManager.getSessionTarget>;
  let foreignInputs: Awaited<ReturnType<NonNullable<typeof reconcileForeign>>>;
  let appendHeldAt: number | undefined;
  let orphanRepairStartedAt: number | undefined;
  const appendRequestedAt = Date.now();
  const orphanRepair = preserveExactPrompt
    ? undefined
    : await withSessionManagerAppend(sessionManager, async () => {
        appendHeldAt = Date.now();
        recordPrepWait?.("stream-setup.session-append-lock-wait", appendRequestedAt);
        input.abortSignal?.throwIfAborted();
        const target = sessionManager.getSessionTarget();
        const reader = target && getOwnedSessionTranscriptReader(target);
        reader?.assertCurrent();
        const currentUserTurnMessage = attempt.skipPreparedUserTurnMessage
          ? undefined
          : (attempt.userTurnTranscriptRecorder?.getPersistedMessage?.() ??
            input.preparedUserTurnMessage);
        const reconcileStartedAt = Date.now();
        foreignInputs = await reconcileForeign?.(
          activeSession,
          currentUserTurnMessage?.idempotencyKey,
        );
        if (reconcileForeign) {
          recordPrepWait?.("stream-setup.foreign-pending-user-turns-reconcile", reconcileStartedAt);
        }
        if (attempt.replayCurrentTranscript) {
          return undefined;
        }
        if (
          reader &&
          reconcilePrePersistedCurrentUserTurn({
            activeSession,
            currentUserTurnMessage,
            durableUserTurnMessage: undefined,
            userTurnAlreadyPersisted: attempt.userTurnTranscriptRecorder?.hasPersisted() === true,
          })
        ) {
          return undefined;
        }
        orphanRepairStartedAt = Date.now();
        await sessionManager.reloadPersistedTranscriptAsync(input.abortSignal);
        input.abortSignal?.throwIfAborted();
        const reconcileAfterReloadStartedAt = Date.now();
        foreignInputs = await reconcileForeign?.(
          activeSession,
          currentUserTurnMessage?.idempotencyKey,
        );
        if (reconcileForeign) {
          recordPrepWait?.(
            "stream-setup.foreign-pending-user-turns-reconcile-after-reload",
            reconcileAfterReloadStartedAt,
          );
        }
        const candidate = resolveOrphanRepairPlan({
          sessionManager,
          prompt: attempt.prompt,
          preserveLeaf: attempt.skipPreparedUserTurnMessage === true,
          currentTurnPersisted: attempt.userTurnTranscriptRecorder?.hasPersisted() === true,
          currentUserIdempotencyKey: currentUserTurnMessage?.idempotencyKey,
        });
        const reconciledCurrentUser = reconcilePrePersistedCurrentUserTurn({
          activeSession,
          currentUserTurnMessage,
          durableUserTurnMessage: candidate?.messageEntry.message,
          userTurnAlreadyPersisted: attempt.userTurnTranscriptRecorder?.hasPersisted() === true,
        });
        const orphanProvenance = normalizeInputProvenance(
          candidate?.messageEntry.message.provenance,
        );
        if (candidate && isOutOfTurnHistoryEntry(candidate.messageEntry)) {
          candidate.removeLeaf = false;
        }
        const isRestartInput =
          attempt.inputProvenance?.kind === "internal_system" &&
          attempt.inputProvenance.sourceTool === "restart";
        const preserveUnansweredUser =
          (isRestartInput ||
            shouldPreserveUserFacingSessionStateForInputProvenance(attempt.inputProvenance)) &&
          (!orphanProvenance || orphanProvenance.kind === "external_user");
        const resumeChildResult =
          isRestartInput &&
          orphanProvenance?.kind === "inter_session" &&
          orphanProvenance.sourceTool === "subagent_settle";
        const foreignOrphan =
          candidate &&
          foreignInputs?.ownsEntry(
            candidate.messageEntry.id,
            candidate.messageEntry.message.idempotencyKey,
          );
        // An internal continuation reads saved session mail in place; merging would repeat it.
        const savedMail =
          attempt.skipPreparedUserTurnMessage === true &&
          orphanProvenance?.sourceTool === "sessions_send";
        if (
          reconciledCurrentUser ||
          preserveUnansweredUser ||
          resumeChildResult ||
          foreignOrphan ||
          savedMail
        ) {
          return undefined;
        }
        if (candidate?.removeLeaf) {
          if (candidate.messageEntry.parentId) {
            await sessionManager.branchAsync(candidate.messageEntry.parentId);
          } else {
            await sessionManager.resetLeafAsync();
          }
          repairedTarget = sessionManager.getSessionTarget();
          if (repairedTarget) {
            await sessionManager.appendLeafControlAsync({
              targetId: sessionManager.getLeafId(),
              appendParentId: sessionManager.getAppendParentId(),
            });
          }
          await replayTrailingEntriesForOrphanRepair(sessionManager, candidate.trailingEntries);
        }
        return candidate;
      });
  if (appendHeldAt !== undefined) {
    recordPrepWait?.("stream-setup.session-append-lock-hold", appendHeldAt);
  }
  if (orphanRepair?.removeLeaf) {
    if (repairedTarget) {
      const { waitForSessionTranscriptProjection } =
        await import("../../../config/sessions/session-transcript-reconcile.js");
      await waitForSessionTranscriptProjection(repairedTarget, input.abortSignal);
      input.abortSignal?.throwIfAborted();
    }
    sessionManager.setNextUserMessagePersistence?.("normal");
    attempt.onUserMessagePersistenceInvalidated?.();
  }
  if (orphanRepair) {
    const repairedMessages = sanitizeCompactionReplayMessages(
      (await sessionManager[sessionManagerReadInitialContext]()).messages,
      { preserveSignedThinking: input.preserveSignedThinkingBeforeCompaction },
    );
    activeSession.agent.state.messages = orphanRepair.removeLeaf
      ? repairedMessages
      : repairedMessages.slice(0, -1);
  }
  if (orphanRepairStartedAt !== undefined) {
    recordPrepWait?.("stream-setup.orphan-repair", orphanRepairStartedAt);
  }

  const boundaryTimezone = preserveExactPrompt
    ? undefined
    : resolveUserTimezone(attempt.config?.agents?.defaults?.userTimezone);
  const normalizeMessages = createLlmBoundaryMessageNormalizer({
    timezone: boundaryTimezone,
    projectPersistedSenderContext: !preserveExactPrompt,
  });
  let currentUserTimestampOverride: CurrentUserTimestampOverride | undefined;
  const buildBoundaryOptions = (): LlmBoundaryOptions => {
    if (preserveExactPrompt) {
      return {};
    }
    const userTranscriptContexts = input.getUserTranscriptContexts();
    return {
      supportsTurnInstructionReferences: input.supportsTurnInstructionReferences,
      sessionVersion: sessionManager.getHeader()?.version,
      ...(userTranscriptContexts?.length ? { userTranscriptContexts } : {}),
      ...(currentUserTimestampOverride ? { currentUserTimestampOverride } : {}),
    };
  };

  const baseConvertToLlm = activeSession.agent.convertToLlm.bind(activeSession.agent);
  const replayCompletedMoves = !preserveExactPrompt && input.replayCompletedMoves;
  activeSession.agent.convertToLlm = async (messages) => {
    let source = foreignInputs?.omitInput(messages) ?? messages;
    if (running) {
      const index = findActiveUserMessageIndex(source);
      if (index >= 0) {
        source = source.toSpliced(index, 0, running);
      }
    }
    if (
      currentUserTimestampOverride &&
      currentUserTimestampOverride.runtimeTimestamp === undefined
    ) {
      const user = source[findActiveUserMessageIndex(source)];
      if (
        user?.role === "user" &&
        contentMatchesTimestampOverride(user.content, currentUserTimestampOverride)
      ) {
        currentUserTimestampOverride = {
          ...currentUserTimestampOverride,
          runtimeTimestamp: user.timestamp,
        };
      }
    }
    const normalized = normalizeMessages(source, buildBoundaryOptions());
    return baseConvertToLlm(
      replayCompletedMoves ? projectCompletedProjectMoves(normalized) : normalized,
    );
  };

  return {
    getUserTranscriptContexts: input.getUserTranscriptContexts,
    boundaryTimezone,
    includeBoundaryTimestamp: !preserveExactPrompt,
    orphanRepair,
    setCurrentUserTimestampOverride: (override) => {
      currentUserTimestampOverride = override;
    },
  };
}

export async function prepareEmbeddedAttemptSessionManager(
  input: EmbeddedAttemptSessionPreparationInput,
) {
  const { attempt, recordPrepWait, transcriptPolicy } = input;
  const needsMessagePresence =
    typeof input.activeContextEngine?.bootstrap === "function" ||
    typeof input.activeContextEngine?.maintain === "function";
  const transcriptStateParams = {
    sessionManager: attempt.sessionManager,
    agentId: input.sessionAgentId,
    config: attempt.config,
    sessionFile: attempt.sessionFile,
    sessionId: attempt.sessionId,
    sessionKey: attempt.sessionKey,
    sessionTarget: attempt.sessionTarget,
  };
  const readTranscriptState = async () => {
    const startedAt = Date.now();
    const state = await resolveExistingAttemptTranscriptState(transcriptStateParams);
    recordPrepWait?.("history.message-presence", startedAt);
    return state.hasBootstrapTranscriptState;
  };
  let hadSessionFile =
    needsMessagePresence && attempt.sessionManager ? await readTranscriptState() : undefined;
  const responsesApi = isOpenAIResponsesApi(attempt.model.api);

  let preparedUserTurnMessage: PersistedUserTurnMessage | undefined;
  if (
    !attempt.skipPreparedUserTurnMessage &&
    !attempt.replayCurrentTranscript &&
    attempt.userTurnTranscriptRecorder
  ) {
    const startedAt = Date.now();
    preparedUserTurnMessage = await attempt.userTurnTranscriptRecorder.resolveMessage();
    recordPrepWait?.("history.user-turn-input", startedAt);
  }
  let latestPersistedUserMessage: AgentMessage | undefined;
  let latestRuntimeUserMessage: AgentMessage | undefined;
  let latestUserTurnTranscriptRecorder = attempt.userTurnTranscriptRecorder;
  const userTranscriptContextRegistry = createUserTranscriptContextRegistry();
  const openSignal = attempt.abortSignal
    ? AbortSignal.any([attempt.abortSignal, input.runAbortSignal])
    : input.runAbortSignal;
  let publishedSessionManager: SessionManager | undefined;
  let initialReplay: Parameters<typeof preparePersistedCurrentUserTurn>[0]["initial"];
  let messagePresence: boolean | undefined;
  const openSessionManager = () =>
    input.withOwnedTranscriptWrite(async () => {
      const target = input.sessionTarget;
      const limits = resolveEmbeddedSessionContextLimits(attempt);
      const initial = prepareInitialPersistedUserTurnCohort({
        target,
        message: preparedUserTurnMessage,
        recorder: attempt.userTurnTranscriptRecorder,
        runId: attempt.runId,
        includeMessagePresence: needsMessagePresence,
      });
      if (initial || getOwnedSessionTranscriptReader(target)) {
        const manager = await SessionManager[sessionManagerOpenTranscriptCohort](
          target,
          { ...limits, cwd: input.effectiveCwd, signal: openSignal },
          initial?.selection ?? {
            sessionKey: target.sessionKey,
            entryIds: [],
            includeMessagePresence: needsMessagePresence,
          },
          (opened, prepared, assertView) => {
            try {
              initial?.consume(opened, prepared, assertView);
              messagePresence =
                prepared.kind === "bounded" ? prepared.transcript?.messagePresence : undefined;
            } finally {
              publishedSessionManager = opened;
              input.onSessionManagerCreated(opened);
            }
          },
        );
        initialReplay = initial?.readInitial();
        return manager;
      }
      return SessionManager.openAsync(target, input.effectiveCwd, limits, openSignal);
    });
  let openedSessionManager: SessionManager | undefined;
  if (!attempt.sessionManager && attempt.sessionTarget) {
    const startedAt = Date.now();
    openedSessionManager = await openSessionAfterProjectionRecovery({
      open: openSessionManager,
      target: input.sessionTarget,
      attempt,
      signal: openSignal,
      assertCurrent: input.assertCurrent,
    });
    recordPrepWait?.("history.session-manager-hydration", startedAt);
  }
  const unguardedSessionManager =
    attempt.sessionManager ?? openedSessionManager ?? SessionManager.inMemory(input.effectiveCwd);
  if (!attempt.sessionManager) {
    registerTurnObject("session_manager", unguardedSessionManager);
  }
  if (publishedSessionManager !== unguardedSessionManager) {
    input.onSessionManagerCreated(unguardedSessionManager);
  }
  hadSessionFile ??= needsMessagePresence && (messagePresence ?? (await readTranscriptState()));
  const replayStartedAt = Date.now();
  const preparedReplay = await input.withOwnedTranscriptWrite(() =>
    preparePersistedCurrentUserTurn({
      sessionManager: unguardedSessionManager,
      message: preparedUserTurnMessage,
      recorder: attempt.userTurnTranscriptRecorder,
      runId: attempt.runId,
      fallbackReason: attempt.fallbackReason,
      signal: attempt.abortSignal,
      initial: initialReplay,
    }),
  );
  recordPrepWait?.("history.persisted-user-turn-replay-setup", replayStartedAt);
  const prepareInitialUserTurnReplay: InitialUserTurnReplayPreparation | undefined =
    typeof preparedReplay === "function"
      ? async (signal) => {
          const apply = await input.withOwnedTranscriptWrite(() => preparedReplay(signal));
          return apply && ((admitted) => input.withOwnedTranscriptWrite(() => apply(admitted)));
        }
      : undefined;
  attempt.inputAlreadyDelivered = preparedReplay === "already-delivered" ? true : undefined;
  const sessionManager = guardSessionManager(unguardedSessionManager, {
    agentId: input.sessionAgentId,
    runId: attempt.runId,
    sessionKey: attempt.sessionKey,
    config: attempt.config,
    contextWindowTokens:
      attempt.contextTokenBudget ?? attempt.model.contextWindow ?? attempt.model.maxTokens,
    inputProvenance: attempt.inputProvenance,
    privateCompletion: attempt.privateCompletion,
    preparedUserTurnMessage,
    preparedUserTurnTranscriptRecorder: preparedUserTurnMessage
      ? attempt.userTurnTranscriptRecorder
      : undefined,
    allowSyntheticToolResults: transcriptPolicy.allowSyntheticToolResults,
    missingToolResultText: responsesApi ? "aborted" : undefined,
    trigger: attempt.trigger,
    suppressNextUserMessagePersistence:
      !attempt.replayCurrentTranscript &&
      (prepareInitialUserTurnReplay !== undefined || attempt.suppressNextUserMessagePersistence),
    suppressTranscriptOnlyAssistantPersistence: attempt.suppressTranscriptOnlyAssistantPersistence,
    assistantErrorTranscript: attempt.assistantErrorTranscript,
    skipBeforeMessageWriteHooks: attempt.operation === "settled-tool-finalization",
    prepareAssistantTranscriptMessage: attempt.prepareAssistantTranscriptMessage,
    onUserMessagePreparingForPersistence: (_message, recorder) => {
      latestPersistedUserMessage = undefined;
      latestUserTurnTranscriptRecorder = recorder;
    },
    onUserMessagePersisted: (message, runtimeMessage) => {
      latestPersistedUserMessage = message;
      latestRuntimeUserMessage = runtimeMessage;
      if (latestUserTurnTranscriptRecorder !== attempt.userTurnTranscriptRecorder) {
        trackSteeredRecording(attempt.replyOperation, latestUserTurnTranscriptRecorder);
      }
      if (runtimeMessage) {
        userTranscriptContextRegistry.record(
          runtimeMessage,
          message,
          latestUserTurnTranscriptRecorder,
        );
      }
      attempt.onUserMessagePersisted?.(message);
    },
    onUserMessagePersistenceSuppressed: (message, runtimeMessage) => {
      latestRuntimeUserMessage = runtimeMessage;
      if (
        prepareInitialUserTurnReplay !== undefined &&
        !attempt.suppressNextUserMessagePersistence &&
        attempt.userTurnTranscriptRecorder?.hasPersisted() === true
      ) {
        attempt.onUserMessagePersisted?.(message);
      }
    },
    onUserMessageBlocked: () => {
      attempt.userTurnTranscriptRecorder?.markBlocked();
    },
  });
  attempt.promptCacheKey = attempt.sessionForkRequest?.recentHistory
    ? undefined
    : resolveSessionBoundaryPromptCacheKey({
        api: attempt.model.api,
        agentId: input.sessionAgentId,
        provider: attempt.provider,
        modelId: attempt.modelId,
        wireModelId: attempt.model.id,
        baseUrl: attempt.model.baseUrl,
        authProfileId: attempt.authProfileId,
        promptCacheKey: attempt.promptCacheKey ?? attempt.sessionForkRequest?.livePromptCacheKey,
      });

  const bootstrapStartedAt = Date.now();
  await input.withOwnedTranscriptWrite(async () => {
    await bootstrapHarnessContextEngine({
      admittedRunContext: attempt.admittedRunContext,
      hadSessionFile,
      contextEngine: input.activeContextEngine,
      sessionId: attempt.sessionId,
      sessionKey: attempt.sessionKey,
      sessionTarget: attempt.sessionTarget,
      sessionFile: attempt.sessionFile,
      sessionManager,
      tokenBudget: attempt.contextTokenBudget,
      transcriptReadFence: attempt.userTurnTranscriptRecorder?.getAdmissionReceipt(),
      runtimeContext: buildAfterTurnRuntimeContext({
        attempt,
        workspaceDir: input.effectiveWorkspace,
        cwd: input.effectiveCwd,
        agentDir: input.agentDir,
        tokenBudget: attempt.contextTokenBudget,
        activeAgentId: input.sessionAgentId,
        contextEnginePluginId: input.resolveActiveContextEnginePluginId(),
      }),
      contextEngineHostSupport: OPENCLAW_EMBEDDED_CONTEXT_ENGINE_HOST,
      providerId: attempt.provider,
      requestedModelId: attempt.requestedModelId,
      modelId: attempt.modelId,
      fallbackReason: attempt.fallbackReason,
      degradedReason: attempt.degradedReason,
      runMaintenance: async (contextParams) =>
        await runContextEngineMaintenance({
          ...contextParams,
          sessionManager: contextParams.sessionManager as never,
          config: attempt.config,
          agentId: input.sessionAgentId,
          contextEngineAgentId: attempt.contextEngineAgentId,
        }),
      warn: (message) => log.warn(message),
    });
  });
  recordPrepWait?.("history.context-bootstrap", bootstrapStartedAt);
  latestPersistedUserMessage = undefined;
  latestRuntimeUserMessage = undefined;
  userTranscriptContextRegistry.clear();

  return {
    prepareInitialUserTurnReplay,
    userMessageBoundary: {
      replayCompletedMoves:
        responsesApi ||
        (attempt.model.api === "openai-completions" && isLocalBaseUrl(attempt.model.baseUrl)),
      getUserTranscriptContexts: () => {
        const transcriptMessage =
          latestPersistedUserMessage ?? latestUserTurnTranscriptRecorder?.getPersistedMessage?.();
        const runtimeMessage =
          latestRuntimeUserMessage ??
          (attempt.suppressNextUserMessagePersistence ? transcriptMessage : undefined);
        return userTranscriptContextRegistry.list(
          runtimeMessage,
          transcriptMessage,
          latestUserTurnTranscriptRecorder,
        );
      },
      preparedUserTurnMessage,
    },
    isOpenAIResponsesApi: responsesApi,
    preparedUserTurnMessage,
    sessionManager,
  };
}
