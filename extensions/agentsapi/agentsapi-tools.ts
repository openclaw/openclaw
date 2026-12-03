import type { AgentToolParam } from "openai/resources/beta/agents/agents";
import { resolveStoredSessionPermissionPolicy } from "openclaw/plugin-sdk/agent-harness-attempt-runtime";
import {
  applyEmbeddedAttemptToolsAllow,
  buildAgentHookContextChannelFields,
  buildEmbeddedAttemptToolRunContext,
  createAgentToolResultMiddlewareRunner,
  embeddedAgentLog,
  extractMessagingToolSend,
  extractMessagingToolSendResult,
  extractToolErrorMessage,
  finalizeAgentToolAvailability,
  finalizeToolTerminalPresentation,
  formatToolExecutionErrorMessage,
  getBeforeToolCallFailureDisposition,
  getPluginToolMeta,
  getPluginToolSideEffectOwnerKey,
  isDeliveredMessageToolOnlySourceReplyResult,
  isDeliveredMessagingToolResult,
  isMessagingTool,
  isReplaySafeToolCall,
  isSubagentSessionKey,
  isToolResultError,
  normalizeAgentRuntimeTools,
  projectRuntimeToolInputSchema,
  resolveAgentDir,
  resolveMessageToolSourceReplyFinal,
  resolveToolExecutionErrorKind,
  runAgentHarnessAfterToolCallHook,
  sanitizeToolResult,
  type AgentHarnessAttemptParamsV2,
  type AgentHarnessAttemptResult,
  type AnyAgentTool,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  createAgentHarnessToolExecutionBoundaryRegistry,
  collectMessagingMediaUrlsFromRecord,
  extractMessagingToolSourceReplyPayload,
  isAsyncStartedToolResult,
  readAsyncStartedTaskIds,
  normalizeAcceptedSessionSpawnResult,
  recordAgentHarnessMessagingDelivery,
  recordAgentHarnessToolResultMedia,
  type AgentHarnessMessagingDeliveryFacts,
  type AgentHarnessToolMediaFacts,
  runAgentHarnessToolInvocation,
} from "openclaw/plugin-sdk/agent-harness-tool-runtime";
import { validateJsonSchemaValue } from "openclaw/plugin-sdk/json-schema-runtime";
import { normalizeOpenAIStrictCompatSchema } from "openclaw/plugin-sdk/provider-tools";
import { asOptionalRecord, isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS,
  resolveLiveToolResultMaxChars,
  sliceToolResultTextToBudget,
} from "openclaw/plugin-sdk/text-utility-runtime";
import { textResult } from "openclaw/plugin-sdk/tool-results";
import type { AgentsApiFunctionCall, AgentsApiFunctionResult } from "./agentsapi-client.js";
import { recordAgentsApiToolTranscript } from "./agentsapi-transcript.js";

type ToolDelivery = AgentHarnessMessagingDeliveryFacts &
  AgentHarnessToolMediaFacts &
  Pick<
    AgentHarnessAttemptResult,
    "didDeliverSourceReplyViaMessageTool" | "sourceReplyDelivered" | "toolTrustedLocalMedia"
  >;

export type AgentsApiToolExecutionResult = AgentsApiFunctionResult & {
  terminate?: true;
};

export type AgentsApiToolSurface = {
  declarations: AgentToolParam.AgentToolConfigParamFunction[];
  execute: (call: AgentsApiFunctionCall) => Promise<AgentsApiToolExecutionResult>;
  delivery: ToolDelivery;
  runtimeFacts: Pick<AgentHarnessAttemptResult, "acceptedSessionSpawns">;
  toolMetas: AgentHarnessAttemptResult["toolMetas"];
  readonly lastToolError: AgentHarnessAttemptResult["lastToolError"];
};

/**
 * The function output: each text block, and a placeholder for each other block, one per line.
 * Without `withText` it is only what serialization adds, which the result bound reserves. The
 * bound never adds a block (its notice goes into a text block it keeps, and it only removes
 * others), so the reserve computed before the cut covers the output after it.
 */
