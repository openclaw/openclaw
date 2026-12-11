import { AsyncLocalStorage } from "node:async_hooks";
import {
  convertMcpCallToolResult,
  type Tool as SdkTool,
  type ToolInvocation,
  type ToolResultObject,
} from "@github/copilot-sdk";
import type {
  AnyAgentTool,
  EmbeddedRunAttemptParamsV2,
  SandboxContext,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  applyEmbeddedAttemptToolsAllow,
  buildEmbeddedAttemptToolRunContext,
  extractToolErrorMessage,
  getPluginToolMeta,
  getPluginToolSideEffectOwnerKey,
  isSubagentSessionKey,
  isToolResultError,
  resolveEmbeddedAttemptToolConstructionPlan,
  sanitizeToolResult,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  boundAgentHarnessToolResult,
  getInternalToolResultContentSource,
  createAgentHarnessToolSurfaceRuntimeAsync,
  readToolExecutionRefusal,
  type AgentHarnessToolSurfaceRuntime,
} from "openclaw/plugin-sdk/agent-harness-tool-runtime";
import { toStringifiedError as toCopilotToolError } from "openclaw/plugin-sdk/error-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { textResult } from "openclaw/plugin-sdk/tool-results";
import { isRawCopilotModelRun } from "./attempt-mode.js";

type CreateOpenClawCodingTools =
  (typeof import("openclaw/plugin-sdk/agent-harness"))["createOpenClawCodingToolsAsync"];
type OpenClawCodingToolsOptions = NonNullable<Parameters<CreateOpenClawCodingTools>[0]>;
type CatalogExecuteParams = Parameters<
  NonNullable<AgentHarnessToolSurfaceRuntime["toolSearchCatalogExecutor"]>
>[0];
type ScheduleToolExecution = (
  executionMode: AnyAgentTool["executionMode"],
  execute: () => Promise<ToolResultObject>,
) => Promise<ToolResultObject>;

/** Populated after SDK session creation so tools built earlier can abort it on yield. */
interface CopilotSessionHolder {
  current: { abort?: () => unknown } | undefined;
}

type CopilotToolAttemptParams = Partial<Omit<EmbeddedRunAttemptParamsV2, "hostCapabilities">> &
  Pick<EmbeddedRunAttemptParamsV2, "hostCapabilities">;

type CopilotToolCompletion = {
  toolName: string;
  toolCallId: string;
  parentToolCallId?: string;
  args: Record<string, unknown>;
  result?: unknown;
  resultContentSource?: ReturnType<typeof getInternalToolResultContentSource>;
  isError: boolean;
  error?: string;
  startedAt: number;
  /** The turn refused this tool before it ran; no tool-call hook may observe it. */
  pureGate?: true;
};

interface CopilotToolBridgeInput {
  allowModelTools?: boolean;
  /** Invalidates screenshot-bound computer actions after context compaction. */
  computerContextEpoch?: {
    value: number;
    frameToolCallId?: string;
    frameImageIdentity?: string;
  };
  modelProvider: string;
  modelId: string;
  agentId: string;
  sessionId: string;
  agentDir?: string;
  workspaceDir?: string;
  cwd?: string;
  /** Prepared by the attempt owner; null or omitted means no sandbox. */
  sandbox?: SandboxContext | null;
  /**
   * Spawn workspace prepared by the attempt from the original workspace.
   * Undefined keeps normal workspace wiring for absent or rw sandboxes.
   */
  spawnWorkspaceDir: string | undefined;
  attemptParams: CopilotToolAttemptParams;
  sessionRef?: CopilotSessionHolder;
  /** Records yield before the bridge aborts the SDK session. */
  onYieldDetected?: (message?: string, acknowledgment?: string) => void;
  onToolCompleted?: (completion: CopilotToolCompletion) => void | Promise<void>;
}

