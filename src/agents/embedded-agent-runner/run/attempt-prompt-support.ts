import { logDecisionToolPrefilter } from "../../../decisions/diagnostics.js";
import { emitTrustedDiagnosticEvent } from "../../../infra/diagnostic-events.js";
import {
  createChildDiagnosticTraceContext,
  type DiagnosticTraceContext,
  freezeDiagnosticTraceContext,
} from "../../../infra/diagnostic-trace-context.js";
import type { PluginHookLlmInputEvent } from "../../../plugins/hook-types.js";
import type { HookRunner } from "../../../plugins/hooks.js";
import type { ToolGrant } from "../../../shared/tool-grant.js";
import {
  type createTrajectoryRuntimeRecorder,
  toTrajectoryToolDefinitions,
} from "../../../trajectory/runtime.js";
import { getToolDefinitionSource } from "../../agent-tool-definition-adapter.js";
import type { createCacheTrace } from "../../cache-trace.js";
import {
  CODE_MODE_EXEC_TOOL_NAME,
  CODE_MODE_WAIT_TOOL_NAME,
} from "../../code-mode-control-tools.js";
import {
  collectPluginToolRoutes,
  createAgentHarnessPromptToolPolicy,
} from "../../harness/prompt-tool-policy.js";
import type { ResolvedToolPromptFinalizer } from "../../resolved-tool-prompt.types.js";
import type { AgentMessage } from "../../runtime/index.js";
import type { AgentSession } from "../../sessions/index.js";
import { toolPolicyNames, boundToolOperations } from "../../tool-operation-identity.js";
import { normalizeToolPolicyName } from "../../tool-policy.js";
import { TOOL_SEARCH_CONTROL_TOOL_NAMES } from "../../tool-search-protocol.js";
import type { ToolSearchCatalogEntry, ToolSearchCatalogRef } from "../../tool-search.js";
import { log } from "../logger.js";
import { buildEmbeddedAgentHookContext } from "./agent-hook-context.js";
import { summarizeSessionContext } from "./attempt-context-summary.js";
import { resolvePromptSubmissionSkipReason } from "./attempt-prompt-submit.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

type NamedTool = { name: string };
type PromptBuildToolPolicyBaseline = {
  activeToolNames: readonly string[];
  catalogEntries: readonly ToolSearchCatalogEntry[];
};

/** Retains the prompt hook's cap while replacing the host-owned tool generation. */
export function createPromptBuildToolPolicy<
  TEffectiveTool extends NamedTool,
  TUncompactedTool extends NamedTool,
  TTool extends NamedTool,
>(
  params: Omit<
    Parameters<typeof applyPromptBuildToolsAllow<TEffectiveTool, TUncompactedTool, TTool>>[0],
    "baseline" | "toolsAllow"
  > & {
    onApplied?: (
      surface: ReturnType<
        typeof applyPromptBuildToolsAllow<TEffectiveTool, TUncompactedTool, TTool>
      >,
    ) => void;
  },
) {
  const captureBaseline = (): PromptBuildToolPolicyBaseline => ({
    activeToolNames: params.session.getActiveToolNames(),
    catalogEntries: [...(params.catalogRef?.current?.entries ?? [])],
  });
  let baseline = captureBaseline();
  let toolsAllow: ToolGrant | undefined;
  let decisionPruned = false;
  const current = {
    activeToolNames: [...baseline.activeToolNames],
    callableToolNames: [...baseline.activeToolNames],
    getPluginToolRoutes: () => collectPluginToolRoutes([]),
    effectiveTools: params.effectiveTools,
    uncompactedEffectiveTools: params.uncompactedEffectiveTools,
    tools: params.tools,
  };
  const applyCurrent = () => {
    Object.assign(
      current,
      applyPromptBuildToolsAllow({
        ...params,
        baseline,
        toolsAllow: decisionPruned ? [] : toolsAllow,
      }),
    );
    params.onApplied?.(current);
    return current;
  };
  const apply = (nextToolsAllow: string[] | undefined, pruneForDecision = false) => {
    const modelFacingToolsBefore = current.effectiveTools.length;
    toolsAllow = nextToolsAllow;
    decisionPruned = pruneForDecision;
    const applied = applyCurrent();
    if (decisionPruned) {
      logDecisionToolPrefilter({
        effect: "applied",
        modelFacingToolsBefore,
        modelFacingToolsAfter: applied.effectiveTools.length,
      });
    }
    return applied;
  };
  return {
    current,
    apply,
    // The session baseline includes client tools and survives prompt-level pruning.
    // Read its latest permission generation, not the previous turn's restricted surface.
    hasBaselineTools: () => baseline.activeToolNames.length > 0,
    refresh: () => {
      // A late hook must filter this generation, never restore retained callable
      // entries from the catalog that the permission owner has just revoked.
      baseline = captureBaseline();
      return applyCurrent();
    },
  };
}

