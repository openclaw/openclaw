import { AsyncLocalStorage } from "node:async_hooks";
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
  materializeRequesterScopedMcpToolsForHarnessRun,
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
  readToolExecutionRefusal,
  normalizeAcceptedSessionSpawnResult,
  recordAgentHarnessMessagingDelivery,
  recordAgentHarnessToolResultMedia,
  type AgentHarnessMessagingDeliveryFacts,
  type AgentHarnessToolMediaFacts,
  runAgentHarnessToolInvocation,
  type ToolGrantOptions,
} from "openclaw/plugin-sdk/agent-harness-tool-runtime";
import { validateJsonSchemaValue } from "openclaw/plugin-sdk/json-schema-runtime";
import { asOptionalRecord, isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS,
  resolveLiveToolResultMaxChars,
  sliceToolResultTextToBudget,
} from "openclaw/plugin-sdk/text-utility-runtime";
import { textResult } from "openclaw/plugin-sdk/tool-results";
import { CLIENT_TOOL_PREFIX } from "./history.js";
import type { VibeClientTool } from "./server.js";

// Vibe calls client tools from generated TypeScript, so names must be identifiers.
const TOOL_NAME = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;

type ToolDelivery = AgentHarnessMessagingDeliveryFacts &
  AgentHarnessToolMediaFacts &
  Pick<
    AgentHarnessAttemptResult,
    "didDeliverSourceReplyViaMessageTool" | "sourceReplyDelivered" | "toolTrustedLocalMedia"
  >;

type VibeToolCall = { callId: string; name: string; input: unknown; toolCallId: string };
type VibeToolResult = { output: string } | { error: { message: string } };

export type VibeToolSurface = {
  nativeSearch: boolean;
  definitions: VibeClientTool[];
  execute: (call: VibeToolCall) => Promise<VibeToolResult>;
  delivery: ToolDelivery;
  runtimeFacts: Pick<AgentHarnessAttemptResult, "acceptedSessionSpawns">;
  toolMetas: AgentHarnessAttemptResult["toolMetas"];
  readonly lastToolError: AgentHarnessAttemptResult["lastToolError"];
};

function stripPrefix(name: string) {
  return name.startsWith(CLIENT_TOOL_PREFIX) ? name.slice(CLIENT_TOOL_PREFIX.length) : name;
}

function serializeOutput(content: readonly unknown[], withText = true): string {
  return content
    .map((block) =>
      isRecord(block) && block.type === "text" && typeof block.text === "string"
        ? withText
          ? block.text
          : ""
        : "[Vibe cannot receive images through tool results. Ask the user to attach the image directly to the chat.]",
    )
    .join("\n");
}

type ApprovalRequest = Parameters<
  AgentHarnessAttemptParamsV2["hostCapabilities"]["requestApproval"]
>[0];

export async function requestVibeApproval(
  params: AgentHarnessAttemptParamsV2,
  request: Omit<ApprovalRequest, "timeoutMs" | "severity" | "allowedDecisions">,
) {
  const timeoutMs = Math.min(120_000, params.timeoutMs);
  const answer = await params.hostCapabilities.requestApproval({
    ...request,
    severity: "warning",
    allowedDecisions: ["allow-once", "deny"],
    timeoutMs,
  });
  const result =
    answer?.id && answer.decision == null
      ? await params.hostCapabilities.waitForApproval({
          approvalId: answer.id,
          timeoutMs,
          signal: request.signal,
        })
      : answer;
  return result?.decision === "allow-once";
}

