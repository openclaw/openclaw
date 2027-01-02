import { didModelStaySilent } from "../embedded-agent-runner/run/attempt-terminal-evidence.js";
import type { EmbeddedRunAttemptInternalParams } from "../embedded-agent-runner/run/internal-params.js";
import type { EmbeddedRunAttemptParams } from "../embedded-agent-runner/run/types.js";
import { runHostPreparedIsolatedCompletion } from "../host-prepared-isolated-completion.js";
import { BUILTIN_AGENT_HARNESS_METADATA } from "./builtin-openclaw-metadata.js";
import { SilentSettledTurnFinalizationError } from "./settled-turn-finalization-outcome.js";
import { projectSettledTurnFinalizationAttemptResult } from "./settled-turn-finalization-result.js";
import { harnessSupportsTurnScopedToolRestrictions } from "./types.js";
import type {
  AgentHarnessAttemptParamsV2,
  AgentHarnessSettledTurnFinalizationAttemptParams,
  AgentHarnessV2,
} from "./types.js";

const builtInOpenClawHarnesses = new WeakSet<object>();

function buildRestrictedFinalizationAttempt(
  attempt: AgentHarnessSettledTurnFinalizationAttemptParams<AgentHarnessAttemptParamsV2>,
): EmbeddedRunAttemptInternalParams {
  const internalAttempt =
    attempt as AgentHarnessSettledTurnFinalizationAttemptParams<AgentHarnessAttemptParamsV2> &
      Pick<EmbeddedRunAttemptParams, "admittedRunContext" | "replyOperation">;
  return {
    admittedRunContext: internalAttempt.admittedRunContext,
    replyOperation: internalAttempt.replyOperation,
    toolAuthorityFingerprint: attempt.toolAuthorityFingerprint,
    sessionId: attempt.sessionId,
    sessionKey: attempt.sessionKey,
    sessionTarget: attempt.sessionTarget,
    lifecycleGeneration: attempt.lifecycleGeneration,
    promptCacheKey: attempt.promptCacheKey,
    sandboxSessionKey: attempt.sandboxSessionKey,
    agentId: attempt.agentId,
    workspaceDir: attempt.workspaceDir,
    cwd: attempt.cwd,
    agentDir: attempt.agentDir,
    config: attempt.config,
    prompt: attempt.prompt,
    timeoutMs: attempt.timeoutMs,
    runTimeoutOverrideMs: attempt.runTimeoutOverrideMs,
    runId: attempt.runId,
    abortSignal: attempt.abortSignal,
    onExecutionStarted: attempt.onExecutionStarted,
    onExecutionPhase: attempt.onExecutionPhase,
    onLaneWait: attempt.onLaneWait,
    onRunProgress: attempt.onRunProgress,
    onAgentEvent: attempt.onAgentEvent,
    deferTerminalLifecycle: attempt.deferTerminalLifecycle,
    onAttemptTimeoutArmed: attempt.onAttemptTimeoutArmed,
    onAttemptDeadlineChanged: attempt.onAttemptDeadlineChanged,
    onAttemptTimeout: attempt.onAttemptTimeout,
    onAttemptAbort: attempt.onAttemptAbort,
    preparedModelRuntime: attempt.preparedModelRuntime,
    sessionFile: attempt.sessionFile,
    sessionManager: attempt.sessionManager,
    sessionPersistence: attempt.sessionPersistence,
    prepareAssistantTranscriptMessage: attempt.prepareAssistantTranscriptMessage,
    privateCompletion: attempt.privateCompletion,
    contextTokenBudget: attempt.contextTokenBudget,
    contextWindowInfo: attempt.contextWindowInfo,
    resolvedApiKey: attempt.resolvedApiKey,
    authProfileId: attempt.authProfileId,
    authProfileIdSource: attempt.authProfileIdSource,
    provider: attempt.provider,
    modelId: attempt.modelId,
    requestedModelId: attempt.requestedModelId,
    agentHarnessId: attempt.agentHarnessId,
    runtimePlan: attempt.runtimePlan,
    model: attempt.model,
    authStorage: attempt.authStorage,
    authProfileStore: attempt.authProfileStore,
    toolAuthProfileStore: attempt.toolAuthProfileStore,
    modelRegistry: attempt.modelRegistry,
    thinkLevel: attempt.thinkLevel,
    fastMode: attempt.fastMode,
    fastModeAuto: attempt.fastModeAuto,
    operation: "settled-tool-finalization",
    disableTools: true,
    disableTrajectory: true,
    skipPreparedUserTurnMessage: true,
    suppressNextUserMessagePersistence: true,
    initialReplayState: { replayInvalid: false, hadPotentialSideEffects: false },
  };
}

export function createOpenClawAgentHarness(): AgentHarnessV2 {
  const harness: AgentHarnessV2 = {
    ...BUILTIN_AGENT_HARNESS_METADATA,
    supportsTurnScopedToolRestrictions: true,
    runAttempt: async (params) => {
      const attempt = {
        ...(params as EmbeddedRunAttemptParams),
        supportsTurnScopedToolRestrictions: harnessSupportsTurnScopedToolRestrictions(harness),
      };
      const { runEmbeddedAttempt } = await import("../embedded-agent-runner/run/attempt.js");
      return runEmbeddedAttempt(attempt);
    },
    runIsolatedCompletionV2: runHostPreparedIsolatedCompletion,
    finalizeSettledTurn: async ({ attempt, settledAttempt }) => {
      const context = settledAttempt.settledTurnFinalizationContext;
      const messages =
        context?.source === "openclaw-transcript"
          ? context.messages
          : context === undefined
            ? settledAttempt.messagesSnapshot
            : undefined;
      if (!messages) {
        throw new Error("OpenClaw finalization requires the settled attempt transcript view");
      }
      const restrictedAttempt = {
        ...buildRestrictedFinalizationAttempt(attempt),
        settledTurnFinalizationMessages: Object.freeze([...messages]),
      };
      const { runEmbeddedAttempt } = await import("../embedded-agent-runner/run/attempt.js");
      const result = await runEmbeddedAttempt(restrictedAttempt);
      if (didModelStaySilent(result) && !result.assistantTexts.some((text) => text.trim())) {
        throw new SilentSettledTurnFinalizationError("The model did not answer");
      }
      return projectSettledTurnFinalizationAttemptResult(result, {
        injectedInstruction: restrictedAttempt.prompt,
      });
    },
  };
  builtInOpenClawHarnesses.add(harness);
  return harness;
}

export function isBuiltInOpenClawAgentHarness(harness: object): boolean {
  return builtInOpenClawHarnesses.has(harness);
}
