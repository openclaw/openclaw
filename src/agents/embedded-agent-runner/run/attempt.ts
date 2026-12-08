import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { getRuntimeConfigSnapshot } from "../../../config/config.js";
import {
  assertContextEngineHostSupport,
  OPENCLAW_EMBEDDED_CONTEXT_ENGINE_HOST,
} from "../../../context-engine/host-compat.js";
import { resolveContextEngineOwnerPluginId } from "../../../context-engine/registry.js";
import { resolveDiagnosticModelContentCapturePolicy } from "../../../infra/diagnostic-llm-content.js";
import {
  readRuntimePromptMediaFacts,
  readPersistedMediaFacts,
} from "../../../media/media-facts.js";
import { markReplyRunStep } from "../../../sessions/session-controller.watchdog-step.js";
import { runWithAsyncWorkResources } from "../../../shared/async-work-resources.js";
import { getAsyncWorkSignal } from "../../../shared/async-work-scope.js";
import { createStageTimingTracker } from "../../../shared/stage-timing.js";
import { clearToolActivityRun } from "../../../shared/tool-activity-heartbeat.js";
import {
  hasCompletionMessageSessionSpawn,
  mergeAcceptedSessionSpawnsForRun,
} from "../../accepted-session-spawn.js";
import {
  bindOperatorModelExecution,
  readRunOperatorAuthority,
  resolveAdmittedRunActiveAssertion,
} from "../../admitted-run-context.js";
import { AgentRunTerminalOutcomeError } from "../../agent-run-terminal-error.js";
import {
  buildAgentRunTerminalOutcomeFromAttempt,
  projectAgentRunAttemptTerminal,
} from "../../agent-run-terminal-outcome.js";
import { resolveAgentDir } from "../../agent-scope.js";
import { captureAgentPluginRuntimeRefresh } from "../../plugin-runtime-refresh.js";
import { recordAgentCleanupFailure, runOwnedAgentCleanup } from "../../run-cleanup-timeout.js";
import { withRuntimeToolSchemaQuarantine } from "../../tool-schema-quarantine.js";
import {
  clearToolSearchCatalog,
  type ToolSearchCatalogRef,
  type ToolSearchCatalogToolExecutor,
} from "../../tool-search.js";
import {
  createRunToolUsageRecorder,
  isToolUsageRecordingEnabled,
} from "../../tool-usage-recorder.js";
import { log } from "../logger.js";
import { remapSkillReferencePaths } from "../sandbox-skills.js";
import { prepareEmbeddedSkills } from "../skill-runtime.js";
import { prepareEmbeddedAttemptBootstrap } from "./attempt-bootstrap-prepare.js";
import { prepareEmbeddedAttemptBundleTools } from "./attempt-bundle-tools.js";
import { runEmbeddedAttemptExecutionPhase } from "./attempt-execution-phase.js";
import { createEmbeddedAttemptExternalAbortController } from "./attempt-finalize.js";
import { createEmbeddedAttemptPreparation } from "./attempt-preparation.js";
import { createPromptBuildToolPolicy } from "./attempt-prompt-support.js";
import { prepareEmbeddedAttemptSessionRuntime } from "./attempt-session-runtime-prepare.js";
import {
  cleanupEmbeddedAttemptSessionPhase,
  createEmbeddedAttemptSessionResources,
} from "./attempt-session-settle.js";
import {
  queueSessionsYieldInterruptMessage,
  SESSIONS_YIELD_ABORT_REASON,
} from "./attempt-sessions-yield.js";
import {
  prepareEmbeddedAttemptSetup,
  startEmbeddedAttemptDiagnostics,
  type EmitDiagnosticRunCompleted,
} from "./attempt-setup.js";
import { logEmbeddedRunStageSummary } from "./attempt-stage-timing.js";
import { prepareEmbeddedAttemptSystemPrompt } from "./attempt-system-prompt-prepare.js";
import { prepareEmbeddedAttemptToolCatalog } from "./attempt-tool-catalog.js";
import { prepareEmbeddedAttemptToolBase } from "./attempt-tool-prepare.js";
import { prepareEmbeddedAttemptTranscriptLifecycle } from "./attempt-transcript-lifecycle-prepare.js";
import { resolveFinalMessageRawText } from "./helpers.js";
import type { EmbeddedRunAttemptInternalParams } from "./internal-params.js";
import { prepareMemoryFlushPrefix } from "./memory-flush-prefix.js";
import { measureEmbeddedAgentPreparation } from "./preparation-timing.js";
import {
  createSuppliedConversationFileReader,
  type ReadSuppliedFiles,
} from "./supplied-conversation-files.js";
import type {
  EmbeddedAttemptExecutionState,
  EmbeddedRunAttemptParams,
  EmbeddedRunAttemptResult,
} from "./types.js";