interface CopilotToolBridge {
  cleanup?: () => void;
  settle?: () => Promise<void>;
  codeModeEngaged?: boolean;
  promptToolPolicy: {
    requireExplicitMessageTarget?: boolean;
    apply: (params?: { toolsAllow?: string[]; forceToolNames?: readonly string[] }) => {
      tools: SdkTool[];
      callableToolNames: string[];
      toolSchemaDirectoryPrompt?: string;
    };
  };
  sourceTools: AnyAgentTool[];
}

const EMPTY_PROMPT_TOOL_POLICY: CopilotToolBridge["promptToolPolicy"] = {
  apply: () => ({ tools: [], callableToolNames: [] }),
};

const SUPPORTED_TOOL_PROVIDERS: ReadonlySet<string> = new Set(["github-copilot"]);

export async function createCopilotToolBridge(
  input: CopilotToolBridgeInput,
): Promise<CopilotToolBridge> {
  if (!input.allowModelTools && !SUPPORTED_TOOL_PROVIDERS.has(input.modelProvider)) {
    return { codeModeEngaged: false, promptToolPolicy: EMPTY_PROMPT_TOOL_POLICY, sourceTools: [] };
  }

  const attemptParams = input.attemptParams;
  const toolPlan = resolveEmbeddedAttemptToolConstructionPlan({
    disableTools: attemptParams.disableTools,
    forceMessageTool: shouldForceCopilotMessageTool(attemptParams),
    isRawModelRun: isRawCopilotModelRun(attemptParams),
    toolsAllow: buildEmbeddedAttemptToolRunContext({
      ...attemptParams,
      toolsAllow: attemptParams.exactToolGrant ?? attemptParams.toolsAllow,
      forceMessageTool: shouldForceCopilotMessageTool(attemptParams),
    }).runtimeToolAllowlist,
  });
  if (!toolPlan.constructTools) {
    return { codeModeEngaged: false, promptToolPolicy: EMPTY_PROMPT_TOOL_POLICY, sourceTools: [] };
  }

  const toolSurfaceRuntime = await createAgentHarnessToolSurfaceRuntimeAsync({
    runtimePlan: attemptParams.runtimePlan,
    abortSignal: attemptParams.abortSignal,
    agentId: input.agentId,
    config: attemptParams.config,
    codeModeOverride: attemptParams.codeModeOverride,
    disableTools: attemptParams.disableTools,
    // Catalog calls are nested inside SDK controls; scheduling them again could
    // make a control wait for its own completion.
    executeTool: (toolParams) => executeCatalogTool(input, toolParams),
    forceMessageTool: shouldForceCopilotMessageTool(attemptParams),
    isRawModelRun: isRawCopilotModelRun(attemptParams),
    // Carries catalog compat so `tools.codeMode.enabled: "auto"` can resolve per model.
    model: attemptParams.model,
    contextTokenBudget: attemptParams.contextTokenBudget,
    modelId: input.modelId,
    modelProvider: input.modelProvider,
    modelToolsEnabled: true,
    // SDK Tool.defer only defers registered declarations; omitted catalog names
    // have no SDK handler. Use structured calls instead of promising hydration.
    supportsDeferredToolCalls: false,
    prompt: attemptParams.prompt,
    runId: attemptParams.runId,
    runtimeToolAllowlist: toolPlan.runtimeToolAllowlist,
    sessionId: input.sessionId,
    sessionKey: attemptParams.sessionKey,
    scheduledToolPolicy: attemptParams.scheduledToolPolicy,
    sourceReplyDeliveryMode: attemptParams.sourceReplyDeliveryMode,
    toolsAllow: attemptParams.exactToolGrant ?? attemptParams.toolsAllow,
    trigger: attemptParams.trigger,
  });
  const toolOptions = await buildOpenClawCodingToolsOptions(
    input,
    {
      ...toolPlan,
      runtimeToolAllowlist: toolSurfaceRuntime.runtimeToolAllowlist,
    },
    toolSurfaceRuntime,
  );

  const hostCapabilities = attemptParams.hostCapabilities;
  const bindingCwd = toolOptions.cwd ?? toolOptions.workspaceDir;
  const bindingOptions = bindingCwd ? { cwd: bindingCwd } : undefined;
  const createToolSurfaceAsync = hostCapabilities.createToolSurfaceAsync;
  if (!createToolSurfaceAsync) {
    throw new Error("Copilot tool construction requires a current host capability");
  }
  const sourceTools = await createToolSurfaceAsync(toolOptions, bindingOptions);

  const allowedSourceTools = applyEmbeddedAttemptToolsAllow(
    sourceTools,
    toolSurfaceRuntime.runtimeToolAllowlist,
    { toolMeta: getPluginToolMeta },
  );
  const boundSourceTools = new Set(allowedSourceTools);
  const compactedTools = toolSurfaceRuntime.compactTools(allowedSourceTools, {
    localModelLeanApplied: true,
  });
  // The constructor output is bound before catalog compaction so hidden tools
  // cannot outlive the attempt. Bind only controls created by compaction here;
  // rebinding retained tools would stack the before-tool hook.
  const newlyConstructedTools = compactedTools.tools.filter((tool) => !boundSourceTools.has(tool));
  const boundNewlyConstructedTools =
    newlyConstructedTools.length > 0
      ? hostCapabilities.bindToolSurface(newlyConstructedTools, bindingOptions)
      : newlyConstructedTools;
  const newlyBoundTools = new Map<AnyAgentTool, AnyAgentTool>();
  for (let index = 0; index < newlyConstructedTools.length; index += 1) {
    newlyBoundTools.set(newlyConstructedTools[index]!, boundNewlyConstructedTools[index]!);
  }
  const needsBinding = new Set(newlyConstructedTools.map((tool) => tool.name));
  const exposedTools = compactedTools.tools.map((tool) => newlyBoundTools.get(tool) ?? tool);

  // Run duplicate detection after filtering so a duplicate in a
  // suppressed tool does not fail a narrow run (PI parity: PI never
  // sees the duplicate either when the allowlist excludes it).
  const duplicateNames = findDuplicateToolNames(exposedTools);
  if (duplicateNames.length > 0) {
    throw new Error(`[copilot-tool-bridge] duplicate tool names: ${duplicateNames.join(", ")}`);
  }

  // The pooled SDK client dispatches handlers in the context of the turn that
  // opened it, whose async work scope is closed by a later turn.
  const runInAttemptContext = AsyncLocalStorage.snapshot();
  let sequentialBarrier = Promise.resolve();
  const pendingCalls = new Set<Promise<void>>();
  let acceptingCalls = true;
  const scheduleToolExecution: ScheduleToolExecution = (executionMode, execute) => {
    if (!acceptingCalls) {
      return Promise.reject(new Error("[copilot-tool-bridge] attempt is closing"));
    }
    // SDK handlers arrive independently. An exclusive call waits for earlier
    // work across the attempt and blocks later calls, regardless of tool name.
    const ready = executionMode === "sequential" ? Promise.all(pendingCalls) : sequentialBarrier;
    const run = ready.then(() => runInAttemptContext(execute));
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    pendingCalls.add(settled);
    void settled.then(() => pendingCalls.delete(settled));
    if (executionMode === "sequential") {
      sequentialBarrier = settled;
    }
    return run;
  };

  return {
    cleanup: toolSurfaceRuntime.cleanup,
    settle: async () => {
      acceptingCalls = false;
      await Promise.all(pendingCalls);
    },
    // Report the resolved auto mode, which only the tool-surface owner knows.
    codeModeEngaged: toolSurfaceRuntime.codeModeControlsEnabled,
    promptToolPolicy: {
      requireExplicitMessageTarget: toolOptions.requireExplicitMessageTarget,
      apply: (params: { toolsAllow?: string[]; forceToolNames?: readonly string[] } = {}) => {
        const result = compactedTools.promptToolPolicy.apply({
          ...params,
          toolsAllow: buildEmbeddedAttemptToolRunContext({
            ...attemptParams,
            toolsAllow: params.toolsAllow,
            forceMessageTool: shouldForceCopilotMessageTool(attemptParams),
          }).runtimeToolAllowlist,
        });
        return {
          tools: result.tools.map((tool) =>
            convertOpenClawToolToSdkTool(
              newlyBoundTools.get(tool) ??
                (needsBinding.has(tool.name)
                  ? hostCapabilities.bindToolSurface([tool], bindingOptions)[0]!
                  : tool),
              input,
              scheduleToolExecution,
            ),
          ),
          callableToolNames: result.callableToolNames,
          toolSchemaDirectoryPrompt: result.toolSchemaDirectoryPrompt,
        };
      },
    },
    sourceTools: exposedTools,
  };
}