export async function buildVibeToolSurface(
  params: AgentHarnessAttemptParamsV2 & ToolGrantOptions,
  signal: AbortSignal,
  assertCurrent: () => void,
  registerCleanup: (cleanup: (reason: string) => Promise<void>) => void,
  managed: boolean,
  onYield: (
    message: string,
    acknowledgment?: string,
    messageWaitRegistered?: boolean,
    options?: { execWakeArmed?: true },
  ) => void,
): Promise<VibeToolSurface> {
  const agentId = params.agentId;
  if (!agentId) {
    throw new Error("Vibe tool construction requires a resolved agent ID");
  }
  const forceMessageTool =
    params.disableMessageTool !== true &&
    (params.forceMessageTool === true || params.sourceReplyDeliveryMode === "message_tool_only");
  const runContext = buildEmbeddedAttemptToolRunContext({ ...params, forceMessageTool });
  const search = params.config?.tools?.web?.search;
  const policy = params.preparedWebSearchPolicy;
  const searchAllowed =
    !params.disableTools &&
    search?.enabled !== false &&
    policy?.allowed === true &&
    (!policy.modelRef ||
      (policy.modelRef.provider === params.model.provider &&
        policy.modelRef.model === params.modelId)) &&
    (!params.toolExecutionAllow || params.toolExecutionAllow.includes("web_search")) &&
    (params.exactToolGrant
      ? params.exactToolGrant.allow.includes("web_search")
      : applyEmbeddedAttemptToolsAllow([{ name: "web_search" }], runContext.runtimeToolAllowlist)
          .length > 0);
  const nativeSearch = searchAllowed && !search?.provider?.trim();
  const policySessionKey = params.sandboxSessionKey ?? params.sessionKey;
  const cwd = params.cwd ?? params.workspaceDir;
  const channelId = buildAgentHookContextChannelFields({
    ...params,
    sessionKey: policySessionKey,
  }).channelId;
  const createToolSurfaceAsync = params.hostCapabilities.createToolSurfaceAsync;
  if (!createToolSurfaceAsync) {
    throw new Error("Vibe tool construction requires a current host capability");
  }
  const policyAgentId = params.sandboxAgentId ?? agentId;
  const agentDir = params.agentDir ?? resolveAgentDir(params.config ?? {}, agentId);
  const constructed = params.disableTools
    ? []
    : await createToolSurfaceAsync(
        {
          ...runContext,
          agentId,
          policyAgentId,
          sessionKey: policySessionKey,
          runSessionKey: params.sessionKey !== policySessionKey ? params.sessionKey : undefined,
          sessionId: params.sessionId,
          runId: params.runId,
          config: params.config,
          agentDir,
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
          modelHasVision: params.model.input.includes("image"),
          onYield,
          includeToolSearchControls: false,
          toolConstructionPlan: {
            includeBaseCodingTools: managed,
            includeShellTools: managed,
            includeChannelTools: false,
            includeOpenClawTools: true,
            includePluginTools: true,
          },
        },
        { cwd },
      );
  assertCurrent();
  const tools = applyEmbeddedAttemptToolsAllow(
    constructed.filter(
      (tool) =>
        (tool.name !== "web_search" || (searchAllowed && !nativeSearch)) &&
        (managed || tool.name !== "image_generate"),
    ),
    runContext.runtimeToolAllowlist,
    { toolMeta: getPluginToolMeta },
  );
  if (
    !params.disableTools &&
    !params.hostCapabilities.readOnly &&
    params.permissionMode !== "read-only" &&
    params.trigger !== "cron" &&
    !params.scheduledToolPolicy &&
    Object.keys(params.config?.mcp?.servers ?? {}).length
  ) {
    const { materializeStaticMcpToolsForHarnessRun, resolveCodexMcpToolOverridesForAgent } =
      await import("openclaw/plugin-sdk/codex-mcp-projection");
    const reservedToolNames = constructed.map((tool) => tool.name);
    const options = {
      storeAdmission: params.hostCapabilities,
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      agentId,
      agentDir,
      workspaceDir: params.workspaceDir,
      cfg: params.config,
      metadata: params.preparedModelRuntime?.metadataSnapshot,
      toolOverrides: resolveCodexMcpToolOverridesForAgent(params.config, {
        agentId: policyAgentId,
        toolOverrides: params.toolOverrides,
      }),
      toolsAllow: params.exactToolGrant?.allow ?? runContext.runtimeToolAllowlist,
      policyContext: {
        ...runContext,
        agentId: policyAgentId,
        config: params.config,
        sessionKey: policySessionKey,
        sessionId: params.sessionId,
        runId: params.runId,
        messageProvider: params.messageProvider ?? params.messageChannel,
        messageChannel: params.messageChannel,
        modelProvider: params.provider,
        modelId: params.modelId,
        workspaceDir: params.workspaceDir,
        cwd,
        inputProvenance: params.inputProvenance,
        trustedInternalHandoff: params.trustedInternalHandoff,
      },
      reservedToolNames,
      requestInteractiveCodexApproval: async (approval) => {
        assertCurrent();
        const approved = await requestVibeApproval(params, {
          title: `Run MCP tool ${approval.serverName}/${approval.toolName}`,
          description: "Allow this connector call once?",
          toolName: approval.safeToolName,
          toolCallId: approval.toolCallId,
          mcpTool: { server: approval.serverName, tool: approval.toolName },
          isMcpToolApprovalActive: approval.isActive,
          signal: approval.signal ?? signal,
        });
        assertCurrent();
        if (!approved) {
          throw new Error("MCP tool call was not approved");
        }
      },
    } satisfies Parameters<typeof materializeStaticMcpToolsForHarnessRun>[0];
    assertCurrent();
    const shared = await materializeStaticMcpToolsForHarnessRun(options);
    registerCleanup(shared.dispose);
    assertCurrent();
    const scoped = await materializeRequesterScopedMcpToolsForHarnessRun({
      ...options,
      requesterSenderId: params.senderId,
      agentAccountId: params.agentAccountId,
      messageChannel: params.messageChannel ?? params.messageProvider,
      reservedToolNames: [...reservedToolNames, ...shared.tools.map((tool) => tool.name)],
    });
    if (scoped) {
      registerCleanup(scoped.dispose);
    }
    assertCurrent();
    const allowed = [...shared.tools, ...(scoped?.tools ?? [])].filter(
      (tool) =>
        (!params.exactToolGrant || params.exactToolGrant.allow.includes(tool.name)) &&
        (!params.toolExecutionAllow || params.toolExecutionAllow.includes(tool.name)),
    );
    tools.push(...params.hostCapabilities.bindToolSurface(allowed, { cwd }));
  }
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
    .filter((tool) => {
      if (TOOL_NAME.test(tool.name)) {
        return true;
      }
      embeddedAgentLog.warn(`Vibe cannot expose OpenClaw tool ${tool.name}: invalid name`);
      return false;
    })
    .toSorted((a, b) => a.name.localeCompare(b.name))
    .flatMap((tool) => {
      const projection = projectRuntimeToolInputSchema(tool.parameters, `${tool.name}.parameters`);
      if (projection.violations.length || !isRecord(projection.schema)) {
        embeddedAgentLog.warn(`Vibe cannot expose OpenClaw tool ${tool.name}: unsupported schema`);
        return [];
      }
      return [
        {
          tool,
          schema: projection.schema,
          validationCacheKey: `vibe-tool-input:${tool.name}:${JSON.stringify(projection.schema)}`,
        },
      ];
    });
  const toolMap = new Map(entries.map((entry) => [entry.tool.name, entry]));
  const definitions: VibeClientTool[] = entries.map(({ tool, schema }) => ({
    namespace: "openclaw",
    name: tool.name,
    description: tool.description,
    inputSchema: schema,
    outputSchema: null,
  }));
  const delivery: ToolDelivery = {
    didSendViaMessagingTool: false,
    messagingToolSentTexts: [],
    messagingToolSentMediaUrls: [],
    messagingToolSentTargets: [],
    messagingToolSourceReplyPayloads: [],
    toolMediaUrls: [],
  };
  const toolMetas: VibeToolSurface["toolMetas"] = [];
  const runtimeFacts: VibeToolSurface["runtimeFacts"] = { acceptedSessionSpawns: [] };
  let lastToolError: VibeToolSurface["lastToolError"];
  const middleware = createAgentToolResultMiddlewareRunner({
    runtime: "vibe",
    agentId,
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    runId: params.runId,
  });
  const executionBoundaries = createAgentHarnessToolExecutionBoundaryRegistry();
  const contextTokens = params.contextTokenBudget ?? params.model.contextWindow;
  const maxOutputChars =
    contextTokens === undefined
      ? DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS
      : resolveLiveToolResultMaxChars({ contextWindowTokens: contextTokens });

  const runInAttemptContext = AsyncLocalStorage.snapshot();
  let sequentialBarrier = Promise.resolve();
  const pendingCalls = new Set<Promise<void>>();
  const schedule = (call: VibeToolCall) => {
    const name = stripPrefix(call.name);
    const sequential =
      name === "sessions_yield" || toolMap.get(name)?.tool.executionMode === "sequential";
    const ready = sequential ? Promise.all(pendingCalls) : sequentialBarrier;
    const run = ready.then(() => runInAttemptContext(() => execute(call)));
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    pendingCalls.add(settled);
    void settled.then(() => pendingCalls.delete(settled));
    if (sequential) {
      sequentialBarrier = settled;
    }
    return run;
  };

  const execute = async (call: VibeToolCall): Promise<VibeToolResult> => {
    assertCurrent();
    const name = stripPrefix(call.name);
    const entry = toolMap.get(name);
    const toolCallId = call.toolCallId || call.callId;
    let startedAt = Date.now();
    let executedArgs: Record<string, unknown> = {};
    let executionBoundary:
      | ReturnType<ReturnType<typeof createAgentHarnessToolExecutionBoundaryRegistry>["begin"]>
      | undefined;
    let terminalObserved = false;
    let resultObserved = false;
    let afterHookDispatched = false;
    let replaySafe = false;
    let asyncStarted = false;
    let asyncTaskIds: ReturnType<typeof readAsyncStartedTaskIds> = {};
    const observeTerminal = (result: unknown, outcome: "success" | "failure", error?: string) => {
      if (terminalObserved) {
        return;
      }
      terminalObserved = true;
      executionBoundary?.capture();
      executedArgs = executionBoundary?.executedArguments ?? executedArgs;
      const ownerKey = entry ? getPluginToolSideEffectOwnerKey(entry.tool) : undefined;
      const pluginMeta = entry ? getPluginToolMeta(entry.tool) : undefined;
      const resolution = params.observeToolTerminal?.({
        toolCallId,
        toolName: name,
        arguments: executedArgs,
        result,
        outcome,
        executionStarted: executionBoundary?.executionStarted ?? false,
        replaySafe:
          !asyncStarted &&
          (!pluginMeta || pluginMeta.replaySafe === true) &&
          isReplaySafeToolCall(name, executedArgs),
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
        toolName: name,
        toolCallId,
        isError,
        replaySafe,
        ...(asyncStarted ? { asyncStarted: true, ...asyncTaskIds } : {}),
      });
      try {
        params.onAgentToolResult?.({ toolName: name, result: sanitizeToolResult(result), isError });
        finalizeToolTerminalPresentation({
          toolCallId,
          runId: params.runId,
          toolName: name,
          result,
          isError,
          observer: params.onToolOutcome,
        });
      } catch (error) {
        embeddedAgentLog.warn(
          `Vibe tool result observer failed: ${formatToolExecutionErrorMessage(error, "Unknown error")}`,
        );
      }
    };
    const dispatchAfterHook = (result?: unknown, error?: string) => {
      if (afterHookDispatched || readToolExecutionRefusal(entry?.tool.execute)?.pureGate === true) {
        return;
      }
      afterHookDispatched = true;
      void runAgentHarnessAfterToolCallHook({
        runId: params.runId,
        agentId,
        sessionId: params.sessionId,
        sessionKey: params.sessionKey,
        channelId,
        toolName: name,
        toolCallId,
        startArgs: executedArgs,
        ...(result !== undefined ? { result } : {}),
        ...(error ? { error } : {}),
        startedAt,
      }).catch((failure: unknown) => {
        embeddedAgentLog.warn(
          `Vibe after-tool hook failed: ${formatToolExecutionErrorMessage(failure, "Unknown error")}`,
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
    return await runAgentHarnessToolInvocation<VibeToolResult>({
      tool: entry?.tool,
      unavailableToolMessage: `OpenClaw tool is not available for this turn: ${name}`,
      call: { toolCallId, toolName: name, arguments: call.input, cwd },
      runId: params.runId,
      signal,
      boundaries: executionBoundaries,
      resultBound: {
        contextWindowTokens: contextTokens,
        spill: false,
        reservedChars: (content) => serializeOutput(content, false).length,
      },
      prepareArguments: (args) => {
        if (!isRecord(args)) {
          throw new Error(`Arguments for OpenClaw tool ${name} must be an object`);
        }
        return args;
      },
      assertCurrent,
      beforeExecute: async () => {
        await params.onToolStreamBoundary?.();
        assertCurrent();
      },
      validateArguments:
        entry && getPluginToolMeta(entry.tool)?.mcp?.operation !== "tool"
          ? (value) => {
              const validation = validateJsonSchemaValue({
                schema: entry.schema,
                cacheKey: entry.validationCacheKey,
                value,
              });
              if (!validation.ok) {
                throw new Error(
                  `Invalid arguments for OpenClaw tool ${name}: ${validation.errors
                    .slice(0, 4)
                    .map((error) => error.text)
                    .join("; ")}`,
                );
              }
            }
          : undefined,
      applyMiddleware: (event) =>
        middleware.applyToolResultMiddleware({
          toolCallId,
          toolName: name,
          cwd,
          args: event.args,
          isError: isToolResultError(event.result),
          result: event.result,
        }),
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
              name === "sessions_spawn" && !rawIsError
                ? normalizeAcceptedSessionSpawnResult(raw)
                : null;
            if (acceptedSpawn) {
              runtimeFacts.acceptedSessionSpawns?.push(acceptedSpawn);
            }
            const sourceReplyDelivered =
              name === "message" &&
              asOptionalRecord(asOptionalRecord(raw.details)?.messageDelivery)
                ?.sourceReplyDelivered === true;
            const sourceRouteDelivered = isDeliveredMessageToolOnlySourceReplyResult({
              sourceReplyDeliveryMode: params.sourceReplyDeliveryMode,
              toolName: name,
              args: executedArgs,
              result: raw,
              isError: rawIsError,
            });
            const messageFinal = resolveMessageToolSourceReplyFinal(
              executedArgs,
              params.messageToolFinalByDefault,
            );
            if (sourceReplyDelivered) {
              delivery.sourceReplyDelivered = true;
            }
            if (sourceRouteDelivered || sourceReplyDelivered) {
              delivery.didDeliverSourceReplyViaMessageTool = true;
            }
            if (
              isMessagingTool(tool.name) &&
              isDeliveredMessagingToolResult({
                toolName: tool.name,
                args: executedArgs,
                result: raw,
              })
            ) {
              const payload = extractMessagingToolSourceReplyPayload(raw);
              if (payload) {
                recordAgentHarnessMessagingDelivery({
                  facts: delivery,
                  sourceReplyPayload: payload,
                  sourceReplyFinal: messageFinal,
                });
              } else {
                const pending = extractMessagingToolSend(
                  tool.name,
                  { provider: params.messageChannel ?? params.messageProvider, ...executedArgs },
                  messagingContext,
                );
                const text = ["message", "text", "content", "body"]
                  .map((key) => executedArgs[key])
                  .find(
                    (value): value is string =>
                      typeof value === "string" && value.trim().length > 0,
                  );
                recordAgentHarnessMessagingDelivery({
                  facts: delivery,
                  messageAction: tool.name === "message" ? executedArgs.action : undefined,
                  target: pending ? extractMessagingToolSendResult(pending, raw) : undefined,
                  text,
                  mediaUrls: collectMessagingMediaUrlsFromRecord(executedArgs),
                  sourceReplyFinal: sourceRouteDelivered ? messageFinal : undefined,
                });
              }
            }
            if (!signal.aborted && !isToolResultError(raw)) {
              const pluginMeta = getPluginToolMeta(tool);
              const media = recordAgentHarnessToolResultMedia({
                facts: delivery,
                toolName:
                  pluginMeta && pluginMeta.trustedLocalMedia !== true ? undefined : tool.name,
                result: raw,
                trustedLocalMediaToolNames: pluginMeta
                  ? new Set(pluginMeta.trustedLocalMedia === true ? [tool.name] : [])
                  : undefined,
              });
              if (
                media?.trustedLocalMedia &&
                (!pluginMeta || pluginMeta.trustedLocalMedia === true) &&
                media.mediaUrls.length
              ) {
                delivery.toolTrustedLocalMedia = true;
              }
            }
            observeTerminal(
              raw,
              rawIsError ? "failure" : "success",
              rawIsError ? extractToolErrorMessage(raw) : undefined,
            );
            execution.executedArguments = executedArgs;
          }
        : undefined,
      onResult: ({ result: presented, observerResult, isError }) => {
        finishPresentation(observerResult, isError);
        assertCurrent();
        dispatchAfterHook(presented);
        const text = sliceToolResultTextToBudget(
          serializeOutput(presented.content) || "Tool completed with no text output.",
          maxOutputChars,
        );
        return isError ? { error: { message: text } } : { output: text };
      },
      onError: ({ error, message, boundary, executedArguments, rawResult, startedAt: began }) => {
        executionBoundary = boundary;
        executedArgs = executedArguments;
        startedAt = began;
        const disposition =
          getBeforeToolCallFailureDisposition(error) ??
          (signal.aborted ? "cancelled" : resolveToolExecutionErrorKind(error));
        const failed = textResult(message, { status: disposition, error: message });
        observeTerminal(rawResult ?? error, "failure", message);
        finishPresentation(failed, true);
        dispatchAfterHook(undefined, message);
        return { error: { message } };
      },
    });
  };

  return {
    nativeSearch,
    definitions,
    execute: schedule,
    delivery,
    runtimeFacts,
    toolMetas,
    get lastToolError() {
      return lastToolError;
    },
  };
}