export async function runEmbeddedAttempt(
  input: EmbeddedRunAttemptParams,
): Promise<EmbeddedRunAttemptResult> {
  const modelExecution = bindOperatorModelExecution(readRunOperatorAuthority(input), {
    provider: input.provider,
    model: input.modelId,
    cyberAccessProgram: input.cyberAccessProgram,
  });
  try {
    const attempt = modelExecution
      ? {
          ...input,
          abortSignal: input.abortSignal
            ? AbortSignal.any([input.abortSignal, modelExecution.signal])
            : modelExecution.signal,
        }
      : input;
    const parentSignal = getAsyncWorkSignal();
    const resourceAbortSignal = parentSignal
      ? attempt.abortSignal
        ? AbortSignal.any([attempt.abortSignal, parentSignal])
        : parentSignal
      : attempt.abortSignal;
    const run = (retainToolUsageCleanup?: (release: () => Promise<void>) => void) =>
      runWithAsyncWorkResources((onAcquired) =>
        runEmbeddedAttemptOwned(
          attempt,
          (release) => onAcquired({ release, releaseBeforeResultWhenIdle: true }),
          resourceAbortSignal,
          retainToolUsageCleanup,
        ),
      );
    // Recording settles after tool resources, under the same retained work tree,
    // without making its storage latency part of the foreground result.
    const result = isToolUsageRecordingEnabled(attempt)
      ? await runWithAsyncWorkResources((onAcquired) => run((release) => onAcquired({ release })))
      : await run();
    modelExecution?.assertCurrent();
    return result;
  } finally {
    input.continuation = undefined;
    modelExecution?.release();
  }
}

