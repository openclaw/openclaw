import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { withOwnedSessionTranscriptWrites } from "../../../config/sessions/transcript-write-context.js";
import type { ContextEngine } from "../../../context-engine/types.js";
import { waitForSessionParticipantRecording } from "../../../sessions/session-participant-recording.js";
import { settleCurrentReadPreparations } from "../../../shared/current-read-authority.js";
import { buildTrajectoryRunMetadata } from "../../../trajectory/metadata.js";
import { createTrajectoryRuntimeRecorder } from "../../../trajectory/runtime.js";
import {
  readRunOperatorAuthority,
  resolveAdmittedRunActiveAssertion,
} from "../../admitted-run-context.js";
import { createAnthropicPayloadLogger } from "../../anthropic-payload-log.js";
import { preparePrivateChatAudience } from "../../automations-prompt.js";
import { createCacheTrace } from "../../cache-trace.js";
import { bindCodeModeSessionStore } from "../../code-mode-session-store.js";
import { DEFAULT_CONTEXT_TOKENS } from "../../defaults.js";
import { getOpenClawSystemUpdateKind } from "../../internal-runtime-context.js";
import { MODEL_WITHOUT_TOOLS_SURFACE } from "../../model-tool-support.js";
import { resolveSessionPromptRoute } from "../../runtime-capabilities.js";
import type { AgentSession, SessionManager } from "../../sessions/index.js";
import { withSessionManagerAppend } from "../../sessions/session-manager-append-admission.js";
import {
  sessionManagerReadPromptHistory,
  sessionManagerReadToolResultProjectionEntries,
} from "../../sessions/session-manager-view-types.js";
import {
  readToolUsageRankingSnapshot,
  type ToolUsageRankingSnapshot,
} from "../../tool-usage-ranking.js";
import { decayToolUsage } from "../../tool-usage.js";
import type { AnyAgentTool } from "../../tools/common.js";
import { log } from "../logger.js";
import {
  declarePromptSystemPromptRebuild,
  declarePromptToolPin,
} from "../prompt-cache-observability.js";
import { getProviderPromptState } from "../provider-prompt-state.js";
import { listSessionForkTools } from "../session-fork-request.js";
import {
  retainEmbeddedSessionPromptState,
  beginSessionSystemPrompt,
  buildSystemPromptRouteKey,
  detachSessionPromptState,
  hasSessionToolPin,
  prepareSessionSystemPrompt,
  prepareSessionToolUsageRanking,
  prepareSessionToolSurface,
  prepareSessionPublicationToolListing,
  readReservedMcpNames,
  readSessionPinnedTools,
  readSessionToolReservations,
  readSessionToolSnapshot,
  resolveSessionSystemPromptSeries,
  retireSessionSystemPrompt,
} from "../session-prompt-state.js";
import { retirePromptUpdates } from "../session-prompt-update.js";
import { restoreCacheTtlToolResultProjections } from "../tool-result-truncation.js";
import type { prepareEmbeddedAttemptBundleTools } from "./attempt-bundle-tools.js";
import type { SystemPromptUpdatePreparation } from "./attempt-permission-prompt.js";
import {
  prepareEmbeddedAttemptAgentSession,
  prepareEmbeddedAttemptSessionBoundary,
  prepareEmbeddedAttemptSessionManager,
} from "./attempt-session-prepare.js";
import {
  createEmbeddedAttemptSessionSettleTracker,
  type EmbeddedAttemptSessionResources,
} from "./attempt-session-settle.js";
import { installEmbeddedAttemptContextGuards, type EmbeddedAttemptSetup } from "./attempt-setup.js";
import { prepareEmbeddedAttemptTransport } from "./attempt-stream-settle.js";
import type { prepareEmbeddedAttemptSystemPrompt } from "./attempt-system-prompt-prepare.js";
import type { prepareEmbeddedAttemptToolCatalog } from "./attempt-tool-catalog.js";
import type { prepareEmbeddedAttemptToolBase } from "./attempt-tool-prepare.js";
import { resolveAttemptTrajectorySessionFile } from "./attempt-transcript-helpers.js";
import type { prepareEmbeddedAttemptTranscriptLifecycle } from "./attempt-transcript-lifecycle-prepare.js";
import { resolveAttemptTranscriptPolicy } from "./attempt-transcript-policy.js";
import type { EmbeddedRunAttemptInternalParams } from "./internal-params.js";
import { selectSessionToolPolicyDigest } from "./participation-tool-series.js";
import { measureEmbeddedAgentPreparation } from "./preparation-timing.js";
import { projectTrajectorySessionTarget } from "./shared-run-context.js";
import type { EmbeddedAttemptExternalAbortController, EmbeddedRunAttemptResult } from "./types.js";