/**
 * Bridged tools skip SDK permission prompts, so host wrappers need the complete
 * attempt context and prepared sandbox/construction policy to enforce access.
 * Missing fields here silently weaken or misapply the native harness contract.
 */
async function buildOpenClawCodingToolsOptions(
  input: CopilotToolBridgeInput,
  toolPlan: ReturnType<typeof resolveEmbeddedAttemptToolConstructionPlan>,
  toolSurfaceRuntime?: Pick<
    AgentHarnessToolSurfaceRuntime,
    | "config"
    | "includeToolSearchControls"
    | "toolSearchConfig"
    | "toolSearchCatalogRef"
    | "toolSearchCatalogExecutor"
  >,
): Promise<OpenClawCodingToolsOptions> {
  const a = input.attemptParams;

  // Sandbox policy may belong to a different key than the live session.
  const sandboxSessionKey = a.sandboxSessionKey?.trim() || a.sessionKey?.trim() || input.sessionId;

  // Keep current-session reads on the live run rather than its sandbox policy key.
  const liveSessionKey = a.sessionKey;
  const runSessionKey =
    liveSessionKey && liveSessionKey !== sandboxSessionKey ? liveSessionKey : undefined;

  const workspaceDir = input.workspaceDir ?? a.workspaceDir;
  const cwd = input.cwd ?? a.cwd;
  const agentDir = input.agentDir ?? a.agentDir;
  // Sandbox and spawn workspace are prepared by the attempt owner.
  const sandbox = input.sandbox ?? undefined;

  const model = a.model;
  const modelHasVision = model?.input?.includes("image") ?? false;
  const modelCompat = model?.compat;

  return {
    agentId: input.agentId,
    policyAgentId: a.sandboxAgentId ?? input.agentId,
    spillOwner: resolveCopilotSpillOwner(input),
    ...buildEmbeddedAttemptToolRunContext(a),
    exec: {
      ...a.execOverrides,
      elevated: a.bashElevated,
    },
    messageProvider: a.messageProvider ?? a.messageChannel,
    messageChannel: a.messageChannel,
    // Bridged tools are dispatched here, not through the embedded tool lifecycle,
    // so no tool-start handler reserves a blocking question's prompt for them.
    ...(a.onToolResult
      ? {
          questionPrompt: {
            send: a.onToolResult,
            ...(a.messageChannel ? { messageChannel: a.messageChannel } : {}),
          },
        }
      : {}),
    allowGatewaySubagentBinding: a.allowGatewaySubagentBinding,
    sessionKey: sandboxSessionKey,
    runSessionKey,
    sessionId: input.sessionId,
    runId: a.runId,
    agentDir,
    preparedModelRuntime: a.preparedModelRuntime,
    workspaceDir,
    cwd,
    sandbox,
    spawnWorkspaceDir: input.spawnWorkspaceDir,
    config: toolSurfaceRuntime?.config ?? a.config,
    skillsSnapshot: a.skillsSnapshot,
    abortSignal: a.abortSignal,
    modelProvider: input.modelProvider,
    modelId: input.modelId,
    includeCoreTools: toolPlan.includeCoreTools,
    includeToolSearchControls: toolSurfaceRuntime?.includeToolSearchControls,
    toolSearchConfig: toolSurfaceRuntime?.toolSearchConfig,
    toolSearchCatalogRef: toolSurfaceRuntime?.toolSearchCatalogRef,
    toolSearchCatalogExecutor: toolSurfaceRuntime?.toolSearchCatalogExecutor,
    runtimeToolAllowlist: toolPlan.runtimeToolAllowlist,
    toolConstructionPlan: toolPlan.codingToolConstructionPlan,
    modelCompat,
    modelApi: model?.api,
    modelContextWindowTokens: a.contextTokenBudget ?? model?.contextWindow,
    delegationCapability: a.delegationCapability,
    modelHasVision,
    requireExplicitMessageTarget:
      a.requireExplicitMessageTarget ?? isSubagentSessionKey(liveSessionKey),
    disableMessageTool: a.disableMessageTool,
    forceMessageTool: a.forceMessageTool,
    authProfileStore: a.toolAuthProfileStore ?? a.authProfileStore,
    computerContextEpoch: input.computerContextEpoch,
    onToolOutcome: a.onToolOutcome,
    isTurnTainted: a.isTurnTainted,
    onYield: (message, acknowledgment) => {
      // Record the yield before abort can settle the attempt; a callback failure
      // must not prevent interruption of the native session.
      try {
        input.onYieldDetected?.(message, acknowledgment);
      } catch (error) {
        console.warn("[copilot-tool-bridge] onYieldDetected handler threw; continuing", error);
      }
      const target = input.sessionRef?.current;
      void target?.abort?.();
    },
  };
}

