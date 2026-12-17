import { AsyncLocalStorage } from "node:async_hooks";
import type { Tool as SdkTool, ToolResultObject } from "@microsoft/copilot-sdk";
import type {
  AnyAgentTool,
  EmbeddedRunAttemptParamsV2,
  SandboxContext,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  buildEmbeddedAttemptToolRunContext,
  extractToolErrorMessage,
  getPluginToolMeta,
  getPluginToolSideEffectOwnerKey,
  isSubagentSessionKey,
  isToolResultError,
  sanitizeToolResult,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  applyEmbeddedToolGrant,
  resolveHostToolConstructionPlan,
  type ToolGrantOptions,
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
import { loadCopilotSdk } from "./sdk-loader.js";

type OpenClawCodingToolsOptions = Parameters<
  NonNullable<EmbeddedRunAttemptParamsV2["hostCapabilities"]["createToolSurfaceAsync"]>
>[0];
type CatalogExecuteParams = Parameters<
  NonNullable<AgentHarnessToolSurfaceRuntime["toolSearchCatalogExecutor"]>
>[0];
type ScheduleToolExecution = (
  executionMode: AnyAgentTool["executionMode"],
  execute: () => Promise<ToolResultObject>,
) => Promise<ToolResultObject>;

interface CopilotSessionHolder {
  current: { abort?: () => unknown } | undefined;
}

type CopilotToolAttemptParams = Partial<Omit<EmbeddedRunAttemptParamsV2, "hostCapabilities">> &
  Pick<EmbeddedRunAttemptParamsV2, "hostCapabilities"> &
  ToolGrantOptions;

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
  pureGate?: true;
};