type SessionSettleTracker = ReturnType<typeof createEmbeddedAttemptSessionSettleTracker>;

type EmbeddedAttemptSessionRuntimeState = {
  currentTurnImageFailureCount: number;
  prePromptMessageCount: number;
  promptCache: EmbeddedRunAttemptResult["promptCache"];
  systemPromptText: string;
  systemPromptSeries?: ReturnType<typeof prepareSessionSystemPrompt>["seriesStatus"];
  /** Saved tool definitions that this turn reuses unchanged. */
  restoredTools?: { names: ReadonlySet<string>; savedAt?: string };
  toolPolicy?: string;
};

export async function prepareEmbeddedAttemptSessionRuntime(input: {
  attempt: EmbeddedRunAttemptInternalParams;
  activeContextEngine?: ContextEngine;
  agentDir: string;
  isRawModelRun: boolean;
  resolveActiveContextEnginePluginId: () => string | undefined;
  setup: EmbeddedAttemptSetup;
  toolBase: Awaited<ReturnType<typeof prepareEmbeddedAttemptToolBase>>;
  toolCatalog: Awaited<ReturnType<typeof prepareEmbeddedAttemptToolCatalog>>;
  bundleTools: Awaited<ReturnType<typeof prepareEmbeddedAttemptBundleTools>>;
  prepareSystemPrompt: (
    promptInputs: Pick<
      Parameters<typeof prepareEmbeddedAttemptSystemPrompt>[0],
      | "automationProfileIds"
      | "getUsageRanking"
      | "supportsTurnInstructionReferences"
      | "toolUsageRankingReady"
    >,
  ) => Promise<Awaited<ReturnType<typeof prepareEmbeddedAttemptSystemPrompt>>>;
  sessionLock: Awaited<ReturnType<typeof prepareEmbeddedAttemptTranscriptLifecycle>>;
  runAbortSignal: AbortSignal;
  externalAbortController: Pick<EmbeddedAttemptExternalAbortController, "setActiveSessionAbort">;
  resources: EmbeddedAttemptSessionResources;
  onSessionYieldReady: (input: {
    abortActiveSession: SessionSettleTracker["abortActiveSession"];
    activeSession: AgentSession;
  }) => void;
}) {
  const { attempt, resources, runAbortSignal, sessionLock, toolBase } = input;
  const {
    agentCoreThinkingLevel,
    effectiveCwd,
    effectiveFsWorkspaceOnly,
    effectiveWorkspace,
    getCurrentAttemptPluginMetadataSnapshot,
    getProviderRuntimeHandle,
    prepStages,
    providerThinkingLevel,
    sandbox,
    sandboxSessionKey,
    sessionAgentId,
  } = input.setup;
  const { catalogToolHookContext, effectiveTools } = input.toolCatalog;
  const { clientTools, uncompactedEffectiveTools } = input.bundleTools;
  const {
    codeModeControlsEnabledForRun,
    computerContextEpoch,
    localModelLeanEnabled,
    replaySafetyOptions,
    toolSearchCatalogRef,
    toolSearchConfig,
    toolSearchProfileDefaults,
    toolSearchRuntimeConfig,
  } = toolBase;
  const transcriptPolicy = resolveAttemptTranscriptPolicy({
    runtimePlan: attempt.runtimePlan,
    runtimePlanModelContext: {
      workspaceDir: effectiveWorkspace,
      modelApi: attempt.model.api,
      model: attempt.model,
    },
    provider: attempt.provider,
    modelId: attempt.modelId,
    config: attempt.config,
  });
  const sessionPreparation = {
    attempt,
    assertCurrent: () => {
      runAbortSignal.throwIfAborted();
      sessionLock.ownedTranscriptWriteContext.assertCommitAllowed?.();
      sessionLock.ownedTranscriptWriteContext.initialWriter?.assertActive();
    },
    ...(input.activeContextEngine ? { activeContextEngine: input.activeContextEngine } : {}),
    agentDir: input.agentDir,
    effectiveCwd,
    effectiveWorkspace,
    sessionAgentId,
  };
  const usesSystemPromptSeries =
    !input.isRawModelRun && attempt.operation !== "settled-tool-finalization";
  // A model withdrawing tool support invalidates both the instructions and the
  // saved tool schemas. Narrower execution permissions alone keep their pin.
  const toolSurface = !toolBase.toolsEnabled
    ? MODEL_WITHOUT_TOOLS_SURFACE
    : codeModeControlsEnabledForRun
      ? "code-mode"
      : toolBase.toolSearchControlsEnabledForRun
        ? toolSearchConfig.mode
        : toolBase.toolSurfaceRuntime.plan.exactGrantDisabledControls
          ? // Older versions saved every tool under "direct" for these runs.
            "exact-grant"
          : "direct";
  const offersProjectMove = effectiveTools.some((tool) => tool.name === "session_project");
  const ownerWorkerTools = uncompactedEffectiveTools.some(
    (tool) =>
      (tool.name === "sessions_send" || tool.name === "sessions_create") &&
      "properties" in tool.parameters &&
      isRecord(tool.parameters.properties) &&
      !Object.hasOwn(tool.parameters.properties, "user"),
  );
  const { sessionReader } = sessionLock.ownedTranscriptWriteContext;
  const chatAudience =
    usesSystemPromptSeries && sessionReader
      ? await preparePrivateChatAudience({
          chatType: resolveSessionPromptRoute(attempt.sessionPromptDelivery, {
            chatType: attempt.chatType,
          }).chatType,
          config: attempt.config ?? {},
          account: { channel: attempt.messageChannel, accountId: attempt.agentAccountId },
          actorProfileId:
            attempt.bootstrapContextRunKind === "cron"
              ? readRunOperatorAuthority(attempt)?.profileId
              : undefined,
          readParticipants: async () => {
            await waitForSessionParticipantRecording(
              sessionLock.ownedTranscriptWriteContext.sessionTarget,
            );
            const read = await sessionReader.readEntry(sessionPreparation.assertCurrent, "list");
            return read.entry.participants;
          },
        })
      : undefined;
  const promptRoute = {
    provider: attempt.provider,
    model: attempt.modelId,
    wireModel: attempt.model.wireModelId ?? attempt.model.id,
    api: attempt.model.api,
    baseUrl: attempt.model.baseUrl,
    personalProfile: attempt.sessionUserProfileId,
    harness: attempt.agentHarnessRuntimeOverride ?? attempt.agentHarnessId ?? "openclaw",
    surface: `${toolSurface}${offersProjectMove ? ":project-move" : ""}${ownerWorkerTools ? ":worker-owner" : ""}${chatAudience?.size === 0 || attempt.sessionForkRequest?.sharedAudience ? ":shared" : ""}`,
  };
  const promptRouteKey = buildSystemPromptRouteKey(promptRoute);
  const rankingEnabled =
    usesSystemPromptSeries &&
    attempt.config?.agents?.defaults?.experimental?.usageRankedToolIndex === true;
  const inheritedRanking = rankingEnabled
    ? readToolUsageRankingSnapshot(attempt.toolUsageRankingSeed)
    : undefined;
  let usageRanking: ToolUsageRankingSnapshot | undefined;
  const prepareUsageRanking = async (
    sessionManager: SessionManager,
    sessionPromptState: ReturnType<typeof retainEmbeddedSessionPromptState>["state"],
  ) => {
    if (
      !usesSystemPromptSeries ||
      (!rankingEnabled &&
        sessionPromptState.usageRanking &&
        !sessionPromptState.usageRanking.snapshot)
    ) {
      return undefined;
    }
    const now = Date.now();
    usageRanking = await prepareSessionToolUsageRanking({
      state: sessionPromptState,
      routeKey: promptRouteKey,
      ...sessionManager[sessionManagerReadPromptHistory](),
      enabled: rankingEnabled,
      catalogIds: toolSearchCatalogRef?.current?.entries.map((entry) => entry.id) ?? [],
      inherited: inheritedRanking,
      now,
      readUsage: async (sightings) => {
        try {
          const { readAgentToolUsageForRanking } =
            await import("../../../config/sessions/tool-usage.js");
          const usage = await readAgentToolUsageForRanking({
            agentId: sessionAgentId,
            sessionKey: attempt.sessionKey,
            config: attempt.config,
            sightings,
            now,
          });
          sessionPreparation.assertCurrent();
          return {
            rankedIds: usage.rows
              .toSorted(
                (a, b) =>
                  decayToolUsage(b, now) - decayToolUsage(a, now) ||
                  (a.toolId < b.toolId ? -1 : a.toolId > b.toolId ? 1 : 0),
              )
              .map((row) => row.toolId),
            firstSeen: usage.firstSeen,
          };
        } catch (error) {
          log.warn(`Tool usage ranking unavailable: ${String(error)}`);
          return { rankedIds: [], firstSeen: {} };
        }
      },
    });
    sessionPreparation.assertCurrent();
    return usageRanking;
  };
  const history = measureEmbeddedAgentPreparation(
    "attempt.history",
    () =>
      prepareEmbeddedAttemptSessionManager({
        ...sessionPreparation,
        recordPrepWait: input.setup.recordPrepWait,
        transcriptPolicy,
        sessionTarget: sessionLock.ownedTranscriptWriteContext.sessionTarget,
        runAbortSignal,
        onSessionManagerCreated: (manager) => {
          resources.sessionManager = manager;
          resources.ownsSessionManager = manager !== attempt.sessionManager;
        },
        resolveActiveContextEnginePluginId: input.resolveActiveContextEnginePluginId,
        withOwnedTranscriptWrite: sessionLock.withOwnedTranscriptWrite,
      }),
    { config: attempt.config },
  ).then(async (prepared) => {
    if (codeModeControlsEnabledForRun && toolSearchCatalogRef) {
      bindCodeModeSessionStore(
        toolSearchCatalogRef,
        prepared.sessionManager,
        sessionLock.withOwnedTranscriptWrite,
      );
    }
    const promptStateLease = retainEmbeddedSessionPromptState(attempt.sessionId);
    resources.promptStateLease = promptStateLease;
    const sessionPromptState = attempt.exactToolGrant
      ? detachSessionPromptState({
          state: promptStateLease.state,
          ...prepared.sessionManager[sessionManagerReadPromptHistory](),
          route: promptRoute,
          chatSurfaces: ["code-mode", toolSearchConfig.mode, toolSurface],
          fallbackActive: attempt.fallbackActive,
        })
      : promptStateLease.state;
    const rankingStartedAt = Date.now();
    await prepareUsageRanking(prepared.sessionManager, sessionPromptState);
    input.setup.recordPrepWait?.("history.usage-ranking", rankingStartedAt);
    return { prepared, sessionPromptState };
  });
  const [{ prepared: preparedSessionManager, sessionPromptState }, systemPrompt] =
    await settleCurrentReadPreparations([
      history,
      input.prepareSystemPrompt({
        automationProfileIds: chatAudience,
        getUsageRanking: () => usageRanking,
        supportsTurnInstructionReferences: transcriptPolicy.supportsTurnInstructionReferences,
        toolUsageRankingReady: usesSystemPromptSeries ? history : undefined,
      }),
    ] as const);
  const { isOpenAIResponsesApi, preparedUserTurnMessage, sessionManager } = preparedSessionManager;
  const { systemPromptReport } = systemPrompt;
  let systemPromptText = systemPrompt.systemPromptText;
  const retireSystemPromptUpdates = () =>
    sessionLock.withOwnedTranscriptWrite(() =>
      withSessionManagerAppend(sessionManager, async () => {
        runAbortSignal.throwIfAborted();
        await retireSessionSystemPrompt(sessionPromptState, promptRouteKey, (customType, data) =>
          sessionManager.appendCustomEntryAsync(customType, data),
        );
      }),
    );
  if (usesSystemPromptSeries) {
    beginSessionSystemPrompt(sessionPromptState);
  }
  const forkPin = attempt.memoryFlushPin ?? attempt.sessionForkRequest?.pin;
  const promptSeriesInput = () => ({
    state: sessionPromptState,
    routeKey: promptRouteKey,
    ...sessionManager[sessionManagerReadPromptHistory](),
    requesterMcpListingKey: input.bundleTools.requesterMcpListingKey,
  });
  const toolPolicyDigest = selectSessionToolPolicyDigest(
    attempt,
    sessionAgentId,
    readRunOperatorAuthority(attempt)?.participationCeiling,
    (toolPolicy) => {
      const scope = { ...promptSeriesInput(), toolPolicy };
      return hasSessionToolPin({
        ...scope,
        snapshot: readSessionToolSnapshot(scope),
        coveredToolNames: effectiveTools.map((tool) => tool.name),
      });
    },
    toolBase.toolSearchControlsEnabledForRun
      ? { codeModeControlsEnabled: false, toolSearchControlsEnabled: true, toolSearchConfig }
      : attempt.runtimePlan?.modelProfile?.codeMode && toolBase.toolSurfaceRuntime.plan,
  );
  let snapshot: ReturnType<typeof readSessionToolSnapshot> | undefined;
  const toolScope = () => {
    const scope = { ...promptSeriesInput(), toolPolicy: toolPolicyDigest };
    if (
      !snapshot ||
      snapshot.leaf !== scope.entries.at(-1) ||
      snapshot.boundary !== scope.historyBoundaryCount ||
      snapshot.requester !== scope.requesterMcpListingKey
    ) {
      snapshot = readSessionToolSnapshot(scope);
    }
    return { ...scope, snapshot };
  };
  if (usesSystemPromptSeries) {
    const changed = await input.toolCatalog.installToolListingPin(
      (tools, refresh) => prepareSessionPublicationToolListing({ ...toolScope(), tools, refresh }),
      () => (forkPin ? forkPin.tools : readSessionPinnedTools(toolScope())),
      (tools) => readSessionToolReservations(forkPin ?? toolScope(), tools),
      forkPin ? undefined : () => toolScope().snapshot,
    );
    if (changed) {
      const prepare = systemPrompt.prepareToolPrompt;
      if (!prepare) {
        throw new Error("Restoring a session tool listing requires prompt preparation support.");
      }
      const refresh = await prepare(effectiveTools);
      systemPromptText = refresh(systemPromptText);
    }
  }
  const effectiveToolCount = effectiveTools.length;
  let freshSystemPrompt = systemPromptText;
  let projectedSystemPrompt: string | undefined;
  const sessionTools: { refresh?: () => void } = {};
  const isPromptUpdate = (message: unknown) =>
    getOpenClawSystemUpdateKind(message) === "prompt-update";
  const prepareSystemPromptUpdate: SystemPromptUpdatePreparation | undefined =
    usesSystemPromptSeries
      ? async (nextPrompt: string, freshlyRendered = false, permissionNotice?: string) => {
          if (forkPin) {
            return {
              systemPrompt: forkPin.prefix,
              restart: false,
              seriesStatus: "pinned" as const,
              commit: () => {},
            };
          }
          let preparedPrompt = nextPrompt;
          let wasFreshlyRendered = freshlyRendered;
          const previousRanking = usageRanking;
          await prepareUsageRanking(sessionManager, sessionPromptState);
          if (usageRanking !== previousRanking) {
            sessionTools.refresh?.();
          }
          if (usageRanking !== previousRanking && systemPrompt.prepareToolPrompt) {
            const refresh = await systemPrompt.prepareToolPrompt(
              resources.session?.agent.state.tools ?? effectiveTools,
            );
            preparedPrompt = refresh(nextPrompt);
            wasFreshlyRendered = true;
          }
          if (wasFreshlyRendered || preparedPrompt !== projectedSystemPrompt) {
            freshSystemPrompt = preparedPrompt;
          }
          const series = promptSeriesInput();
          const prepared = prepareSessionSystemPrompt({
            ...series,
            systemPrompt: freshSystemPrompt,
            permissionNotice: permissionNotice ?? systemPrompt.permissionNotice,
          });
          if (prepared.restart || state.systemPromptSeries === undefined) {
            state.systemPromptSeries = prepared.seriesStatus;
          }
          if (prepared.restart && prepared.seriesStatus !== "restarted:new") {
            declarePromptSystemPromptRebuild(attempt);
          }
          let restartRecorded = false;
          if (prepared.restart && resources.session) {
            await retireSystemPromptUpdates();
            restartRecorded = true;
            state.prePromptMessageCount -= resources.session.messages
              .slice(0, state.prePromptMessageCount)
              .filter(isPromptUpdate).length;
          }
          if (resources.session) {
            resources.session.agent.state.messages = retirePromptUpdates(
              resources.session.agent.state.messages,
              prepared.restart,
            );
          }
          projectedSystemPrompt = prepared.systemPrompt;
          return { ...prepared, commit: () => prepared.commit(restartRecorded) };
        }
      : undefined;
  resources.getUserTranscriptContexts =
    preparedSessionManager.userMessageBoundary.getUserTranscriptContexts;

  const pinTools = usesSystemPromptSeries
    ? (tools: AnyAgentTool[]) => {
        if (forkPin) {
          return listSessionForkTools(forkPin, tools, attempt.sessionForkRequest);
        }
        if (attempt.disableTools) {
          return tools;
        }
        const pending = sessionPromptState.pendingToolSurface;
        const pinned = prepareSessionToolSurface({
          ...toolScope(),
          tools,
          mobileUiUnavailable: input.bundleTools.absentMobileUiRoute !== undefined,
          absentPluginNodeOffers: input.bundleTools.absentPluginNodeOffers,
          sessionToolDenylist: toolBase.runtimeCapabilityProfile.policy.sessionToolDenylist,
          legacyRefusalAliases: input.toolCatalog.legacyRefusalAliases,
          clientTools,
          sessionId: attempt.sessionId,
        });
        if (sessionPromptState.pendingToolSurface !== pending) {
          declarePromptToolPin(attempt);
        }
        return pinned;
      }
    : undefined;
  const state: EmbeddedAttemptSessionRuntimeState = {
    toolPolicy: toolPolicyDigest,
    currentTurnImageFailureCount: 0,
    prePromptMessageCount: 0,
    promptCache: undefined,
    systemPromptText,
  };
  const preparedAgentSession = await withOwnedSessionTranscriptWrites(
    sessionLock.ownedTranscriptWriteContext,
    async () =>
      measureEmbeddedAgentPreparation(
        "attempt.actor",
        () =>
          prepareEmbeddedAttemptAgentSession({
            ...sessionPreparation,
            preserveSignedThinkingBeforeCompaction:
              transcriptPolicy.preserveSignedThinkingBeforeCompaction,
            ...(input.activeContextEngine
              ? { activeContextEngineInfo: input.activeContextEngine.info }
              : {}),
            agentCoreThinkingLevel,
            callableToolNames: input.toolCatalog.toolSearchRunPlan.capabilityToolNames,
            clientToolPreparation: {
              catalogToolHookContext,
              clientTools,
              codeModeControlsEnabledForRun,
              deferredDirectoryToolsCallable: input.toolCatalog.deferredDirectoryToolsCallable,
              effectiveTools,
              mobileUiUnavailable: input.bundleTools.absentMobileUiRoute !== undefined,
              absentPluginNodeOffers: input.bundleTools.absentPluginNodeOffers,
              pinTools,
              readReservedMcpNames: usesSystemPromptSeries
                ? () => readReservedMcpNames(forkPin ?? toolScope())
                : undefined,
              replaySafetyOptions,
              sandboxSessionKey,
              sessionAgentId,
              toolSearchCatalogRef,
              toolSearchConfig,
              toolSearchEnabledOverride: toolBase.toolSearchEnabledOverride,
              toolSearchProfileDefaults,
              toolSearchRuntimeConfig,
              uncompactedEffectiveTools,
              getToolAbortSignal: () => toolBase.toolAbortSignal,
            },
            getCurrentAttemptPluginMetadataSnapshot,
            initialSystemPrompt: state.systemPromptText,
            prepareSystemPromptUpdate,
            markStage: (stage) => prepStages.mark(stage),
            onSessionCreated: (session) => {
              resources.session = session;
            },
            onSystemPromptChanged: (nextSystemPrompt) => {
              state.systemPromptText = nextSystemPrompt;
              systemPrompt.recordPublishedSystemPrompt?.(nextSystemPrompt);
            },
            runAbortSignal,
            transcriptLifecycle: sessionLock.transcriptLifecycle,
            sessionManager,
            prepareInitialUserTurnReplay: preparedSessionManager.prepareInitialUserTurnReplay,
          }),
        { config: attempt.config },
      ),
  );
  const { activeSession, setActiveSessionSystemPrompt, settingsManager } = preparedAgentSession;
  sessionTools.refresh = preparedAgentSession.refreshTools;
  if (!sessionPromptState.pendingToolSurface && sessionPromptState.toolSurface?.tools) {
    state.restoredTools = {
      names: new Set(sessionPromptState.toolSurface.tools.map(({ name }) => name)),
      savedAt: promptSeriesInput().entries.findLast(
        (entry) => entry.type === "custom" && entry.customType === "openclaw.system-prompt",
      )?.timestamp,
    };
  }
  const recordCurrentTurnImageFailure = (count: number) => {
    state.currentTurnImageFailureCount = Math.max(state.currentTurnImageFailureCount, count);
  };
  const runtimePersistenceStartedAt = Date.now();
  await attempt.userTurnTranscriptRecorder?.waitForRuntimePersistence();
  if (attempt.userTurnTranscriptRecorder) {
    input.setup.recordPrepWait?.("stream-setup.user-turn-persistence", runtimePersistenceStartedAt);
  }
  const boundary = await measureEmbeddedAgentPreparation(
    "attempt.history-boundary",
    () =>
      sessionLock.withOwnedTranscriptWrite(() =>
        prepareEmbeddedAttemptSessionBoundary({
          supportsTurnInstructionReferences: transcriptPolicy.supportsTurnInstructionReferences,
          preserveSignedThinkingBeforeCompaction:
            transcriptPolicy.preserveSignedThinkingBeforeCompaction,
          abortSignal: runAbortSignal,
          activeSession,
          historyGuard: preparedAgentSession.historyGuard,
          attempt,
          ...preparedSessionManager.userMessageBoundary,
          isRawModelRun: input.isRawModelRun,
          recordPrepWait: input.setup.recordPrepWait,
          sessionManager,
          setActiveSessionSystemPrompt,
        }),
      ),
    { config: attempt.config },
  );
  if (
    usesSystemPromptSeries &&
    !forkPin &&
    (!input.activeContextEngine || input.activeContextEngine.info.id === "legacy") &&
    activeSession.messages.some(isPromptUpdate) &&
    resolveSessionSystemPromptSeries({ ...promptSeriesInput(), state: { ...sessionPromptState } })
      .restart
  ) {
    activeSession.agent.state.messages = activeSession.messages.filter(
      (message) => !isPromptUpdate(message),
    );
  }
  state.prePromptMessageCount = activeSession.messages.length;

  const toolResultPromptProjectionState = sessionPromptState.toolResults;
  if (!input.isRawModelRun) {
    restoreCacheTtlToolResultProjections(
      toolResultPromptProjectionState,
      sessionManager[sessionManagerReadToolResultProjectionEntries](),
    );
  }
  const settleTracker = createEmbeddedAttemptSessionSettleTracker(activeSession);
  input.externalAbortController.setActiveSessionAbort(settleTracker.abortActiveSession);
  resources.buildAbortSettlePromise = settleTracker.buildAbortSettlePromise;
  input.onSessionYieldReady({
    abortActiveSession: settleTracker.abortActiveSession,
    activeSession,
  });

  const contextGuards = installEmbeddedAttemptContextGuards({
    ...sessionPreparation,
    activeSession,
    computerContextEpoch,
    spillOwner: toolBase.spillOwner,
    dropThinkingBlocksForEstimate: transcriptPolicy.dropThinkingBlocks,
    effectiveFsWorkspaceOnly,
    getPrePromptMessageCount: () => state.prePromptMessageCount,
    getPromptCache: () => state.promptCache,
    onCurrentTurnImageFailure: recordCurrentTurnImageFailure,
    getPromptCacheRetention: () => transport.effectivePromptCacheRetention,
    getSkipsClientPruning: () => transport.skipsClientPruning,
    getSupportsNativeAudio: () => transport.supportsNativeAudio,
    toolResultPromptProjectionState,
    getSystemPrompt: () => state.systemPromptText,
    isOpenAIResponsesApi,
    repairToolUseResultPairing: transcriptPolicy.repairToolUseResultPairing,
    resolveActiveContextEnginePluginId: input.resolveActiveContextEnginePluginId,
    sessionManager,
    settingsManager,
    sandbox,
  });
  resources.removeToolResultContextGuard = contextGuards.remove;

  const traceContext = {
    env: process.env,
    runId: attempt.runId,
    sessionId: activeSession.sessionId,
    sessionKey: attempt.sessionKey,
    provider: attempt.provider,
    modelId: attempt.modelId,
    modelApi: attempt.model.api,
    workspaceDir: attempt.workspaceDir,
  };
  const cacheTrace = createCacheTrace({ cfg: attempt.config, ...traceContext });
  const anthropicPayloadLogger = createAnthropicPayloadLogger(traceContext);
  let trajectoryRecorder: Awaited<ReturnType<typeof createTrajectoryRuntimeRecorder>> = null;
  {
    const clientToolCount = preparedAgentSession.clientToolDefs.length;
    const candidate = sessionLock.ownedTranscriptWriteContext?.sessionTarget;
    const sessionKey = candidate?.sessionKey;
    const assertCommitAllowed = sessionLock.ownedTranscriptWriteContext?.assertCommitAllowed;
    const initialWriter = sessionLock.ownedTranscriptWriteContext?.initialWriter;
    const retained =
      candidate &&
      sessionKey &&
      assertCommitAllowed &&
      candidate.agentId === sessionAgentId &&
      candidate.sessionId === activeSession.sessionId &&
      sessionKey === attempt.sessionKey &&
      candidate.storePath &&
      candidate.storePath === attempt.sessionTarget?.storePath
        ? {
            sessionKey,
            assertCurrent() {
              assertCommitAllowed();
              initialWriter?.assertActive();
            },
          }
        : undefined;
    retained?.assertCurrent();
    const trajectorySessionFile = retained
      ? retained.sessionKey
      : await resolveAttemptTrajectorySessionFile({
          agentId: sessionAgentId,
          config: attempt.config,
          sessionFile: attempt.sessionFile,
          sessionId: activeSession.sessionId,
          sessionKey: attempt.sessionKey,
          sessionTarget: attempt.sessionTarget,
        });
    if (!attempt.disableTrajectory && attempt.sessionPersistence !== "detached") {
      const assertActive = resolveAdmittedRunActiveAssertion(
        attempt.admittedRunContext,
        attempt.abortSignal,
      );
      if (!assertActive) {
        throw new Error("trajectory preparation requires an active admitted run");
      }
      assertActive();
      retained?.assertCurrent();
      const { sessionTarget } = projectTrajectorySessionTarget(attempt.sessionTarget);
      const recorder = await createTrajectoryRuntimeRecorder({
        cfg: attempt.config,
        env: process.env,
        runId: attempt.runId,
        sessionId: activeSession.sessionId,
        sessionKey: attempt.sessionKey,
        sessionFile: trajectorySessionFile,
        sessionTarget,
        provider: attempt.provider,
        modelId: attempt.modelId,
        modelApi: attempt.model.api,
        workspaceDir: attempt.workspaceDir,
      });
      assertActive();
      retained?.assertCurrent();
      recorder?.recordEvent("session.started", {
        trigger: attempt.trigger,
        sessionFile: attempt.sessionFile,
        workspaceDir: effectiveWorkspace,
        agentId: sessionAgentId,
        messageProvider: attempt.messageProvider,
        messageChannel: attempt.messageChannel,
        localModelLean: localModelLeanEnabled,
        toolCount: effectiveToolCount,
        clientToolCount,
      });
      const fastMode = typeof attempt.fastMode === "boolean" ? attempt.fastMode : undefined;
      recorder?.recordEvent(
        "trace.metadata",
        buildTrajectoryRunMetadata({
          env: process.env,
          config: attempt.config,
          ...(attempt.preparedModelRuntime?.metadataSnapshot
            ? { pluginMetadataSnapshot: attempt.preparedModelRuntime.metadataSnapshot }
            : {}),
          workspaceDir: effectiveWorkspace,
          sessionFile: attempt.sessionFile,
          sessionKey: attempt.sessionKey,
          agentId: sessionAgentId,
          trigger: attempt.trigger,
          messageProvider: attempt.messageProvider,
          messageChannel: attempt.messageChannel,
          provider: attempt.provider,
          modelId: attempt.modelId,
          modelApi: attempt.model.api,
          timeoutMs: attempt.timeoutMs,
          fastMode,
          thinkLevel: attempt.thinkLevel,
          reasoningLevel: attempt.reasoningLevel,
          toolResultFormat: attempt.toolResultFormat,
          disableTools: attempt.disableTools,
          toolsAllow: attempt.toolsAllow,
          skillsSnapshot: attempt.skillsSnapshot,
          systemPromptReport,
        }),
      );
      trajectoryRecorder = recorder;
    }
  }
  resources.trajectoryRecorder = trajectoryRecorder;
  if (process.env.OPENCLAW_BUILD_PRIVATE_QA === "1" && trajectoryRecorder && toolSearchCatalogRef) {
    const recorder = trajectoryRecorder;
    const catalogRef = toolSearchCatalogRef;
    catalogRef.recordSearchDiscovery = (data) => recorder.recordEvent("tool.search.result", data);
    (catalogRef.onDispose ??= new Set()).add(() => {
      delete catalogRef.recordSearchDiscovery;
    });
  }

  const transport = await prepareEmbeddedAttemptTransport({
    attempt,
    assertCronRootCurrent: sessionLock.assertCronRootCurrent,
    session: activeSession,
    settingsManager,
    providerThinkingLevel,
    sessionAgentId,
    workspaceDir: effectiveWorkspace,
    workspaceOnly: effectiveFsWorkspaceOnly,
    agentDir: input.agentDir,
    abortSignal: runAbortSignal,
    getProviderRuntimeHandle,
    onCurrentTurnImageFailure: recordCurrentTurnImageFailure,
    sandboxSessionKey,
    ...(sandbox !== undefined ? { sandbox } : {}),
    codeModeControlsEnabled: codeModeControlsEnabledForRun,
    preparedRequesterPolicy: toolBase.runtimeCapabilityProfile.policy,
    getDeferredToolEntries: () => toolSearchCatalogRef?.current?.entries,
    providerPromptState: {
      state: getProviderPromptState(attempt.runId),
      effectiveContextTokenBudget: Math.max(
        1,
        Math.floor(
          attempt.contextTokenBudget ?? attempt.model.contextWindow ?? DEFAULT_CONTEXT_TOKENS,
        ),
      ),
      ...(trajectoryRecorder ? { recordEvent: trajectoryRecorder.recordEvent } : {}),
    },
  });

  return {
    systemPrompt,
    ...(prepareSystemPromptUpdate && forkPin ? { pinnedSystemPrompt: forkPin.prefix } : {}),
    agentSession: preparedAgentSession,
    anthropicPayloadLogger,
    boundary,
    cacheTrace,
    contextGuards,
    isOpenAIResponsesApi,
    preparedUserTurnMessage,
    prepareSystemPromptUpdate,
    sessionManager,
    sessionPromptState,
    settleTracker,
    state,
    toolResultPromptProjectionState,
    trajectoryRecorder,
    transcriptPolicy,
    transport,
  };
}