/** Where a bounded result's full output goes so this run's own `read` can open it. */
function resolveCopilotSpill(input: CopilotToolBridgeInput) {
  const sandbox = input.sandbox;
  return sandbox?.enabled && sandbox.fsBridge
    ? { sandbox: { root: sandbox.workspaceDir, bridge: sandbox.fsBridge } }
    : { owner: resolveCopilotSpillOwner(input) };
}

function resolveCopilotSpillOwner(input: CopilotToolBridgeInput) {
  return { agentId: input.agentId, sessionId: input.sessionId };
}

function convertOpenClawToolToSdkTool(
  sourceTool: AnyAgentTool,
  input: CopilotToolBridgeInput,
  scheduleToolExecution: ScheduleToolExecution,
): SdkTool {
  const ownerKey = getPluginToolSideEffectOwnerKey(sourceTool);
  const ownerMutation = ownerKey ? { ownerKey } : undefined;
  const notifyToolResult = (result: unknown, isError: boolean) => {
    try {
      input.attemptParams.onAgentToolResult?.({ toolName: sourceTool.name, result, isError });
    } catch (error) {
      console.warn("[copilot-tool-bridge] onAgentToolResult handler threw; continuing", error);
    }
  };
  const notifyToolCompleted = (completion: CopilotToolCompletion) => {
    try {
      void Promise.resolve(input.onToolCompleted?.(completion)).catch((error: unknown) => {
        console.warn("[copilot-tool-bridge] onToolCompleted handler threw; continuing", error);
      });
    } catch (error) {
      console.warn("[copilot-tool-bridge] onToolCompleted handler threw; continuing", error);
    }
  };
  const failureResult = (
    executedArgs: unknown,
    invocation: ToolInvocation,
    startedAt: number,
    message: string,
    error: unknown,
    executionStarted: boolean,
  ): ToolResultObject => {
    const errorMessage = toCopilotToolError(error).message;
    const terminal = input.attemptParams.observeToolTerminal?.({
      toolCallId: invocation.toolCallId,
      toolName: sourceTool.name,
      result: error,
      arguments: executedArgs,
      executionStarted,
      outcome: "failure",
      failure: { error: errorMessage },
      ...(ownerMutation ? { ownerMutation } : {}),
    });
    notifyToolResult(
      sanitizeToolResult(textResult(message, { status: "failed", error: errorMessage })),
      true,
    );
    notifyToolCompleted({
      toolName: sourceTool.name,
      toolCallId: invocation.toolCallId,
      args: toToolStartArgs(terminal?.executedArguments ?? executedArgs),
      resultContentSource: getInternalToolResultContentSource(error),
      isError: true,
      error: errorMessage,
      startedAt,
    });
    return createFailureResult(message, error);
  };
  const executeOnce = async (
    args: unknown,
    invocation: ToolInvocation,
  ): Promise<ToolResultObject> => {
    const startedAt = Date.now();
    if (input.attemptParams.abortSignal?.aborted) {
      const error = new Error("[copilot-tool-bridge] aborted before execution");
      return failureResult(args, invocation, startedAt, error.message, error, false);
    }

    let preparedArgs;
    try {
      preparedArgs = sourceTool.prepareArguments ? sourceTool.prepareArguments(args) : args;
    } catch (error: unknown) {
      return failureResult(
        args,
        invocation,
        startedAt,
        `[copilot-tool-bridge] prepareArguments failed for tool '${sourceTool.name}': ${toCopilotToolError(error).message}`,
        error,
        false,
      );
    }

    let rawResult: Awaited<ReturnType<AnyAgentTool["execute"]>>;
    try {
      rawResult = await sourceTool.execute(
        invocation.toolCallId,
        preparedArgs,
        input.attemptParams.abortSignal,
        undefined,
      );
    } catch (error: unknown) {
      return failureResult(
        preparedArgs,
        invocation,
        startedAt,
        `[copilot-tool-bridge] tool '${sourceTool.name}' failed: ${toCopilotToolError(error).message}`,
        error,
        true,
      );
    }

    // The SDK forwards content unbounded: apply the one fresh tool-result bound here.
    const result = await boundAgentHarnessToolResult(
      rawResult,
      input.attemptParams.contextTokenBudget ?? input.attemptParams.model?.contextWindow,
      resolveCopilotSpill(input),
    );
    const sanitizedResult = sanitizeToolResult(result);
    const resultIsError = isToolResultError(sanitizedResult);
    // The SDK only marks fulfilled tool results as failures when isError is forwarded.
    const sdkResult = convertMcpCallToolResult({
      content: result.content,
      isError: resultIsError,
    });
    const resultError = resultIsError ? extractToolErrorMessage(sanitizedResult) : undefined;
    const terminal = input.attemptParams.observeToolTerminal?.({
      toolCallId: invocation.toolCallId,
      toolName: sourceTool.name,
      result: rawResult,
      arguments: preparedArgs,
      executionStarted: true,
      outcome: resultIsError ? "failure" : "success",
      ...(resultIsError ? { failure: { error: resultError ?? "tool returned an error" } } : {}),
      ...(ownerMutation ? { ownerMutation } : {}),
    });
    notifyToolResult(sanitizedResult, resultIsError);
    notifyToolCompleted({
      toolName: sourceTool.name,
      toolCallId: invocation.toolCallId,
      args: toToolStartArgs(terminal?.executedArguments ?? preparedArgs),
      result: sanitizedResult,
      resultContentSource: getInternalToolResultContentSource(rawResult),
      isError: resultIsError,
      ...(resultError ? { error: resultError } : {}),
      ...(readToolExecutionRefusal(sourceTool.execute)?.pureGate ? { pureGate: true } : {}),
      startedAt,
    });
    return sdkResult;
  };

  return {
    description: sourceTool.description,
    defer: sourceTool.catalogMode === "direct-only" ? "never" : undefined,
    handler: (args, invocation) =>
      scheduleToolExecution(sourceTool.executionMode, () => executeOnce(args, invocation)),
    name: sourceTool.name,
    // Copilot built-ins share coding-tool names. Explicit overrides keep calls
    // on OpenClaw's host-bound tools instead of rejecting registration.
    overridesBuiltInTool: true,
    parameters: sourceTool.parameters as Record<string, unknown> | undefined,
    // Host-bound tools enforce OpenClaw policy and approvals; an SDK custom-tool
    // prompt would apply a second, independent permission decision.
    skipPermission: true,
  };
}