interface CopilotToolBridgeInput {
  allowModelTools?: boolean;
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
  sandbox?: SandboxContext | null;
  spawnWorkspaceDir: string | undefined;
  attemptParams: CopilotToolAttemptParams;
  sessionRef?: CopilotSessionHolder;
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
  const toolPlan = resolveHostToolConstructionPlan({
    disableTools: attemptParams.disableTools,
    forceMessageTool: shouldForceCopilotMessageTool(attemptParams),
    isRawModelRun: isRawCopilotModelRun(attemptParams),
    toolsAllow:
      attemptParams.exactToolGrant ??
      buildEmbeddedAttemptToolRunContext({
        ...attemptParams,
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
    executeTool: (toolParams) => executeCatalogTool(input, toolParams),
    forceMessageTool: shouldForceCopilotMessageTool(attemptParams),
    isRawModelRun: isRawCopilotModelRun(attemptParams),
    model: attemptParams.model,
    contextTokenBudget: attemptParams.contextTokenBudget,
    modelId: input.modelId,
    modelProvider: input.modelProvider,
    modelToolsEnabled: true,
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
      runtimeToolAllowlist: Array.isArray(toolSurfaceRuntime.runtimeToolAllowlist)
        ? toolSurfaceRuntime.runtimeToolAllowlist
        : toolSurfaceRuntime.runtimeToolAllowlist?.allow,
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

  const allowedSourceTools = applyEmbeddedToolGrant(
    sourceTools,
    toolSurfaceRuntime.runtimeToolAllowlist,
    { toolMeta: getPluginToolMeta },
  );
  const boundSourceTools = new Set(allowedSourceTools);
  const compactedTools = toolSurfaceRuntime.compactTools(allowedSourceTools, {
    localModelLeanApplied: true,
  });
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

  const duplicateNames = findDuplicateToolNames(exposedTools);
  if (duplicateNames.length > 0) {
    throw new Error(`[copilot-tool-bridge] duplicate tool names: ${duplicateNames.join(", ")}`);
  }

  const runInAttemptContext = AsyncLocalStorage.snapshot();
  let sequentialBarrier = Promise.resolve();
  const pendingCalls = new Set<Promise<void>>();
  let acceptingCalls = true;
  const scheduleToolExecution: ScheduleToolExecution = (executionMode, execute) => {
    if (!acceptingCalls) {
      return Promise.reject(new Error("[copilot-tool-bridge] attempt is closing"));
    }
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
    codeModeEngaged: toolSurfaceRuntime.codeModeControlsEnabled,
    promptToolPolicy: {
      requireExplicitMessageTarget: toolOptions.requireExplicitMessageTarget,
      apply: (params: { toolsAllow?: string[]; forceToolNames?: readonly string[] } = {}) => {
        const result = compactedTools.promptToolPolicy.apply(
          attemptParams.exactToolGrant
            ? { toolsAllow: params.toolsAllow }
            : {
                ...params,
                toolsAllow: buildEmbeddedAttemptToolRunContext({
                  ...attemptParams,
                  toolsAllow: params.toolsAllow,
                  forceMessageTool: shouldForceCopilotMessageTool(attemptParams),
                }).runtimeToolAllowlist,
              },
        );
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

async function buildOpenClawCodingToolsOptions(
  input: CopilotToolBridgeInput,
  toolPlan: Pick<
    ReturnType<typeof resolveHostToolConstructionPlan>,
    "includeCoreTools" | "codingToolConstructionPlan"
  > &
    Pick<OpenClawCodingToolsOptions, "runtimeToolAllowlist">,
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

  const sandboxSessionKey = a.sandboxSessionKey?.trim() || a.sessionKey?.trim() || input.sessionId;

  const liveSessionKey = a.sessionKey;
  const runSessionKey =
    liveSessionKey && liveSessionKey !== sandboxSessionKey ? liveSessionKey : undefined;

  const workspaceDir = input.workspaceDir ?? a.workspaceDir;
  const cwd = input.cwd ?? a.cwd;
  const agentDir = input.agentDir ?? a.agentDir;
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

function resolveCopilotSpill(input: CopilotToolBridgeInput) {
  const sandbox = input.sandbox;
  return sandbox?.enabled && sandbox.fsBridge
    ? { sandbox: { root: sandbox.workspaceDir, bridge: sandbox.fsBridge } }
    : { owner: resolveCopilotSpillOwner(input) };
}

function resolveCopilotSpillOwner(input: CopilotToolBridgeInput) {
  return { agentId: input.agentId, sessionId: input.sessionId };
}

async function executeBridgedTool<TResult>(params: {
  input: CopilotToolBridgeInput;
  sourceTool: AnyAgentTool;
  toolName: string;
  toolCallId: string;
  rawArgs: unknown;
  signal: AbortSignal | undefined;
  onUpdate?: Parameters<AnyAgentTool["execute"]>[3];
  parentToolCallId?: string;
  mode: "sdk" | "catalog";
  formatResult: (
    rawResult: Awaited<ReturnType<AnyAgentTool["execute"]>>,
    sdk?: Awaited<ReturnType<typeof loadCopilotSdk>>,
  ) => Promise<{
    output: TResult;
    sanitizedResult: unknown;
    isError: boolean;
  }>;
}): Promise<TResult> {
  const { input, sourceTool, toolName, toolCallId, rawArgs, signal, onUpdate, parentToolCallId } =
    params;
  const isSdk = params.mode === "sdk";
  const ownerKey = getPluginToolSideEffectOwnerKey(sourceTool);
  const ownerMutation = ownerKey ? { ownerKey } : undefined;
  const startedAt = Date.now();
  const emitHooks = async (
    resultPayload: unknown,
    isError: boolean,
    completion: CopilotToolCompletion,
  ) => {
    if (!isSdk) {
      input.attemptParams?.onAgentToolResult?.({ toolName, result: resultPayload, isError });
      await input.onToolCompleted?.(completion);
      return;
    }
    try {
      input.attemptParams.onAgentToolResult?.({ toolName, result: resultPayload, isError });
    } catch (error) {
      console.warn("[copilot-tool-bridge] onAgentToolResult handler threw; continuing", error);
    }
    try {
      void Promise.resolve(input.onToolCompleted?.(completion)).catch((error: unknown) => {
        console.warn("[copilot-tool-bridge] onToolCompleted handler threw; continuing", error);
      });
    } catch (error) {
      console.warn("[copilot-tool-bridge] onToolCompleted handler threw; continuing", error);
    }
  };
  const observeTerminal = (
    result: unknown,
    args: unknown,
    executionStarted: boolean,
    isError: boolean,
    failureError?: string,
  ) =>
    input.attemptParams?.observeToolTerminal?.({
      toolCallId,
      toolName,
      result,
      arguments: args,
      executionStarted,
      outcome: isError ? "failure" : "success",
      ...(isError ? { failure: { error: failureError ?? "tool returned an error" } } : {}),
      ...(ownerMutation ? { ownerMutation } : {}),
    });
  const recordFailure = async (
    args: unknown,
    message: string,
    error: unknown,
    executionStarted: boolean,
    alreadyObserved: boolean,
  ) => {
    const errorMessage = toCopilotToolError(error).message;
    const terminal = alreadyObserved
      ? undefined
      : observeTerminal(error, args, executionStarted, true, errorMessage);
    await emitHooks(
      sanitizeToolResult(textResult(message, { status: "failed", error: errorMessage })),
      true,
      {
        toolName,
        toolCallId,
        ...(isSdk
          ? { resultContentSource: getInternalToolResultContentSource(error) }
          : { parentToolCallId }),
        args: toToolStartArgs(terminal?.executedArguments ?? args),
        isError: true,
        error: errorMessage,
        startedAt,
      },
    );
  };
  let sdk: Awaited<ReturnType<typeof loadCopilotSdk>> | undefined;
  if (isSdk) {
    try {
      sdk = await loadCopilotSdk();
      if (typeof sdk.convertMcpCallToolResult !== "function") {
        throw new Error(
          "@microsoft/copilot-sdk is missing convertMcpCallToolResult. Reinstall @openclaw/copilot.",
        );
      }
    } catch (error) {
      const message = toCopilotToolError(error).message;
      await recordFailure(rawArgs, message, error, false, false);
      return createFailureResult(message, error) as TResult; // SAFETY: caller provides matching failure result factory
    }
    if (signal?.aborted) {
      const error = new Error("[copilot-tool-bridge] aborted before execution");
      await recordFailure(rawArgs, error.message, error, false, false);
      return createFailureResult(error.message, error) as TResult; // SAFETY: caller provides matching failure result factory
    }
  }

  let preparedArgs = rawArgs;
  let executionStarted = false;
  let executed = false;
  let terminalObserved = false;
  try {
    preparedArgs = sourceTool.prepareArguments ? sourceTool.prepareArguments(rawArgs) : rawArgs;
    executionStarted = true;
    const rawResult = await sourceTool.execute(toolCallId, preparedArgs, signal, onUpdate);
    executed = true;
    const { output, sanitizedResult, isError } = await params.formatResult(rawResult, sdk);
    const extractedError = isError ? extractToolErrorMessage(sanitizedResult) : undefined;
    const completionError = isSdk
      ? extractedError
      : isError
        ? (extractedError ?? "tool returned an error")
        : undefined;
    terminalObserved = true;
    const terminal = observeTerminal(
      rawResult,
      preparedArgs,
      true,
      isError,
      extractedError ?? "tool returned an error",
    );
    await emitHooks(sanitizedResult, isError, {
      toolName,
      toolCallId,
      ...(isSdk
        ? { resultContentSource: getInternalToolResultContentSource(rawResult) }
        : { parentToolCallId }),
      args: toToolStartArgs(terminal?.executedArguments ?? preparedArgs),
      result: sanitizedResult,
      isError,
      ...(completionError ? { error: completionError } : {}),
      ...(readToolExecutionRefusal(sourceTool.execute)?.pureGate ? { pureGate: true } : {}),
      startedAt,
    });
    return output;
  } catch (error: unknown) {
    if (isSdk) {
      if (executed) {
        throw error;
      }
      const errorMessage = toCopilotToolError(error).message;
      const message = executionStarted
        ? `[copilot-tool-bridge] tool '${toolName}' failed: ${errorMessage}`
        : `[copilot-tool-bridge] prepareArguments failed for tool '${toolName}': ${errorMessage}`;
      await recordFailure(preparedArgs, message, error, executionStarted, false);
      return createFailureResult(message, error) as TResult; // SAFETY: caller provides matching failure result factory
    }
    // Completion hooks can throw after the tool terminal outcome. Do not
    // rewrite that recorded outcome as a second, contradictory tool failure.
    await recordFailure(
      preparedArgs,
      toCopilotToolError(error).message,
      error,
      executionStarted,
      terminalObserved,
    );
    throw error;
  }
}

function convertOpenClawToolToSdkTool(
  sourceTool: AnyAgentTool,
  input: CopilotToolBridgeInput,
  scheduleToolExecution: ScheduleToolExecution,
): SdkTool {
  return {
    description: sourceTool.description,
    defer: sourceTool.catalogMode === "direct-only" ? "never" : undefined,
    handler: (args, invocation) =>
      scheduleToolExecution(sourceTool.executionMode, () =>
        executeBridgedTool({
          input,
          sourceTool,
          toolName: sourceTool.name,
          toolCallId: invocation.toolCallId,
          rawArgs: args,
          signal: input.attemptParams.abortSignal,
          mode: "sdk",
          formatResult: async (rawResult, loadedSdk) => {
            const result = await boundAgentHarnessToolResult(
              rawResult,
              input.attemptParams.contextTokenBudget ?? input.attemptParams.model?.contextWindow,
              resolveCopilotSpill(input),
            );
            const sanitizedResult = sanitizeToolResult(result);
            const isError = isToolResultError(sanitizedResult);
            return {
              output: (loadedSdk ?? (await loadCopilotSdk())).convertMcpCallToolResult({
                content: result.content,
                isError,
              }),
              sanitizedResult,
              isError,
            };
          },
        }),
      ),
    name: sourceTool.name,
    overridesBuiltInTool: true,
    parameters: sourceTool.parameters as Record<string, unknown> | undefined, // SAFETY: JSON schema object passed through to Copilot SDK
    skipPermission: true,
  };
}

async function executeCatalogTool(
  input: CopilotToolBridgeInput,
  params: CatalogExecuteParams,
): Promise<Awaited<ReturnType<AnyAgentTool["execute"]>>> {
  return executeBridgedTool({
    input,
    sourceTool: params.tool as AnyAgentTool, // SAFETY: bridged tool conforms to AnyAgentTool runtime contract
    toolName: params.toolName,
    toolCallId: params.toolCallId,
    rawArgs: params.input,
    signal: params.signal ?? input.attemptParams.abortSignal,
    onUpdate: params.onUpdate,
    parentToolCallId: params.parentToolCallId,
    mode: "catalog",
    formatResult: async (rawResult) => {
      const sanitizedResult = sanitizeToolResult(rawResult);
      return {
        output: rawResult,
        sanitizedResult,
        isError: isToolResultError(sanitizedResult),
      };
    },
  });
}

function toToolStartArgs(args: unknown): Record<string, unknown> {
  return asOptionalRecord(args) ?? { value: args };
}

function createFailureResult(message: string, error: unknown): ToolResultObject {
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