export function applyResolvedToolPromptFinalizer(params: {
  prompt: string;
  activeToolNames: readonly string[];
  finalize?: ResolvedToolPromptFinalizer;
}): string {
  if (!params.finalize) {
    return params.prompt;
  }
  return params.finalize({
    prompt: params.prompt,
    messageToolAvailable: params.activeToolNames.some(
      (toolName) => normalizeToolPolicyName(toolName) === "message",
    ),
  });
}

/**
 * Applies a prompt-hook execution cap without changing the provider definitions.
 * The concrete host baseline still bounds both direct and catalog execution.
 */
export function applyPromptBuildToolsAllow<
  TEffectiveTool extends NamedTool,
  TUncompactedTool extends NamedTool,
  TTool extends NamedTool,
>(params: {
  session: Pick<AgentSession, "getActiveToolNames" | "getToolDefinition" | "setActiveToolsByName">;
  toolsAllow?: ToolGrant;
  baseline: PromptBuildToolPolicyBaseline;
  effectiveTools: TEffectiveTool[];
  uncompactedEffectiveTools: TUncompactedTool[];
  tools: TTool[];
  catalogRef?: ToolSearchCatalogRef;
  codeModeControlsEnabled: boolean;
  forceToolNames?: readonly string[];
  diagnosticIdentity?: Parameters<
    typeof createAgentHarnessPromptToolPolicy
  >[0]["diagnosticIdentity"];
}) {
  const policyInput = {
    toolsAllow: params.toolsAllow,
    forceToolNames: params.forceToolNames,
  };
  // The registry's winner owns a direct name. A shadowed native tool cannot
  // lend its plugin grant to the client definition registered in its place.
  const registeredTools = params.baseline.activeToolNames.flatMap((name) => {
    const definition = params.session.getToolDefinition(name);
    return definition ? [getToolDefinitionSource(definition) ?? definition] : [];
  });
  const promptPolicy = createAgentHarnessPromptToolPolicy({
    diagnosticIdentity: params.diagnosticIdentity,
    tools: registeredTools,
    catalogRef: params.catalogRef,
    catalogEntries: params.baseline.catalogEntries,
    codeModeControlsEnabled: params.codeModeControlsEnabled,
  }).apply(policyInput);
  // The execution cap keeps already-refused definitions on their original executor.
  // Reachable listed catalog names also survive; guidance consumes the callable list below.
  const directToolNames = promptPolicy.tools.map((tool) => tool.name);
  const allowedToolNames = [...directToolNames];
  if (
    promptPolicy.tools.some((tool) => {
      const name = normalizeToolPolicyName(tool.name);
      return params.codeModeControlsEnabled
        ? name === CODE_MODE_EXEC_TOOL_NAME || name === CODE_MODE_WAIT_TOOL_NAME
        : TOOL_SEARCH_CONTROL_TOOL_NAMES.has(name);
    })
  ) {
    allowedToolNames.push(
      ...(params.catalogRef?.current?.entries ?? []).map((entry) => entry.name),
    );
  }
  const allowedNames = new Set(allowedToolNames.map(normalizeToolPolicyName));
  const filterTools = <T extends NamedTool>(tools: T[]) =>
    createAgentHarnessPromptToolPolicy({ tools, codeModeControlsEnabled: false })
      .apply(policyInput)
      .tools.filter((tool) => allowedNames.has(normalizeToolPolicyName(tool.name)));
  const allowedUncompactedTools = filterTools(params.uncompactedEffectiveTools);
  const allowedTools = filterTools(params.tools);
  const activeToolNames = [...params.baseline.activeToolNames];
  const caps = new Map(
    promptPolicy.tools
      .filter(boundToolOperations)
      .map((tool) => [tool.name, new Set(toolPolicyNames(tool))]),
  );
  if (caps.size) {
    params.session.setActiveToolsByName(activeToolNames, directToolNames, caps);
  } else {
    params.session.setActiveToolsByName(activeToolNames, directToolNames);
  }

  return {
    activeToolNames,
    callableToolNames: promptPolicy.callableToolNames,
    getPluginToolRoutes: () =>
      collectPluginToolRoutes(promptPolicy.tools, params.catalogRef?.current?.entries),
    effectiveTools: params.effectiveTools,
    uncompactedEffectiveTools: allowedUncompactedTools,
    tools: allowedTools,
  };
}