function serializeFunctionOutput(content: readonly unknown[], withText = true): string {
  return content
    .map((block) =>
      isRecord(block) && block.type === "text" && typeof block.text === "string"
        ? withText
          ? block.text
          : ""
        : "[Image result omitted from Agents API function output]",
    )
    .join("\n");
}

/** Gateway functions retain host authority; shell and file tools stay in the hosted VM. */
export async function buildAgentsApiToolSurface(
  params: AgentHarnessAttemptParamsV2,
  signal: AbortSignal,
  assertCurrent: () => void,
  registerCleanup: (cleanup: (reason: string) => Promise<void>) => void,
): Promise<AgentsApiToolSurface> {
  assertCurrent();
  const agentId = params.agentId;
  if (!agentId) {
    throw new Error("Agents API tool construction requires a resolved agent ID");
  }
  const forceMessageTool =
    params.disableMessageTool !== true &&
    (params.forceMessageTool === true || params.sourceReplyDeliveryMode === "message_tool_only");
  const runContext = buildEmbeddedAttemptToolRunContext({ ...params, forceMessageTool });
  const policySessionKey = params.sandboxSessionKey ?? params.sessionKey;
  const cwd = params.cwd ?? params.workspaceDir;
  const channelId = buildAgentHookContextChannelFields({
    ...params,
    sessionKey: policySessionKey,
  }).channelId;
  const createToolSurfaceAsync = params.hostCapabilities.createToolSurfaceAsync;
  if (!createToolSurfaceAsync) {
    throw new Error("Agents API tool construction requires a current host capability");
  }
  const constructed = params.disableTools
    ? []
    : await createToolSurfaceAsync(
        {
          ...runContext,
          agentId,
          policyAgentId: params.sandboxAgentId ?? agentId,
          sessionKey: policySessionKey,
          runSessionKey: params.sessionKey !== policySessionKey ? params.sessionKey : undefined,
          sessionId: params.sessionId,
          runId: params.runId,
          config: params.config,
          agentDir: params.agentDir ?? resolveAgentDir(params.config ?? {}, agentId),
          workspaceDir: params.workspaceDir,
          cwd,
          sessionPermissionPolicy: resolveStoredSessionPermissionPolicy(
            params,
            params.workspaceDir,
          ),
          requireWorkspaceOnly: params.requireWorkspaceOnly,
          exec: { ...params.execOverrides, config: params.config, elevated: params.bashElevated },
          spawnWorkspaceDir: params.workspaceDir,
          preparedModelRuntime: params.preparedModelRuntime,
          skillsSnapshot: params.skillsSnapshot,
          authProfileStore: params.toolAuthProfileStore ?? params.authProfileStore,
          messageProvider: params.messageChannel ?? params.messageProvider,
          messageChannel: params.messageChannel,
          toolPolicyMessageProvider: params.messageProvider ?? params.messageChannel,
          channelContext: params.channelContext,
          hookChannelId: channelId,
          inboundEventKind: params.currentInboundEventKind,
          requireExplicitMessageTarget:
            params.requireExplicitMessageTarget ??
            (params.sessionKey !== undefined && isSubagentSessionKey(params.sessionKey)),
          disableMessageTool: params.disableMessageTool,
          forceMessageTool,
          ...(params.onToolResult
            ? {
                questionPrompt: {
                  send: params.onToolResult,
                  messageChannel: params.messageChannel,
                },
              }
            : {}),
          inputProvenance: params.inputProvenance,
          trustedInternalHandoff: params.trustedInternalHandoff,
          delegationCapability: params.delegationCapability,
          allowGatewaySubagentBinding: params.allowGatewaySubagentBinding,
          githubPublicationAvailable: params.githubPublicationAvailable,
          abortSignal: signal,
          onToolOutcome: params.onToolOutcome,
          isTurnTainted: params.isTurnTainted,
          allocateToolOutcomeOrdinal: params.allocateToolOutcomeOrdinal,
          registerRunCleanup: registerCleanup,
          oneShotCliRun: params.oneShotCliRun,
          modelProvider: params.model.provider,
          modelId: params.modelId,
          modelApi: params.model.api,
          modelCompat: params.model.compat,
          modelContextWindowTokens: params.contextTokenBudget ?? params.model.contextWindow,
          modelHasVision: false,
          includeToolSearchControls: false,
          toolConstructionPlan: {
            includeBaseCodingTools: false,
            includeShellTools: false,
            includeChannelTools: false,
            includeOpenClawTools: true,
            includePluginTools: true,
          },
        },
        { cwd },
      );
  assertCurrent();
  signal.throwIfAborted();
  const tools = applyEmbeddedAttemptToolsAllow(
    // Search stays native; requester yields and image generation are outside this prototype.
    constructed.filter(
      (tool) =>
        tool.name !== "web_search" &&
        tool.name !== "image_generate" &&
        tool.name !== "sessions_yield",
    ),
    runContext.runtimeToolAllowlist,
    { toolMeta: getPluginToolMeta },
  );
  const normalized = normalizeAgentRuntimeTools({
    tools,
    runtimePlan: params.runtimePlan,
    provider: params.provider,
    config: params.config,
    workspaceDir: params.workspaceDir,
    modelId: params.modelId,
    modelApi: params.model.api,
    model: params.model,
    allowProviderRuntimePluginLoad: false,
  });
  finalizeAgentToolAvailability(normalized);
  const entries = normalized
    .toSorted((a, b) => a.name.localeCompare(b.name))
    .map((tool) => {
      const projection = projectRuntimeToolInputSchema(
        normalizeOpenAIStrictCompatSchema(tool.parameters) ?? tool.parameters,
        `${tool.name}.parameters`,
      );
      if (projection.violations.length || !isRecord(projection.schema)) {
        throw new Error(`Agents API tool has an unsupported input schema: ${tool.name}`);
      }
      return {
        tool,
        schema: projection.schema,
        validationCacheKey: `agentsapi-tool-input:${tool.name}:${JSON.stringify(projection.schema)}`,
      };
    });
  const toolMap = new Map(entries.map((entry) => [entry.tool.name, entry]));
  const declarations: AgentToolParam.AgentToolConfigParamFunction[] = entries.map(
    ({ tool, schema }) => ({
      type: "function",
      name: tool.name,
      description: tool.description,
      parameters: schema,
    }),
  );
  const middleware = createAgentToolResultMiddlewareRunner({
    runtime: "agentsapi",
    agentId,
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    runId: params.runId,
  });
  const delivery: ToolDelivery = {
    didSendViaMessagingTool: false,
    messagingToolSentTexts: [],
    messagingToolSentMediaUrls: [],
    messagingToolSentTargets: [],
    messagingToolSourceReplyPayloads: [],
    toolMediaUrls: [],
  };
  const toolMetas: AgentsApiToolSurface["toolMetas"] = [];
  const runtimeFacts: AgentsApiToolSurface["runtimeFacts"] = { acceptedSessionSpawns: [] };
  let lastToolError: AgentsApiToolSurface["lastToolError"];
  const executionBoundaries = createAgentHarnessToolExecutionBoundaryRegistry();
  const contextTokens = params.contextTokenBudget ?? params.model.contextWindow;
  // Cap for strings this adapter builds after the result bound (errors, serialized output).
  const maxOutputChars =
    contextTokens === undefined
      ? DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS
      : resolveLiveToolResultMaxChars({ contextWindowTokens: contextTokens });

  return {
    declarations,
    delivery,
    runtimeFacts,
    toolMetas,
    get lastToolError() {
      return lastToolError;
    },
    execute: async (call) => {
      assertCurrent();
      signal.throwIfAborted();
      const entry = toolMap.get(call.name);
      let startedAt: number;
      let executedArgs: Record<string, unknown> = {};
      let executionBoundary: ReturnType<
        ReturnType<typeof createAgentHarnessToolExecutionBoundaryRegistry>["begin"]
      >;
      let terminalObserved = false;
      let resultObserved = false;
      let afterHookDispatched = false;
      let replaySafe = false;
      let asyncStarted = false;
      let asyncTaskIds: ReturnType<typeof readAsyncStartedTaskIds> = {};
      let sourceReplyDelivered = false;
      let terminate = false;
      const observeTerminal = (result: unknown, outcome: "success" | "failure", error?: string) => {
        if (terminalObserved) {
          return;
        }
        terminalObserved = true;
        executionBoundary.capture();
        executedArgs = executionBoundary.executedArguments;
        const ownerKey = entry ? getPluginToolSideEffectOwnerKey(entry.tool) : undefined;
        const pluginMeta = entry ? getPluginToolMeta(entry.tool) : undefined;
        const resolution = params.observeToolTerminal?.({
          toolCallId: call.call_id,
          toolName: call.name,
          arguments: executedArgs,
          result,
          outcome,
          executionStarted: executionBoundary.executionStarted,
          replaySafe:
            !asyncStarted &&
            (!pluginMeta || pluginMeta.replaySafe === true) &&
            isReplaySafeToolCall(call.name, executedArgs),
          ...(ownerKey ? { ownerMutation: { ownerKey } } : {}),
          ...(error ? { failure: { error } } : {}),
        });
        if (resolution) {
          lastToolError = resolution.lastToolError;
          if (resolution.executedArguments) {
            executedArgs = resolution.executedArguments;
          }
          replaySafe = ["not_started", "read_completed", "failed_no_effect"].includes(
            resolution.effectReceipt.state,
          );
        }
      };
      const finishPresentation = (
        result: Awaited<ReturnType<AnyAgentTool["execute"]>>,
        isError: boolean,
      ) => {
        if (resultObserved) {
          return;
        }
        resultObserved = true;
        toolMetas.push({
          toolName: call.name,
          toolCallId: call.call_id,
          isError,
          replaySafe,
          ...(asyncStarted ? { asyncStarted: true, ...asyncTaskIds } : {}),
          ...(terminate ? { terminate: true } : {}),
        });
        try {
          params.onAgentToolResult?.({
            toolName: call.name,
            result: sanitizeToolResult(result),
            isError,
          });
        } catch (error) {
          embeddedAgentLog.warn(
            `Agents API tool result observer failed: ${formatToolExecutionErrorMessage(error, "Unknown error")}`,
          );
        }
        try {
          finalizeToolTerminalPresentation({
            toolCallId: call.call_id,
            runId: params.runId,
            toolName: call.name,
            result,
            isError,
            observer: params.onToolOutcome,
          });
        } catch (error) {
          embeddedAgentLog.warn(
            `Agents API tool presentation observer failed: ${formatToolExecutionErrorMessage(error, "Unknown error")}`,
          );
        }
      };
      const dispatchAfterHook = (result?: unknown, error?: string) => {
        if (afterHookDispatched) {
          return;
        }
        afterHookDispatched = true;
        void runAgentHarnessAfterToolCallHook({
          runId: params.runId,
          agentId,
          sessionId: params.sessionId,
          sessionKey: params.sessionKey,
          channelId,
          toolName: call.name,
          toolCallId: call.call_id,
          startArgs: executedArgs,
          ...(result !== undefined ? { result } : {}),
          ...(error ? { error } : {}),
          startedAt,
        }).catch((failure: unknown) => {
          embeddedAgentLog.warn(
            `Agents API after-tool hook failed: ${formatToolExecutionErrorMessage(failure, "Unknown error")}`,
          );
        });
      };
      const messagingContext = {
        config: params.config,
        currentChannelId: params.currentChannelId,
        currentMessagingTarget: params.currentMessagingTarget,
        currentThreadId: params.currentThreadTs,
        currentMessageId: params.currentMessageId,
        replyToMode: params.replyToMode,
        hasRepliedRef: params.hasRepliedRef ? { value: params.hasRepliedRef.value } : undefined,
      };
      const { transcriptResult, ...nativeResult } = await runAgentHarnessToolInvocation<
        AgentsApiFunctionResult & {
          transcriptResult: Awaited<ReturnType<AnyAgentTool["execute"]>>;
        }
      >({
        tool: entry?.tool,
        unavailableToolMessage: `OpenClaw tool is not available for this turn: ${call.name}`,
        call: {
          toolCallId: call.call_id,
          toolName: call.name,
          arguments: call.arguments,
          turnId: call.turn_id,
          cwd,
        },
        runId: params.runId,
        signal,
        boundaries: executionBoundaries,
        // File tools run in the hosted VM, which cannot open a Gateway file: size-only notice.
        // The bound reserves the separators and placeholders this adapter adds when it serializes.
        resultBound: {
          contextWindowTokens: contextTokens,
          spill: false,
          reservedChars: (content) => serializeFunctionOutput(content, false).length,
        },
        prepareArguments: (args) => {
          if (!isRecord(args)) {
            throw new Error(`Arguments for OpenClaw tool ${call.name} must be an object`);
          }
          return args;
        },
        assertCurrent: () => {
          assertCurrent();
          signal.throwIfAborted();
        },
        beforeExecute: async () => {
          await params.onToolStreamBoundary?.();
          assertCurrent();
          signal.throwIfAborted();
        },
        validateArguments:
          entry && getPluginToolMeta(entry.tool)?.mcp?.operation !== "tool"
            ? (value) => {
                assertCurrent();
                signal.throwIfAborted();
                const validation = validateJsonSchemaValue({
                  schema: entry.schema,
                  cacheKey: entry.validationCacheKey,
                  value,
                });
                if (!validation.ok) {
                  throw new Error(
                    `Invalid arguments for OpenClaw tool ${call.name}: ${validation.errors
                      .slice(0, 4)
                      .map((error) => error.text)
                      .join("; ")}`,
                  );
                }
              }
            : undefined,
        applyMiddleware: (event) => middleware.applyToolResultMiddleware(event),
        onExecutionResult: entry
          ? (execution) => {
              executionBoundary = execution.boundary;
              startedAt = execution.startedAt;
              executedArgs = execution.executedArguments;
              const { rawResult: raw, rawIsError } = execution;
              const tool = entry.tool;
              asyncStarted = !rawIsError && isAsyncStartedToolResult(raw);
              asyncTaskIds = asyncStarted ? readAsyncStartedTaskIds(raw) : {};
              const acceptedSpawn =
                call.name === "sessions_spawn" && !rawIsError
                  ? normalizeAcceptedSessionSpawnResult(raw)
                  : null;
              if (acceptedSpawn) {
                runtimeFacts.acceptedSessionSpawns?.push(acceptedSpawn);
              }
              sourceReplyDelivered =
                call.name === "message" &&
                asOptionalRecord(asOptionalRecord(raw.details)?.messageDelivery)
                  ?.sourceReplyDelivered === true;
              const sourceRouteDelivered = isDeliveredMessageToolOnlySourceReplyResult({
                sourceReplyDeliveryMode: params.sourceReplyDeliveryMode,
                toolName: call.name,
                args: executedArgs,
                result: raw,
                isError: rawIsError,
              });
              // An omitted final takes the run's default; cron sends do not end the turn.
              const messageFinal = resolveMessageToolSourceReplyFinal(
                executedArgs,
                params.messageToolFinalByDefault,
              );
              terminate =
                (sourceReplyDelivered && messageFinal) ||
                (raw.terminate === true && !(sourceRouteDelivered && !messageFinal));
              if (sourceReplyDelivered) {
                delivery.sourceReplyDelivered = true;
              }
              if (sourceRouteDelivered || sourceReplyDelivered) {
                delivery.didDeliverSourceReplyViaMessageTool = true;
              }
              function recordDelivery(sourceReplyFinal?: boolean): void {
                const args = executedArgs;
                if (
                  isMessagingTool(tool.name) &&
                  isDeliveredMessagingToolResult({ toolName: tool.name, args, result: raw })
                ) {
                  const payload = extractMessagingToolSourceReplyPayload(raw);
                  if (payload) {
                    recordAgentHarnessMessagingDelivery({
                      facts: delivery,
                      sourceReplyPayload: payload,
                      sourceReplyFinal: messageFinal,
                    });
                  } else {
                    const routedArgs = {
                      provider: params.messageChannel ?? params.messageProvider,
                      ...args,
                    };
                    const pending = extractMessagingToolSend(
                      tool.name,
                      routedArgs,
                      messagingContext,
                    );
                    const text = ["message", "text", "content", "body"]
                      .map((key) => args[key])
                      .find(
                        (value): value is string =>
                          typeof value === "string" && value.trim().length > 0,
                      );
                    const mediaUrls = collectMessagingMediaUrlsFromRecord(args);
                    recordAgentHarnessMessagingDelivery({
                      facts: delivery,
                      messageAction: tool.name === "message" ? args.action : undefined,
                      target: pending ? extractMessagingToolSendResult(pending, raw) : undefined,
                      text,
                      mediaUrls,
                      sourceReplyFinal,
                    });
                  }
                }
                if (signal.aborted || isToolResultError(raw)) {
                  return;
                }
                const pluginMeta = getPluginToolMeta(tool);
                const trustedTools = pluginMeta
                  ? new Set(pluginMeta.trustedLocalMedia === true ? [tool.name] : [])
                  : undefined;
                // A plugin named after a core tool cannot inherit that core owner's media trust.
                const mediaToolName =
                  pluginMeta && pluginMeta.trustedLocalMedia !== true ? undefined : tool.name;
                const media = recordAgentHarnessToolResultMedia({
                  facts: delivery,
                  toolName: mediaToolName,
                  result: raw,
                  trustedLocalMediaToolNames: trustedTools,
                });
                if (!media) {
                  return;
                }
                if (
                  media.trustedLocalMedia &&
                  (!pluginMeta || pluginMeta.trustedLocalMedia === true) &&
                  media.mediaUrls.length
                ) {
                  delivery.toolTrustedLocalMedia = true;
                }
              }
              recordDelivery(sourceRouteDelivered ? messageFinal : undefined);
              // Presentation failures cannot downgrade a completed host mutation's receipt.
              observeTerminal(
                raw,
                rawIsError ? "failure" : "success",
                rawIsError ? extractToolErrorMessage(raw) : undefined,
              );
              execution.executedArguments = executedArgs;
            }
          : undefined,
        onResult: ({ result: presented, observerResult: observed, isError }) => {
          finishPresentation(observed, isError);
          assertCurrent();
          signal.throwIfAborted();
          dispatchAfterHook(presented);
          // The bound reserved this serialization's separators and placeholders; the cap here
          // never cuts a bounded result.
          const text = sliceToolResultTextToBudget(
            serializeFunctionOutput(presented.content) || "Tool completed with no text output.",
            maxOutputChars,
          );
          return {
            transcriptResult: observed,
            ...(isError
              ? { success: false as const, error: text }
              : { success: true as const, output: text }),
          };
        },
        onError: ({
          error,
          boundary,
          executedArguments,
          rawResult,
          startedAt: invocationStartedAt,
        }) => {
          executionBoundary = boundary;
          executedArgs = executedArguments;
          startedAt = invocationStartedAt;
          const message = formatToolExecutionErrorMessage(error, "OpenClaw tool failed");
          const disposition =
            getBeforeToolCallFailureDisposition(error) ??
            (signal.aborted ? "cancelled" : resolveToolExecutionErrorKind(error));
          const failed = textResult(message, { status: disposition, error: message });
          observeTerminal(rawResult ?? error, "failure", message);
          finishPresentation(failed, true);
          signal.throwIfAborted();
          assertCurrent();
          dispatchAfterHook(undefined, message);
          return {
            transcriptResult: failed,
            success: false,
            error: sliceToolResultTextToBudget(message, maxOutputChars),
          };
        },
      });
      await recordAgentsApiToolTranscript(
        params,
        call,
        transcriptResult,
        !nativeResult.success,
        assertCurrent,
      );
      return {
        ...nativeResult,
        ...(terminate ? { terminate: true as const } : {}),
      };
    },
  };
}