async function runEmbeddedAttemptOwned(
  input: EmbeddedRunAttemptInternalParams,
  retainToolCleanup: (release: () => Promise<void>) => void,
  resourceAbortSignal: AbortSignal | undefined,
  retainToolUsageCleanup?: (release: () => Promise<void>) => void,
): Promise<EmbeddedRunAttemptResult> {
  let params = input;
  const runAbortController = new AbortController();
  const setup = await measureEmbeddedAgentPreparation(
    "attempt.setup",
    () => prepareEmbeddedAttemptSetup(params),
    {
      config: params.config,
    },
  );
  const {
    effectiveWorkspace,
    emitCorePluginToolStageSummary,
    prepStages,
    sandbox,
    sessionAgentId,
  } = setup;

  let restoreSkillEnv: (() => void) | undefined;
  const executionState: EmbeddedAttemptExecutionState = {
    beforeAgentRunBlockedBy: undefined,
    terminal: params.abortSignal?.aborted
      ? { kind: "aborted", source: "external" }
      : { kind: "ok" },
    trajectoryEndRecorded: false,
  };
  let emitDiagnosticRunCompleted: EmitDiagnosticRunCompleted | undefined;
  const bundleRuntimes: Pick<
    Awaited<ReturnType<typeof prepareEmbeddedAttemptBundleTools>>,
    "bundleMcpRuntime" | "bundleLspRuntime"
  > = { bundleMcpRuntime: undefined, bundleLspRuntime: undefined };
  let toolSearchCatalogRef: ToolSearchCatalogRef | undefined;
  let toolSearchCatalogApplied = false;
  let releasePreparedTools: ((reason: string) => Promise<void>) | undefined;
  let toolSearchCatalogExecutor: ToolSearchCatalogToolExecutor | undefined;
  let unsubscribeYieldTurnEnd: (() => void) | undefined;
  const sessionResources = createEmbeddedAttemptSessionResources(runAbortController.signal);
  const cleanupStep = (step: string, cleanup: () => Promise<void>) => {
    markReplyRunStep(params.replyOperation, step);
    return runOwnedAgentCleanup({
      runId: params.runId,
      sessionId: params.sessionId,
      oneShotCliRun: params.oneShotCliRun,
      step,
      cleanup,
      log,
    });
  };
  const cleanupEmbeddedPrepResourcesAfterEarlyExit = async () => {
    if (toolSearchCatalogApplied) {
      clearToolSearchCatalog({ catalogRef: toolSearchCatalogRef });
      toolSearchCatalogApplied = false;
    }
    for (const key of ["bundleMcpRuntime", "bundleLspRuntime"] as const) {
      try {
        await bundleRuntimes[key]?.dispose();
      } catch {
        recordAgentCleanupFailure();
      } finally {
        bundleRuntimes[key] = undefined;
      }
    }
  };
  const externalAbortController = createEmbeddedAttemptExternalAbortController({
    // Resource draining can end the tool generation without cancelling the
    // logical transcript authority used by later terminal-error persistence.
    abortSignal: resourceAbortSignal,
    cleanupAfterEarlyAbort: cleanupEmbeddedPrepResourcesAfterEarlyExit,
    runAbortController,
    runId: params.runId,
    state: executionState,
  });
  const prepare = createEmbeddedAttemptPreparation({
    config: params.config,
    assertCurrent: externalAbortController.throwIfFired,
  });
  const assertActiveRun = resolveAdmittedRunActiveAssertion(
    params.admittedRunContext,
    params.abortSignal,
  );
  try {
    if (retainToolUsageCleanup) {
      const recorder = createRunToolUsageRecorder({
        agentId: sessionAgentId,
        runId: params.runId,
        config: params.config,
        sessionKey: params.sessionKey,
        log,
      });
      params = { ...params, toolUsageRecorder: recorder };
      if (recorder) {
        retainToolUsageCleanup(() => recorder.settle());
      }
    }
    const preparedSkills = await prepare("attempt.skills", () =>
      prepareEmbeddedSkills({
        assertCurrent: () => {
          externalAbortController.throwIfFired();
          assertActiveRun?.();
        },
        includeCodeModeSkills: true,
        attempt: params,
        effectiveWorkspace,
        sandbox,
        sessionAgentId,
      }),
    );
    restoreSkillEnv = preparedSkills.restoreSkillEnv;
    const {
      codeModeSkills,
      installedSkills,
      skillReadResources,
      skillUsagePaths,
      skillsPrompt,
      skillsSnapshotForRun,
    } = preparedSkills;
    if (params.skillsSnapshot?.librarySelections?.length && sandbox?.enabled) {
      const remapped = remapSkillReferencePaths(params.prompt, skillUsagePaths);
      if (remapped !== params.prompt) {
        params = {
          ...params,
          prompt: remapped,
          transcriptPrompt: params.transcriptPrompt ?? params.prompt,
        };
      }
    }
    prepStages.mark("skills");

    const isRawModelRun = params.modelRun === true || params.promptMode === "none";
    const activeContextEngine = isRawModelRun ? undefined : params.contextEngine;
    if (activeContextEngine && activeContextEngine.info.id !== "legacy") {
      assertContextEngineHostSupport({
        contextEngine: activeContextEngine,
        operation: "agent-run",
        host: OPENCLAW_EMBEDDED_CONTEXT_ENGINE_HOST,
      });
    }
    const resolveActiveContextEnginePluginId = () =>
      resolveContextEngineOwnerPluginId(activeContextEngine);
    const agentDir = params.agentDir ?? resolveAgentDir(params.config ?? {}, sessionAgentId);
    const { diagnosticTrace, runTrace, emitCompleted } = startEmbeddedAttemptDiagnostics(params);
    emitDiagnosticRunCompleted = emitCompleted;
    const corePluginToolStages = createStageTimingTracker(Date.now);
    const executeCatalogTool = (
      toolParams: Parameters<ToolSearchCatalogToolExecutor>[0],
      surface: "Tool Search" | "Code Mode",
    ) => {
      if (!toolSearchCatalogExecutor) {
        throw new Error(`${surface} catalog executor is unavailable for this run.`);
      }
      return toolSearchCatalogExecutor(toolParams);
    };
    const flush =
      params.trigger === "memory" && !isRawModelRun
        ? prepareMemoryFlushPrefix(params, sessionAgentId)
        : undefined;
    let readSuppliedFiles: ReadSuppliedFiles | undefined;
    const preparedToolBase = await prepare("attempt.tool-base", () =>
      prepareEmbeddedAttemptToolBase({
        agentDir,
        attempt: {
          ...params,
          ...flush,
          toolBindings: {
            ...params.toolBindings,
            knowledge_read_supplied_files: (...args: Parameters<ReadSuppliedFiles>) =>
              readSuppliedFiles?.(...args),
          },
        },
        setup,
        markCoreToolStage: (name) => corePluginToolStages.mark(name),
        onYield: (message, acknowledgment, messageWaitRegistered, options) => {
          conditionalYield = yieldDetected
            ? conditionalYield && options?.conditional === true
            : options?.conditional === true;
          yieldDetected = true;
          yieldMessage = message;
          yieldAcknowledgment = acknowledgment;
          yieldMessageWaitRegistered = messageWaitRegistered;
          yieldResumesInPlace = options?.resumesInPlace === true;
          // An armed command still resumes the chat if a later yield of this turn arms none.
          yieldExecWakeArmed ||= options?.execWakeArmed === true;
          if (options?.terminal) {
            runAbortController.abort(options.terminal);
            abortTerminalYield?.(options.terminal);
          }
        },
        runAbortController,
        runTrace,
        skillUsagePaths,
        skillReadResources,
        skillsSnapshot: skillsSnapshotForRun,
        codeModeSkills,
        installedSkills,
        reviewTranscript: sessionResources.reviewTranscript,
        toolSearchCatalogExecutor: (toolParams) => executeCatalogTool(toolParams, "Tool Search"),
      }),
    );
    toolSearchCatalogRef = preparedToolBase.toolSearchCatalogRef;
    const {
      codeModeControlsEnabledForRun,
      toolSearchControlsEnabledForRun,
      toolSearchConfig,
      toolSearchRuntimeConfig,
      toolsEnabled,
      toolsRaw,
    } = preparedToolBase;
    // A direct-only (or Code Mode) pin must list every surviving flush tool. Check
    // the built tools: a write-only policy need not have a pinned read declaration.
    if (
      flush &&
      (toolSearchControlsEnabledForRun ||
        toolsRaw.every((tool) => flush.memoryFlushPin.tools.some((pin) => pin.name === tool.name)))
    ) {
      params = { ...params, ...flush };
    }
    releasePreparedTools = preparedToolBase.releaseTools;
    prepStages.mark("core-plugin-tools");
    emitCorePluginToolStageSummary("core-plugin-tools", corePluginToolStages.snapshot());
    const preparedBootstrap = await prepare("attempt.bootstrap", () =>
      prepareEmbeddedAttemptBootstrap({
        attempt: params,
        setup,
        hasReadTool: toolsEnabled && toolsRaw.some((tool) => tool.name === "read"),
        isRawModelRun,
      }),
    );
    let yieldDetected = false;
    let conditionalYield = false;
    const runtimeRefresh = captureAgentPluginRuntimeRefresh();
    let yieldMessage: string | null = null;
    let yieldAcknowledgment: string | undefined;
    let yieldMessageWaitRegistered: boolean | undefined;
    let yieldResumesInPlace = false;
    let yieldExecWakeArmed = false;
    let yieldAbortSettled: Promise<void> | null = null;
    let abortTerminalYield: ((reason: unknown) => void) | undefined;
    const preparedBundleTools = await prepare("attempt.bundle-tools", () =>
      prepStages.measure("bundle-tools", () =>
        prepareEmbeddedAttemptBundleTools({
          agentDir,
          attempt: params,
          setup,
          isRawModelRun,
          preparedToolBase,
        }),
      ),
    );
    bundleRuntimes.bundleMcpRuntime = preparedBundleTools.bundleMcpRuntime;
    bundleRuntimes.bundleLspRuntime = preparedBundleTools.bundleLspRuntime;
    const { clientTools, uncompactedEffectiveTools } = preparedBundleTools;
    // Catalog preparation registers global run state before tool projection and
    // diagnostics, so arm cleanup before either can fail and leak the catalog.
    toolSearchCatalogApplied = toolSearchCatalogRef !== undefined;
    const preparedToolCatalog = await prepare("attempt.tool-catalog", () =>
      prepStages.measure("tool-catalog", () =>
        prepareEmbeddedAttemptToolCatalog({
          attempt: params,
          setup,
          preparedToolBase,
          bundleTools: { clientTools, uncompactedEffectiveTools },
          abortSignal: runAbortController.signal,
          executeCodeModeTool: (toolParams) => executeCatalogTool(toolParams, "Code Mode"),
        }),
      ),
    );
    // Close the inclusive checkpoint; the owner spans exclude preparation admission.
    prepStages.mark("tool-preparation");
    corePluginToolStages.mark("bootstrap-bundle-catalog");
    logEmbeddedRunStageSummary(
      corePluginToolStages.snapshot(),
      log,
      () =>
        `[trace:embedded-run] tool preparation completed: runId=${params.runId} sessionId=${params.sessionId}`,
      { totalThresholdMs: 5_001, stageThresholdMs: Number.POSITIVE_INFINITY },
    );
    const { effectiveTools, toolSearch, toolSearchRunPlan, deferredDirectoryToolsCallable } =
      preparedToolCatalog;
    toolSearchCatalogApplied = toolSearch.catalogRegistered;
    const prepareSystemPrompt = (
      getUsageRanking: () =>
        | import("../../tool-usage-ranking.js").ToolUsageRankingSnapshot
        | undefined,
      supportsTurnInstructionReferences: boolean | undefined,
    ) =>
      prepare("attempt.system-prompt", () =>
        prepareEmbeddedAttemptSystemPrompt({
          getUsageRanking,
          supportsTurnInstructionReferences,
          activeContextEngine,
          attempt: params,
          setup,
          bootstrap: preparedBootstrap,
          capabilityToolNames: toolSearchRunPlan.capabilityToolNames,
          effectiveTools,
          isRawModelRun,
          modelToolsEnabled: toolsEnabled,
          skillsPrompt,
          codeModeActive: codeModeControlsEnabledForRun,
          webSearchUnconfigured: () => preparedToolBase.webSearchUnconfigured,
          toolSearchCatalogRef,
          toolSearchDirectoryEnabled:
            toolSearchControlsEnabledForRun && toolSearch.catalogRegistered,
          deferredToolsDirectlyCallable: deferredDirectoryToolsCallable,
          toolSearchConfig,
          toolSearchRuntimeConfig,
        }),
      );
    const sessionLock = await prepare("attempt.transcript-lifecycle", () =>
      prepareEmbeddedAttemptTranscriptLifecycle({
        attempt: params,
        runAbortController,
        externalAbortController,
      }),
    );
    try {
      const preparedSessionRuntime = await prepare("attempt.session-runtime", () =>
        prepareEmbeddedAttemptSessionRuntime({
          attempt: params,
          ...(activeContextEngine ? { activeContextEngine } : {}),
          agentDir,
          isRawModelRun,
          resolveActiveContextEnginePluginId,
          setup,
          toolBase: preparedToolBase,
          toolCatalog: preparedToolCatalog,
          bundleTools: preparedBundleTools,
          prepareSystemPrompt,
          sessionLock,
          runAbortSignal: runAbortController.signal,
          externalAbortController,
          resources: sessionResources.resources,
          onSessionYieldReady: ({ abortActiveSession, activeSession }) => {
            abortTerminalYield = (reason) => {
              yieldAbortSettled = abortActiveSession(reason);
            };
            unsubscribeYieldTurnEnd = activeSession.agent.subscribe((event) => {
              if (
                event.type !== "turn_end" ||
                !yieldDetected ||
                runAbortController.signal.aborted
              ) {
                return;
              }
              if (
                conditionalYield &&
                ((event.message.role === "assistant" &&
                  event.message.content.some(
                    (part) => part.type === "toolCall" && part.async === true,
                  )) ||
                  runtimeRefresh.requestSource() === "tool" ||
                  (params.admittedRunContext &&
                    hasCompletionMessageSessionSpawn(
                      mergeAcceptedSessionSpawnsForRun(
                        params.admittedRunContext.operationalRunInstance,
                      ),
                    )) ||
                  event.toolResults.some(
                    (result) =>
                      preparedSessionRuntime.agentSession.codeModeExecToolNames?.has(
                        result.toolName,
                      ) &&
                      isRecord(result.details) &&
                      result.details.status === "waiting",
                  ))
              ) {
                // A handoff never claims spawned children's terminal delivery. Existing
                // completion obligations, async calls and tool refreshes keep the turn; the handoff
                // still starts only after this logical reply's ownerSettlement.
                yieldDetected = false;
                conditionalYield = false;
                yieldMessage = null;
                yieldAcknowledgment = undefined;
                yieldMessageWaitRegistered = undefined;
                yieldExecWakeArmed = false;
                return;
              }
              // Keep sibling execution and authority live until their results settle.
              // An in-place resume continues this operation with the run's next turn.
              if (!yieldResumesInPlace) {
                params.replyOperation?.yield();
              }
              queueSessionsYieldInterruptMessage(activeSession);
              runAbortController.abort(SESSIONS_YIELD_ABORT_REASON);
              yieldAbortSettled = abortActiveSession(SESSIONS_YIELD_ABORT_REASON);
            });
          },
        }),
      );
      const preparedSystemPrompt = preparedSessionRuntime.systemPrompt;
      const promptToolPolicy = createPromptBuildToolPolicy({
        diagnosticIdentity: {
          agentId: sessionAgentId,
          sessionKey: params.sessionKey,
          sessionId: params.sessionId,
        },
        session: preparedSessionRuntime.agentSession.activeSession,
        effectiveTools,
        uncompactedEffectiveTools,
        tools: preparedBundleTools.tools,
        catalogRef: preparedToolBase.toolSearchCatalogRef,
        codeModeControlsEnabled: preparedToolBase.codeModeControlsEnabledForRun,
        onApplied: (surface) => {
          const allowedNames = new Set([
            ...surface.callableToolNames,
            ...surface.uncompactedEffectiveTools.map((tool) => tool.name),
          ]);
          preparedToolCatalog.applyPromptToolPolicy(allowedNames);
        },
        forceToolNames: [
          ...(preparedToolBase.forceDirectMessageTool ? ["message"] : []),
          ...(params.swarmCollector && params.swarmOutputSchema ? ["structured_output"] : []),
        ],
      });
      if (
        toolSearchRunPlan.capabilityToolNames.has("knowledge_grep") &&
        params.trigger === "user" &&
        (!params.inputProvenance || params.inputProvenance.kind === "external_user")
      ) {
        readSuppliedFiles = createSuppliedConversationFileReader({
          workspace: setup.effectiveWorkspace,
          workspaceInstructions:
            params.memoryAudience?.kind === "owner-private" ? preparedBootstrap.contextFiles : [],
          currentInput: () => {
            const latest = sessionResources.resources.getUserTranscriptContexts?.()?.at(-1);
            const recorder = latest ? latest.recorder : params.userTurnTranscriptRecorder;
            const message = recorder?.message;
            const initial = !latest || (recorder && recorder === params.userTurnTranscriptRecorder);
            if (message?.provenance && message.provenance.kind !== "external_user") {
              return undefined;
            }
            return {
              userContent: message?.content,
              media:
                (latest && readRuntimePromptMediaFacts(latest.runtimeMessage)) ??
                (initial ? params.media : undefined) ??
                (message && readPersistedMediaFacts(message)),
            };
          },
          session: preparedSessionRuntime.agentSession.activeSession,
          catalog: toolSearchCatalogRef,
          getExecutor: () =>
            promptToolPolicy.current.callableToolNames.includes("read")
              ? toolSearchCatalogExecutor
              : undefined,
          context: {
            runtime: "openclaw",
            agentId: sessionAgentId,
            runId: params.runId,
            sessionId: params.sessionId,
            sessionKey: params.sessionKey,
          },
        });
      }
      const executionResult = await runEmbeddedAttemptExecutionPhase({
        attempt: params,
        ...(activeContextEngine ? { activeContextEngine } : {}),
        agentDir,
        isRawModelRun,
        resolveActiveContextEnginePluginId,
        runAbortController,
        externalAbortController,
        prepared: {
          bootstrap: preparedBootstrap,
          bundleTools: preparedBundleTools,
          sessionRuntime: preparedSessionRuntime,
          systemPrompt: preparedSystemPrompt,
          toolBase: preparedToolBase,
          toolCatalog: preparedToolCatalog,
          promptToolPolicy,
        },
        sessionLock,
        setup,
        diagnostics: { diagnosticTrace, runTrace },
        state: executionState,
        lifecycle: {
          applyPermissionMode: (mode, revokeApprovals) =>
            withRuntimeToolSchemaQuarantine(async (recordQuarantine) => {
              // Record within the current operator's synchronous authorization scope.
              params.permissionChange?.recordApplied(mode);
              await preparedToolBase.refreshPermissionMode(mode, revokeApprovals);
              preparedBundleTools.refreshTools(recordQuarantine);
              preparedToolCatalog.refreshTools(recordQuarantine);
              preparedSessionRuntime.agentSession.refreshTools();
              promptToolPolicy.refresh();
              const prepareToolPrompt = preparedSystemPrompt.prepareToolPrompt;
              preparedSessionRuntime.agentSession.setPermissionPromptPreparation(
                prepareToolPrompt
                  ? () =>
                      prepareToolPrompt(promptToolPolicy.current.effectiveTools, {
                        permissionChanged: true,
                      })
                  : undefined,
              );
            }),
          readYieldState: () => ({
            yieldAbortSettled,
            yieldDetected,
            yieldMessage,
            yieldAcknowledgment,
            yieldMessageWaitRegistered,
            yieldExecWakeArmed,
          }),
          setToolSearchCatalogExecutor: (executor) => {
            toolSearchCatalogExecutor = executor;
          },
        },
      });
      // Run-completed diagnostics carry the model's raw final-answer text for
      // content capture; the finally-phase cleanup reads it from the shared state.
      executionState.diagnosticFinalResponse = resolveDiagnosticModelContentCapturePolicy(
        getRuntimeConfigSnapshot(),
      ).outputMessages
        ? resolveFinalMessageRawText(
            executionResult.currentAttemptAssistant ??
              executionResult.currentAttemptCompletedAssistant,
          )
        : undefined;
      // Read catalog counters before the finally-phase cleanup clears the
      // run-scoped catalog session; afterwards the counts are gone.
      const catalogSession = toolSearchCatalogRef?.current;
      const providerRetry =
        preparedSessionRuntime.agentSession.settingsManager.getProviderRetrySettings();
      return {
        ...executionResult,
        codeModeEngaged: codeModeControlsEnabledForRun,
        providerRetryMaxRetries: providerRetry.maxRetries,
        providerRequestTimeoutExplicit:
          providerRetry.timeoutMs !== undefined || params.model.requestTimeoutMs !== undefined,
        providerRetryMaxDelayMs: providerRetry.maxRetryDelayMs,
        ...(catalogSession
          ? {
              bridgeCalls: {
                search: catalogSession.searchCount,
                describe: catalogSession.describeCount,
                call: catalogSession.callCount,
              },
            }
          : {}),
      };
    } finally {
      unsubscribeYieldTurnEnd?.();
      unsubscribeYieldTurnEnd = undefined;
      // Retained tool callbacks must not keep the history after cleanup settles.
      const releasedResources = sessionResources.takeForCleanup();
      // Transfer resources to the session cleanup owner before awaiting it. A
      // bounded timeout must not let outer early-exit cleanup dispose them twice.
      const sessionBundleRuntimes = { ...bundleRuntimes };
      bundleRuntimes.bundleMcpRuntime = undefined;
      bundleRuntimes.bundleLspRuntime = undefined;
      toolSearchCatalogApplied = false;
      await cleanupStep("embedded-session", () =>
        cleanupEmbeddedAttemptSessionPhase({
          attempt: params,
          ...releasedResources,
          transcriptLifecycle: sessionLock.transcriptLifecycle,
          ...sessionBundleRuntimes,
          toolSearchCatalogRef,
          trajectoryEndRecorded: executionState.trajectoryEndRecorded,
          deferredLifecycleOwner: executionState.deferredLifecycleOwner,
          emitDiagnosticRunCompleted,
          state: executionState,
        }),
      );
    }
  } catch (cause) {
    let error = cause;
    // An abort-aware preparation can reject before the next cancellation checkpoint.
    try {
      externalAbortController.throwIfFired();
    } catch (abortError) {
      error = abortError;
    }
    // Preparation can fail before execution records a terminal outcome.
    if (executionState.terminal.kind === "ok") {
      executionState.terminal = { kind: "failed", source: "precheck", error };
    }
    const terminalOutcome = buildAgentRunTerminalOutcomeFromAttempt({
      terminal: executionState.terminal,
      abortSignal: params.abortSignal,
    });
    if (terminalOutcome.status === "timeout") {
      throw new AgentRunTerminalOutcomeError(error, terminalOutcome);
    }
    throw error;
  } finally {
    // The logical run owns retry history; settled attempt callbacks need none of it.
    params.continuation = undefined;
    input.continuation = undefined;
    const resolveCleanupReason = () => {
      const terminal = projectAgentRunAttemptTerminal(executionState.terminal);
      return terminal.timedOut ||
        terminal.timedOutDuringCompaction ||
        terminal.timedOutDuringToolExecution
        ? "timeout"
        : terminal.aborted
          ? "cancel"
          : terminal.failed
            ? "error"
            : "completion";
    };
    const releaseTools = async () => {
      const cleanupReason = resolveCleanupReason();
      try {
        await cleanupStep("embedded-registered-resources", async () => {
          try {
            await releasePreparedTools?.(cleanupReason);
            releasePreparedTools = undefined;
            toolSearchCatalogExecutor = undefined;
          } catch {
            recordAgentCleanupFailure();
          }
        });
      } finally {
        setup[Symbol.dispose]();
        externalAbortController.dispose();
      }
    };
    if (resolveCleanupReason() === "completion") {
      // Accepted tool work can still own a caller-authorized commit after the
      // native reply. Keep its generation and genuine abort listener live until
      // that work settles, without joining the independently owned payload.
      retainToolCleanup(releaseTools);
    } else {
      await releaseTools();
    }
    clearToolActivityRun(params.runId);
    try {
      await cleanupStep("embedded-preparation", cleanupEmbeddedPrepResourcesAfterEarlyExit);
    } catch (cleanupErr) {
      recordAgentCleanupFailure();
      log.warn(
        `failed to clean up embedded prep resources after early attempt exit: runId=${params.runId} ${String(cleanupErr)}`,
      );
    }
    const terminal = projectAgentRunAttemptTerminal(executionState.terminal);
    emitDiagnosticRunCompleted?.(
      terminal.aborted ? "aborted" : "error",
      terminal.promptError ?? new Error("run exited before diagnostic completion"),
    );
    restoreSkillEnv?.();
  }
}