async function executeCatalogTool(
  input: CopilotToolBridgeInput,
  params: CatalogExecuteParams,
): Promise<Awaited<ReturnType<AnyAgentTool["execute"]>>> {
  const sourceTool = params.tool as AnyAgentTool;
  const ownerKey = getPluginToolSideEffectOwnerKey(sourceTool);
  const ownerMutation = ownerKey ? { ownerKey } : undefined;
  const startedAt = Date.now();
  let preparedArgs: unknown = params.input;
  let executionStarted = false;
  let terminalObserved = false;
  try {
    preparedArgs = sourceTool.prepareArguments
      ? sourceTool.prepareArguments(params.input)
      : params.input;
    executionStarted = true;
    const result = await sourceTool.execute(
      params.toolCallId,
      preparedArgs,
      params.signal ?? input.attemptParams.abortSignal,
      params.onUpdate,
    );
    const sanitizedResult = sanitizeToolResult(result);
    const isError = isToolResultError(sanitizedResult);
    const error = isError
      ? (extractToolErrorMessage(sanitizedResult) ?? "tool returned an error")
      : undefined;
    terminalObserved = true;
    const terminal = input.attemptParams?.observeToolTerminal?.({
      toolCallId: params.toolCallId,
      toolName: params.toolName,
      result,
      arguments: preparedArgs,
      executionStarted,
      outcome: isError ? "failure" : "success",
      ...(error ? { failure: { error } } : {}),
      ...(ownerMutation ? { ownerMutation } : {}),
    });
    input.attemptParams?.onAgentToolResult?.({
      toolName: params.toolName,
      result: sanitizedResult,
      isError,
    });
    await input.onToolCompleted?.({
      toolName: params.toolName,
      toolCallId: params.toolCallId,
      parentToolCallId: params.parentToolCallId,
      args: toToolStartArgs(terminal?.executedArguments ?? preparedArgs),
      result: sanitizedResult,
      isError,
      ...(error ? { error } : {}),
      ...(readToolExecutionRefusal(sourceTool.execute)?.pureGate ? { pureGate: true } : {}),
      startedAt,
    });
    return result;
  } catch (error: unknown) {
    const message = toCopilotToolError(error).message;
    // Completion hooks can throw after the tool terminal outcome. Do not
    // rewrite that recorded outcome as a second, contradictory tool failure.
    if (!terminalObserved) {
      const terminal = input.attemptParams?.observeToolTerminal?.({
        toolCallId: params.toolCallId,
        toolName: params.toolName,
        result: error,
        arguments: preparedArgs,
        executionStarted,
        outcome: "failure",
        failure: { error: message },
        ...(ownerMutation ? { ownerMutation } : {}),
      });
      preparedArgs = terminal?.executedArguments ?? preparedArgs;
    }
    const failure = sanitizeToolResult(textResult(message, { status: "failed", error: message }));
    input.attemptParams?.onAgentToolResult?.({
      toolName: params.toolName,
      result: failure,
      isError: true,
    });
    await input.onToolCompleted?.({
      toolName: params.toolName,
      toolCallId: params.toolCallId,
      parentToolCallId: params.parentToolCallId,
      args: toToolStartArgs(preparedArgs),
      isError: true,
      error: message,
      startedAt,
    });
    throw error;
  }
}

function toToolStartArgs(args: unknown): Record<string, unknown> {
  return asOptionalRecord(args) ?? { value: args };
}

function createFailureResult(message: string, error: unknown): ToolResultObject {
  // Copilot's ToolResultObject.error accepts a string (SDK dist/types.d.ts).
  // Serialize the message explicitly; Error.message is not enumerable.
  return {
    error: toCopilotToolError(error).message,
    resultType: "failure",
    textResultForLlm: message,
  };
}

export function shouldForceCopilotMessageTool(params: CopilotToolAttemptParams): boolean {
  if (params.disableMessageTool === true) {
    return false;
  }
  return params.forceMessageTool === true || params.sourceReplyDeliveryMode === "message_tool_only";
}

function findDuplicateToolNames(sourceTools: AnyAgentTool[]): string[] {
  const counts = new Map<string, number>();
  for (const sourceTool of sourceTools) {
    counts.set(sourceTool.name, (counts.get(sourceTool.name) ?? 0) + 1);
  }
  return [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([name]) => name)
    .toSorted();
}