/** Records the fully assembled prompt boundary before preflight and submission. */
type AttemptPromptObservabilityParams = Pick<
  EmbeddedRunAttemptParams,
  | "channelContext"
  | "chatId"
  | "currentChannelId"
  | "messageChannel"
  | "messageProvider"
  | "messageTo"
  | "modelId"
  | "onExecutionPhase"
  | "operation"
  | "provider"
  | "runId"
  | "senderId"
  | "sessionFile"
  | "sessionId"
  | "sessionKey"
  | "trigger"
  | "workspaceDir"
>;
type TrajectoryTool = Parameters<typeof toTrajectoryToolDefinitions>[0][number];

export function observeEmbeddedAttemptPrompt(input: {
  attempt: AttemptPromptObservabilityParams;
  cacheTrace: Pick<NonNullable<ReturnType<typeof createCacheTrace>>, "recordStage"> | null;
  contextTokenBudget: number;
  diagnosticTrace: DiagnosticTraceContext;
  effectivePrompt: string;
  effectiveTools: readonly TrajectoryTool[];
  hookAgentId: string;
  hookMessagesForCurrentPrompt: AgentMessage[];
  hookRunner: Pick<HookRunner, "hasHooks" | "runLlmInput"> | null;
  imageCount: number;
  isRawModelRun: boolean;
  llmBoundaryPromptForPrecheck: string;
  promptForModel: string;
  reserveTokens: number;
  runTrace: DiagnosticTraceContext;
  sessionMessages: AgentMessage[];
  skipPromptSubmission: boolean;
  streamStrategy: string;
  systemPromptForHook: string;
  systemPromptText?: string;
  toolSearchCompacted: boolean;
  tools: PluginHookLlmInputEvent["tools"];
  trajectoryRecorder: Pick<
    NonNullable<Awaited<ReturnType<typeof createTrajectoryRuntimeRecorder>>>,
    "recordEvent"
  > | null;
  transcriptLeafId: string | null;
  transport: AgentSession["agent"]["transport"];
  uncompactedEffectiveTools: readonly TrajectoryTool[];
}): { skipPromptSubmission: boolean } {
  const { attempt } = input;
  let skipPromptSubmission = input.skipPromptSubmission;

  if (!skipPromptSubmission) {
    input.cacheTrace?.recordStage("prompt:before", {
      prompt: input.promptForModel,
      messages: input.sessionMessages,
    });
    input.cacheTrace?.recordStage("prompt:images", {
      prompt: input.promptForModel,
      messages: input.sessionMessages,
      note: `images: prompt=${input.imageCount}`,
    });
    const trajectoryRecorder = input.trajectoryRecorder;
    if (trajectoryRecorder) {
      const providerVisibleTools = toTrajectoryToolDefinitions(input.effectiveTools);
      const trajectoryTools = input.toolSearchCompacted
        ? toTrajectoryToolDefinitions(input.uncompactedEffectiveTools)
        : providerVisibleTools;
      trajectoryRecorder.recordEvent("context.compiled", {
        systemPrompt: input.systemPromptForHook,
        prompt: input.promptForModel,
        messages: input.sessionMessages,
        tools: trajectoryTools,
        ...(input.toolSearchCompacted ? { providerVisibleTools } : {}),
        imagesCount: input.imageCount,
        streamStrategy: input.streamStrategy,
        transport: input.transport,
        transcriptLeafId: input.transcriptLeafId,
      });
    }
  }

  const promptSkipReason = skipPromptSubmission
    ? null
    : resolvePromptSubmissionSkipReason({
        prompt: input.promptForModel,
        messages: input.sessionMessages,
        imageCount: input.imageCount,
      });
  if (promptSkipReason) {
    skipPromptSubmission = true;
    const skipContext =
      `runId=${attempt.runId} sessionId=${attempt.sessionId} trigger=${attempt.trigger} ` +
      `provider=${attempt.provider}/${attempt.modelId}`;
    if (promptSkipReason === "blank_user_prompt") {
      log.warn(`embedded run prompt skipped: blank user prompt ${skipContext}`);
    } else {
      log.info(`embedded run prompt skipped: empty prompt/history/images ${skipContext}`);
    }
    input.trajectoryRecorder?.recordEvent("prompt.skipped", {
      reason: promptSkipReason,
      prompt: input.promptForModel,
      messages: input.sessionMessages,
      imagesCount: input.imageCount,
    });
  }

  const sessionSummary = summarizeSessionContext(input.sessionMessages);
  emitTrustedDiagnosticEvent({
    type: "context.assembled",
    runId: attempt.runId,
    ...(attempt.sessionKey && { sessionKey: attempt.sessionKey }),
    ...(attempt.sessionId && { sessionId: attempt.sessionId }),
    provider: attempt.provider,
    model: attempt.modelId,
    ...((attempt.messageChannel ?? attempt.messageProvider)
      ? { channel: attempt.messageChannel ?? attempt.messageProvider }
      : {}),
    trigger: attempt.trigger,
    messageCount: input.sessionMessages.length,
    historyTextChars: sessionSummary.totalTextChars,
    historyImageBlocks: sessionSummary.totalImageBlocks,
    maxMessageTextChars: sessionSummary.maxMessageTextChars,
    systemPromptChars: input.systemPromptText?.length ?? 0,
    promptChars: input.effectivePrompt.length,
    promptImages: input.imageCount,
    contextTokenBudget: input.contextTokenBudget,
    reserveTokens: input.reserveTokens,
    trace: freezeDiagnosticTraceContext(createChildDiagnosticTraceContext(input.runTrace)),
  });
  attempt.onExecutionPhase?.({
    phase: "context_assembled",
    provider: attempt.provider,
    model: attempt.modelId,
  });

  if (log.isEnabled("debug")) {
    log.debug(
      `[context-diag] pre-prompt: sessionKey=${attempt.sessionKey ?? attempt.sessionId} ` +
        `messages=${input.sessionMessages.length} roleCounts=${sessionSummary.roleCounts} ` +
        `historyTextChars=${sessionSummary.totalTextChars} ` +
        `maxMessageTextChars=${sessionSummary.maxMessageTextChars} ` +
        `historyImageBlocks=${sessionSummary.totalImageBlocks} ` +
        `systemPromptChars=${input.systemPromptText?.length ?? 0} ` +
        `promptChars=${input.effectivePrompt.length} ` +
        `promptImages=${input.imageCount} ` +
        `provider=${attempt.provider}/${attempt.modelId} sessionFile=${attempt.sessionFile}`,
    );
  }

  if (
    attempt.operation !== "settled-tool-finalization" &&
    !skipPromptSubmission &&
    !input.isRawModelRun &&
    input.hookRunner?.hasHooks("llm_input")
  ) {
    void input.hookRunner
      .runLlmInput(
        {
          runId: attempt.runId,
          sessionId: attempt.sessionId,
          provider: attempt.provider,
          model: attempt.modelId,
          systemPrompt: input.systemPromptForHook,
          prompt: input.llmBoundaryPromptForPrecheck,
          /** Gives hooks an isolated message snapshot they cannot mutate in-session. */
          historyMessages: input.hookMessagesForCurrentPrompt.map((message) =>
            structuredClone(message),
          ),
          imagesCount: input.imageCount,
          tools: input.tools,
        },
        buildEmbeddedAgentHookContext(
          attempt,
          input.hookAgentId,
          freezeDiagnosticTraceContext(input.diagnosticTrace),
        ),
      )
      .catch((err: unknown) => {
        log.warn(`llm_input hook failed: ${String(err)}`);
      });
  }

  return { skipPromptSubmission };
}
