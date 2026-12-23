import type { AgentToolResult } from "openclaw/plugin-sdk/agent-core";
import {
  createAgentToolResultMiddlewareRunner,
  extractMessagingToolSend,
  extractMessagingToolSendResult,
  finalizeToolTerminalPresentation,
  formatToolExecutionErrorMessage,
  getBeforeToolCallFailureDisposition,
  embeddedAgentLog,
  getChannelAgentToolMeta,
  getPluginToolMeta,
  getPluginToolSideEffectOwnerKey,
  type EmbeddedRunAttemptParamsV2 as EmbeddedRunAttemptParams,
  isDeliveredMessageToolOnlySourceReplyResult,
  isDeliveredMessagingToolResult,
  isDeliveredMessagingToolSendToCurrentSource,
  isReplaySafeToolCall,
  isToolResultError,
  isMessagingTool,
  projectPluginMessageDeliveryFact,
  readToolOperatorHint,
  resolveToolExecutionErrorKind,
  readEmbeddedMessageDeliveryFact,
  resolveMessageToolSourceReplyFinal,
  runAgentHarnessAfterToolCallHook,
  sanitizeToolResult,
  type AnyAgentTool,
  type MessagingToolSend,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  collectAgentHarnessMessagingMediaUrls,
  copyInternalToolResultState,
  createAgentHarnessToolExecutionBoundaryRegistry,
  createGatewayToolPolicyAssertion,
  extractMessagingToolSourceReplyPayload,
  getCoreTtsToolResultMediaUrls,
  normalizeAcceptedSessionSpawnResult,
  recordAgentHarnessToolResultTelemetry,
  readToolExecutionRefusal,
  runAgentHarnessToolInvocation,
  type AgentHarnessToolResultTelemetry,
  type AcceptedSessionSpawn,
  type AgentHarnessToolExecutionSnapshot,
} from "openclaw/plugin-sdk/agent-harness-tool-runtime";
import { emitTrustedDiagnosticEvent } from "openclaw/plugin-sdk/diagnostic-runtime";
import type { RemoteWorkspaceFileReader } from "openclaw/plugin-sdk/file-access-runtime";
import { getRuntimeConfigSnapshot } from "openclaw/plugin-sdk/runtime-config-snapshot";
import {
  asNonArrayRecord,
  asOptionalRecord,
  isRecord,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  computerFrameImageIdentity,
  invalidateCodexComputerFrame,
  type CodexComputerContextEpoch,
} from "./computer-context.js";
import type { CodexDynamicToolsLoading } from "./config.js";
import { createCodexAutomationsToolsAllowResolver } from "./dynamic-tool-automations-allowlist.js";
import {
  finalizeCodexToolAvailability,
  isCodexDynamicToolCallable,
  matchCodexToolDeclaration,
} from "./dynamic-tool-availability.js";
import {
  assertCodexDynamicToolInputMatchesSchema,
  createCodexDynamicToolSpecs,
  dedupeQuarantinedDynamicTools,
  omitUndeclaredTimeoutArguments,
  projectCodexDynamicTools,
  replaceSearchDeclaration,
  type CodexDynamicToolSchemaQuarantine,
  type CodexToolDescriptor,
} from "./dynamic-tool-catalog.js";
import { convertToolContents, createCodexToolResultPresentation } from "./dynamic-tool-content.js";
import {
  type CodexDynamicToolHookContextBase,
  projectCodexExecutableDynamicToolSurface,
} from "./dynamic-tool-executable-projection.js";
import {
  createFailedDynamicToolResponse,
  failedToolResult,
  type CodexDynamicToolRuntimeResponse,
} from "./dynamic-tool-response-state.js";
import {
  applyCurrentMessageProvider,
  resolveCodexToolResultSourceReply,
} from "./dynamic-tool-source-reply.js";
import type {
  CodexDynamicToolCallParams,
  CodexDynamicToolFunctionSpec,
  CodexDynamicToolSpec,
} from "./protocol.js";
import { flattenCodexDynamicToolFunctions, isJsonObject } from "./protocol.js";
import {
  prepareCodexRemoteWorkspaceMessageMedia,
  resolveCodexMediaSourceUrls,
} from "./remote-workspace-media.js";
import { resolveCodexToolAbortTerminalReason } from "./tool-abort-terminal-reason.js";

type CodexDynamicToolHookContext = CodexDynamicToolHookContextBase & {
  remoteWorkspaceRoot?: string;
  remoteWorkspaceRequestTimeoutMs?: number;
  gatewayOnlySkillDirs?: ReadonlyMap<string, string>;
  currentChannelProvider?: string;
  contextWindowTokens?: number;
  currentChannelId?: string;
  currentMessagingTarget?: string;
  currentMessageId?: string | number;
  currentThreadId?: string;
  replyToMode?: "off" | "first" | "all" | "batched";
  hasRepliedRef?: { value: boolean };
  sourceReplyDeliveryMode?: EmbeddedRunAttemptParams["sourceReplyDeliveryMode"];
  messageToolFinalByDefault?: boolean;
};

type CodexToolResultHookContext = Pick<
  CodexDynamicToolHookContext,
  "agentId" | "sessionId" | "sessionKey" | "runId" | "channelId"
>;

export type CodexDynamicToolBridge = {
  availableTools: AnyAgentTool[];
  callableTools: AnyAgentTool[];
  availableSpecs: CodexDynamicToolSpec[];
  specs: CodexDynamicToolSpec[];
  freshCatalog?: { specs: CodexDynamicToolSpec[]; activate: () => void };
  resultContentSourceForTool: (toolName: string) => AnyAgentTool["resultContentSource"];
  sideEffectOwnerKeyForTool: (toolName: string) => string | undefined;
  hideFromChannelProgressForTool: (toolName: string) => boolean | undefined;
  handleToolCall: (
    params: CodexDynamicToolCallParams,
    options?: {
      signal?: AbortSignal;
      onAgentToolResult?: EmbeddedRunAttemptParams["onAgentToolResult"];
      toolCallOrdinal?: number;
      retainExecutionSnapshot?: boolean;
    },
  ) => Promise<CodexDynamicToolRuntimeResponse>;
  consumeToolExecutionSnapshot?: (
    toolCallId: string,
  ) => AgentHarnessToolExecutionSnapshot | undefined;
  setRemoteWorkspaceFileReader?: (reader: RemoteWorkspaceFileReader) => void;
  telemetry: AgentHarnessToolResultTelemetry & {
    didDeliverSourceReplyViaMessageTool: boolean;
    sourceReplyDelivered?: true;
    finalSourceReplyDelivered?: true;
    acceptedSessionSpawns: AcceptedSessionSpawn[];
    quarantinedTools: CodexDynamicToolSchemaQuarantine[];
  };
};

export function createCodexDynamicToolBridge(params: {
  tools: AnyAgentTool[];
  registeredTools?: readonly CodexToolDescriptor[];
  registeredSpecs?: readonly CodexDynamicToolSpec[];
  resolveBoundCatalog?: (tools: CodexDynamicToolSpec[]) => CodexDynamicToolSpec[];
  requireExactRegisteredDefinitions?: boolean;
  signal: AbortSignal;
  assertCurrent?: () => void;
  assertCurrentAsync?: () => Promise<void>;
  computerContextEpoch?: CodexComputerContextEpoch;
  hookContext?: CodexDynamicToolHookContext;
  loading?: CodexDynamicToolsLoading;
  functionToolsOnly?: boolean;
  directToolNames?: Iterable<string>;
}): CodexDynamicToolBridge {
  const toolResultHookContext = toToolResultHookContext(params.hookContext);
  const { presentSkillResult, resultBound } = createCodexToolResultPresentation(params.hookContext);
  const availableProjection = projectCodexExecutableDynamicToolSurface(
    params.tools,
    params.hookContext,
  );
  const registeredProjection = params.registeredTools
    ? projectCodexDynamicTools(params.registeredTools, { config: params.hookContext?.config })
    : availableProjection;
  const inheritedSpecs = params.registeredSpecs ? [...params.registeredSpecs] : undefined;
  const inheritedSearch = inheritedSpecs
    ? flattenCodexDynamicToolFunctions(inheritedSpecs).find(
        (spec) => spec.name === "sessions_search",
      )
    : undefined;
  const inheritedNames = inheritedSpecs
    ? new Set(flattenCodexDynamicToolFunctions(inheritedSpecs).map((tool) => tool.name))
    : undefined;
  const registrationNames =
    inheritedNames ?? new Set(registeredProjection.tools.map((entry) => entry.name));
  const finalized = finalizeCodexToolAvailability(
    availableProjection.tools.filter((entry) => registrationNames.has(entry.name)),
    params.requireExactRegisteredDefinitions ? inheritedSpecs : undefined,
  );
  const availableTools = finalized.tools;
  const pluginLocalMediaTrustByToolName = new Map<string, ReadonlySet<string>>();
  for (const { name, tool } of availableTools) {
    const pluginMeta = getPluginToolMeta(tool);
    if (pluginMeta) {
      pluginLocalMediaTrustByToolName.set(
        name,
        new Set(pluginMeta.trustedLocalMedia === true ? [name] : []),
      );
    }
  }
  availableProjection.quarantinedTools.push(...finalized.quarantinedTools);
  const toolMap = new Map(
    availableTools.map((entry) => [
      entry.name,
      {
        ...entry,
        assertGatewayToolPolicy: createGatewayToolPolicyAssertion(
          entry.tool,
          params.hookContext?.config,
        ),
      },
    ]),
  );
  if (inheritedSpecs && !params.requireExactRegisteredDefinitions) {
    const search = toolMap.get("sessions_search");
    const accepted = inheritedSearch;
    if (search && accepted && accepted.description !== search.description) {
      const previous = matchCodexToolDeclaration(search, accepted);
      if (previous) {
        toolMap.set(search.name, previous);
      }
    }
  }
  const quarantinedAvailableToolNames = new Set(
    availableProjection.quarantinedTools.map((tool) => tool.tool),
  );
  const registeredSpecTools = (params.registeredTools ? registeredProjection.tools : availableTools)
    .filter((entry) => !quarantinedAvailableToolNames.has(entry.name))
    .map((entry) =>
      finalized.preparedNames.has(entry.name) ? (toolMap.get(entry.name) ?? entry) : entry,
    );
  const registeredToolNames =
    inheritedNames ?? new Set(registeredSpecTools.map((entry) => entry.name));
  const quarantinedTools = dedupeQuarantinedDynamicTools([
    ...availableProjection.quarantinedTools,
    ...registeredProjection.quarantinedTools,
  ]);
  reportQuarantinedDynamicTools({
    tools: quarantinedTools,
    availableToolCount: availableTools.length,
    registeredToolCount: registeredSpecTools.length,
    hookContext: params.hookContext,
  });
  const telemetry: CodexDynamicToolBridge["telemetry"] = {
    didSendViaMessagingTool: false,
    didDeliverSourceReplyViaMessageTool: false,
    messagingToolSentTexts: [],
    messagingToolSentMediaUrls: [],
    messagingToolSentTargets: [],
    messagingToolSourceReplyPayloads: [],
    confirmedMediaDeliveries: [],
    toolMediaUrls: [],
    toolAutoDeliveryMediaUrls: [],
    coreTtsToolResults: [],
    toolAudioAsVoice: false,
    acceptedSessionSpawns: [],
    quarantinedTools,
  };
  const middlewareRunner = createAgentToolResultMiddlewareRunner({
    runtime: "codex",
    ...toolResultHookContext,
  });
  const isReplaySafeToolInstance = (tool: AnyAgentTool): boolean => {
    const pluginMeta = getPluginToolMeta(tool);
    if (pluginMeta) {
      return pluginMeta.replaySafe === true;
    }
    return getChannelAgentToolMeta(tool as never) === undefined;
  };
  const executionBoundaries = createAgentHarnessToolExecutionBoundaryRegistry();
  const directToolNames = params.directToolNames;
  const registeredSpecs =
    inheritedSpecs ??
    createCodexDynamicToolSpecs({
      entries: registeredSpecTools,
      loading: params.loading ?? "searchable",
      directToolNames,
      functionToolsOnly: params.functionToolsOnly,
    });
  const specs =
    !inheritedSpecs && params.resolveBoundCatalog
      ? params.resolveBoundCatalog(registeredSpecs)
      : registeredSpecs;
  const currentSearch = toolMap.get("sessions_search");
  if (specs !== registeredSpecs && currentSearch) {
    const accepted = flattenCodexDynamicToolFunctions(specs).find(
      (spec) => spec.name === currentSearch.name,
    );
    const previous = matchCodexToolDeclaration(currentSearch, accepted);
    if (!previous) {
      throw new Error(
        "Cannot restore the saved Codex search tool. Restore the original tools before retrying.",
      );
    }
    toolMap.set(currentSearch.name, previous);
  }
  const hasGatewayToolPolicy = Boolean(
    params.hookContext?.config?.tools?.gatewayPolicy ||
    getRuntimeConfigSnapshot()?.tools?.gatewayPolicy,
  );
  const availableInheritedFunction = (spec: CodexDynamicToolFunctionSpec) => {
    const entry = toolMap.get(spec.name);
    if (!entry) {
      return [];
    }
    if (!hasGatewayToolPolicy) {
      return [spec];
    }
    let inputSchema: CodexDynamicToolFunctionSpec["inputSchema"] = entry.inputSchema;
    if (
      spec.name === "sessions_search" &&
      !asOptionalRecord(asOptionalRecord(spec.inputSchema)?.properties)?.recoverCurrent &&
      isJsonObject(inputSchema) &&
      isJsonObject(inputSchema.properties) &&
      inputSchema.properties.recoverCurrent
    ) {
      const retainedProperties = { ...inputSchema.properties };
      delete retainedProperties.recoverCurrent;
      inputSchema = { ...inputSchema, properties: retainedProperties };
    }
    return [{ ...spec, inputSchema }];
  };
  const resolveAutomationsToolsAllow = createCodexAutomationsToolsAllowResolver(specs);
  let readRemoteWorkspaceFile: RemoteWorkspaceFileReader | undefined;
  const availableCatalog = (entries = availableTools) =>
    createCodexDynamicToolSpecs({
      entries,
      loading: params.loading ?? "searchable",
      directToolNames,
      functionToolsOnly: params.functionToolsOnly,
    });
  const availableInheritedSpecs = (catalog: CodexDynamicToolSpec[]) =>
    catalog.flatMap<CodexDynamicToolSpec>((spec) => {
      if (spec.type === "function") {
        return availableInheritedFunction(spec);
      }
      const tools = spec.tools.flatMap(availableInheritedFunction);
      return tools.length ? [{ ...spec, tools }] : [];
    });
  const bridge: CodexDynamicToolBridge = {
    availableTools: availableTools.map((entry) => entry.tool),
    callableTools: availableTools
      .map((entry) => entry.tool)
      .filter((tool) => isCodexDynamicToolCallable(tool)),
    availableSpecs: inheritedSpecs
      ? availableInheritedSpecs(inheritedSpecs)
      : availableCatalog(specs === registeredSpecs ? availableTools : [...toolMap.values()]),
    specs,
    resultContentSourceForTool: (toolName) => toolMap.get(toolName)?.tool.resultContentSource,
    sideEffectOwnerKeyForTool: (toolName) => {
      const tool = toolMap.get(toolName)?.tool;
      return tool ? getPluginToolSideEffectOwnerKey(tool) : undefined;
    },
    hideFromChannelProgressForTool: (toolName) =>
      toolMap.get(toolName)?.tool.hideFromChannelProgress,
    telemetry,
    setRemoteWorkspaceFileReader: (reader) => {
      readRemoteWorkspaceFile = reader;
    },
    consumeToolExecutionSnapshot: executionBoundaries.consume,
    handleToolCall: async (call, options) => {
      const presentTerminal = (
        toolName: string,
        result: AgentToolResult<unknown>,
        isError: boolean,
      ) =>
        finalizeToolTerminalPresentation({
          toolCallId: call.callId,
          runId: toolResultHookContext.runId,
          result,
          isError,
          observer: params.hookContext?.onToolOutcome,
          toolName,
          toolCallOrdinal: options?.toolCallOrdinal,
        });
      const toolEntry = toolMap.get(call.tool);
      if (!toolEntry) {
        const executedArguments = asNonArrayRecord(call.arguments);
        const message = registeredToolNames.has(call.tool)
          ? `OpenClaw tool is not available for this turn: ${call.tool}`
          : `Unknown OpenClaw tool: ${call.tool}`;
        const result = failedToolResult(message);
        presentTerminal(call.tool, result, true);
        notifyAgentToolResult(options?.onAgentToolResult, call.tool, result, true);
        return createFailedDynamicToolResponse(message, {
          executedArguments,
          unknownTool: true,
        });
      }
      const { tool, name: toolName } = toolEntry;
      const callArguments = omitUndeclaredTimeoutArguments(toolEntry, call.arguments);
      const rawArguments =
        toolName === "automations" ? resolveAutomationsToolsAllow(callArguments) : callArguments;
      const args = asNonArrayRecord(rawArguments);
      const invocationStartedAt = Date.now();
      const signal = options?.signal
        ? AbortSignal.any([params.signal, options.signal])
        : params.signal;
      let preparedMessageMedia:
        | Awaited<ReturnType<typeof prepareCodexRemoteWorkspaceMessageMedia>>
        | undefined;
      let messagingContext: Parameters<typeof extractMessagingToolSend>[2];
      let messagingFacts: {
        messagingDelivered: boolean;
        mediaDeliveryConfirmed: boolean;
        confirmedMessagingTarget: MessagingToolSend | undefined;
        deliveredSourceReply: boolean;
      };
      let rawIsErrorForPresentation = false;
      let finalSourceReplyDelivered = false;
      let telemetryRawResultForPresentation: unknown;
      let presentationIsError = false;
      return runAgentHarnessToolInvocation({
        tool,
        call: {
          toolCallId: call.callId,
          toolName,
          arguments: rawArguments,
          threadId: call.threadId,
          turnId: call.turnId,
        },
        runId: toolResultHookContext.runId,
        startedAt: invocationStartedAt,
        signal,
        assertCurrent: params.assertCurrent,
        boundaries: executionBoundaries,
        resultBound,
        retainExecutionSnapshot: options?.retainExecutionSnapshot,
        initialArguments: args,
        prepareArguments: (toolArgs, nativeArgumentsPrepared) => {
          const toolArgsRecord = nativeArgumentsPrepared ? toolArgs : args;
          if (toolName === "message" && isRecord(toolArgsRecord)) {
            return prepareCodexRemoteWorkspaceMessageMedia({
              args: toolArgsRecord,
              localWorkspaceRoot: params.hookContext?.workspaceDir,
              remoteWorkspaceRoot: params.hookContext?.remoteWorkspaceRoot,
              readRemoteFile: readRemoteWorkspaceFile,
              timeoutMs: params.hookContext?.remoteWorkspaceRequestTimeoutMs,
              signal,
            }).then((prepared) => {
              preparedMessageMedia = prepared;
              return prepared.args;
            });
          }
          return toolArgsRecord;
        },
        beforeExecute: async () => {
          await params.assertCurrentAsync?.();
          messagingContext = {
            config: params.hookContext?.config,
            currentChannelId: params.hookContext?.currentChannelId,
            currentMessagingTarget: params.hookContext?.currentMessagingTarget,
            currentThreadId: params.hookContext?.currentThreadId,
            replyToMode: params.hookContext?.replyToMode,
            hasRepliedRef: params.hookContext?.hasRepliedRef
              ? { value: params.hookContext.hasRepliedRef.value }
              : undefined,
          };
        },
        validateArguments: (value) => {
          toolEntry.assertGatewayToolPolicy(value);
          if (
            toolName === "sessions_search" &&
            isRecord(value) &&
            value.recoverCurrent !== undefined &&
            (!asOptionalRecord(toolEntry.inputSchema.properties)?.recoverCurrent ||
              (inheritedSpecs &&
                bridge.specs === inheritedSpecs &&
                !asOptionalRecord(asOptionalRecord(inheritedSearch?.inputSchema)?.properties)
                  ?.recoverCurrent))
          ) {
            throw new Error(
              "Invalid arguments for sessions_search: recoverCurrent is unavailable on this thread.",
            );
          }
          if (getPluginToolMeta(tool)?.mcp?.operation === "tool") {
            return;
          }
          assertCodexDynamicToolInputMatchesSchema({
            toolName,
            schema: toolEntry.inputSchema,
            value,
          });
        },
        beforeSnapshotResult: ({ rawResult, rawIsError, executedArguments: executedArgs }) => {
          rawIsErrorForPresentation = rawIsError;
          const messageDelivery = readEmbeddedMessageDeliveryFact(
            asOptionalRecord(asOptionalRecord(rawResult)?.details)?.messageDelivery,
          );
          const messagingDelivered =
            isMessagingTool(toolName) &&
            (messageDelivery
              ? messageDelivery.status === "settled" &&
                (!rawIsError || messageDelivery.partialDelivery)
              : isDeliveredMessagingToolResult({
                  toolName,
                  args: executedArgs,
                  result: rawResult,
                  isError: rawIsError,
                }));
          const mediaDelivery = messagingDelivered
            ? (messageDelivery ?? projectPluginMessageDeliveryFact(rawResult))
            : undefined;
          const mediaDeliveryConfirmed =
            messagingDelivered &&
            !rawIsError &&
            executedArgs.dryRun !== true &&
            mediaDelivery?.status === "settled" &&
            !mediaDelivery.partialDelivery;
          const messagingTelemetryArgs = applyCurrentMessageProvider(
            toolName,
            executedArgs,
            params.hookContext?.currentChannelProvider,
          );
          const messagingTarget = isMessagingTool(toolName)
            ? extractMessagingToolSend(toolName, messagingTelemetryArgs, messagingContext)
            : undefined;
          const confirmedMessagingTarget =
            messagingDelivered && messagingTarget
              ? extractMessagingToolSendResult(messagingTarget, rawResult)
              : messagingTarget;
          const deliveredSourceReply =
            messagingDelivered &&
            isDeliveredMessageToolOnlySourceReplyResult({
              sourceReplyDeliveryMode: params.hookContext?.sourceReplyDeliveryMode,
              toolName,
              args: executedArgs,
              result: rawResult,
              isError: rawIsError,
              deliveryConfirmed: true,
              allowExplicitSourceRoute: isDeliveredMessagingToolSendToCurrentSource({
                send: confirmedMessagingTarget,
                config: params.hookContext?.config,
                currentProvider: params.hookContext?.currentChannelProvider,
                currentAccountId: params.hookContext?.turnSourceAccountId,
                currentChannelId: params.hookContext?.currentChannelId,
                currentMessagingTarget: params.hookContext?.currentMessagingTarget,
                currentThreadId: params.hookContext?.currentThreadId,
                sessionKey: params.hookContext?.sessionKey,
                deliveredPayload: rawResult,
              }),
            });
          finalSourceReplyDelivered =
            deliveredSourceReply &&
            resolveMessageToolSourceReplyFinal(
              executedArgs,
              params.hookContext?.messageToolFinalByDefault,
            );
          telemetry.finalSourceReplyDelivered ||= finalSourceReplyDelivered || undefined;
          if (toolName === "message" && messageDelivery?.sourceReplyDelivered) {
            telemetry.sourceReplyDelivered = true;
          }
          messagingFacts = {
            messagingDelivered,
            mediaDeliveryConfirmed,
            confirmedMessagingTarget,
            deliveredSourceReply,
          };
        },
        snapshotResult: (rawResult) => {
          telemetryRawResultForPresentation = sanitizeToolResult(rawResult);
          return telemetryRawResultForPresentation;
        },
        applyMiddleware: async (event) => {
          const middlewareResult = await middlewareRunner.applyToolResultMiddleware({
            threadId: call.threadId,
            turnId: call.turnId,
            toolCallId: call.callId,
            toolName,
            args: event.args,
            isError: rawIsErrorForPresentation,
            result: event.result,
          });
          const result = await presentSkillResult(toolName, middlewareResult);
          presentationIsError = rawIsErrorForPresentation || isToolResultError(result);
          const acceptedSessionSpawn =
            toolName === "sessions_spawn" && !rawIsErrorForPresentation
              ? normalizeAcceptedSessionSpawnResult(telemetryRawResultForPresentation)
              : null;
          if (acceptedSessionSpawn) {
            telemetry.acceptedSessionSpawns.push(acceptedSessionSpawn);
          }
          return result;
        },
        onResult: ({
          boundary: executionBoundary,
          startedAt,
          executedArguments: executedArgs,
          rawResult,
          rawResultSnapshot: telemetryRawResult,
          result,
          observerResult,
          failureKind: resultFailureKind,
        }) => {
          const resultIsError = presentationIsError;
          const {
            messagingDelivered,
            mediaDeliveryConfirmed,
            confirmedMessagingTarget,
            deliveredSourceReply,
          } = messagingFacts;
          notifyAgentToolResult(
            options?.onAgentToolResult,
            toolName,
            observerResult,
            resultIsError,
          );
          if (readToolExecutionRefusal(tool.execute)?.pureGate !== true) {
            void runAgentHarnessAfterToolCallHook({
              toolName,
              toolCallId: call.callId,
              ...toolResultHookContext,
              startArgs: executedArgs,
              result,
              startedAt,
            });
          }
          presentTerminal(toolName, result, resultIsError);
          const terminalType =
            resultFailureKind === "blocked"
              ? "blocked"
              : resultIsError || resultFailureKind
                ? "error"
                : "completed";
          const contentItems = convertToolContents(result.content);
          const deliveredFrameImages = contentItems.filter((item) => item.type === "inputImage");
          const finalFrameImageIdentity = computerFrameImageIdentity(result.content);
          if (
            toolName === "computer" &&
            params.computerContextEpoch?.frameToolCallId === call.callId &&
            (deliveredFrameImages.length !== 1 ||
              finalFrameImageIdentity === undefined ||
              finalFrameImageIdentity !== params.computerContextEpoch.frameImageIdentity)
          ) {
            invalidateCodexComputerFrame(params.computerContextEpoch);
          }
          const response: CodexDynamicToolRuntimeResponse = {
            contentItems,
            success: !resultIsError,
            diagnosticTerminalType: terminalType,
            diagnosticTerminalReason:
              resultFailureKind === "blocked" ? undefined : resultFailureKind,
            transcriptDetails: asOptionalRecord(sanitizeToolResult(result))?.details,
          };
          const sourceReply = resolveCodexToolResultSourceReply({
            canDeliverSourceReply: toolEntry.tool.canDeliverSourceReply,
            toolName,
            call,
            resultIsError,
            rawResult,
            result,
            deliveredSourceReply,
            executedArgs,
            finalByDefault: params.hookContext?.messageToolFinalByDefault,
            runId: toolResultHookContext.runId,
            response,
          });
          const autoDeliveryTtsMediaUrls = getCoreTtsToolResultMediaUrls(rawResult);
          recordAgentHarnessToolResultTelemetry({
            extractSourceReplyPayload: extractMessagingToolSourceReplyPayload,
            collectMessagingMediaUrls: collectAgentHarnessMessagingMediaUrls,
            resolveMessagingMediaSourceUrls: (mediaUrls) =>
              resolveCodexMediaSourceUrls(mediaUrls, preparedMessageMedia?.sourcePathsByStagedPath),
            toolName,
            args: executedArgs,
            result,
            mediaTrustResult: telemetryRawResult,
            telemetry,
            signal,
            isError: resultIsError,
            messagingDelivered,
            mediaDeliveryConfirmed,
            autoDeliveryTtsMediaUrls,
            coreTtsToolResult: autoDeliveryTtsMediaUrls?.length ? rawResult : undefined,
            messagingTarget: confirmedMessagingTarget,
            sourceReplyFinal: sourceReply.final,
            trustedLocalMediaToolNames: pluginLocalMediaTrustByToolName.get(toolName),
          });
          if (deliveredSourceReply || sourceReply.toolConfirmed) {
            telemetry.didDeliverSourceReplyViaMessageTool = true;
          }
          const asyncStarted =
            isAsyncStartedToolResult(rawResult) || isAsyncStartedToolResult(result);
          response.asyncStarted = asyncStarted || undefined;
          const replaySafe =
            executionBoundary.executionPrevented ||
            (!asyncStarted &&
              isReplaySafeToolInstance(toolEntry.tool) &&
              isReplaySafeToolCall(toolName, executedArgs));
          copyInternalToolResultState(rawResult, response);
          response.executedArguments = executedArgs;
          response.executionStarted = executionBoundary.executionStarted;
          response.replaySafe = replaySafe;
          response.sideEffectEvidence = !replaySafe || undefined;
          return response;
        },
        onError: ({
          error,
          message: errorMessage,
          boundary: executionBoundary,
          executedArguments: executedArgs,
          startedAt,
        }) => {
          if (
            toolName === "computer" &&
            params.computerContextEpoch?.frameToolCallId === call.callId
          ) {
            invalidateCodexComputerFrame(params.computerContextEpoch);
          }
          const beforeToolCallDisposition = getBeforeToolCallFailureDisposition(error);
          const executionDisposition =
            beforeToolCallDisposition ??
            (signal.aborted
              ? resolveCodexToolAbortTerminalReason(signal)
              : resolveToolExecutionErrorKind(error));
          const operatorHint = readToolOperatorHint(error);
          if (operatorHint) {
            embeddedAgentLog.error(`[tools] ${toolName} failed: ${operatorHint}`);
          }
          executionBoundary.consumeBlocked();
          const failedResult = failedToolResult(errorMessage, executionDisposition);
          presentTerminal(toolName, failedResult, true);
          notifyAgentToolResult(options?.onAgentToolResult, toolName, failedResult, true);
          if (readToolExecutionRefusal(tool.execute)?.pureGate !== true) {
            void runAgentHarnessAfterToolCallHook({
              toolName,
              toolCallId: call.callId,
              ...toolResultHookContext,
              startArgs: executedArgs,
              error: errorMessage,
              startedAt,
            });
          }
          const replaySafe =
            !executionBoundary.didStartExecution ||
            executionBoundary.executionPrevented ||
            (isReplaySafeToolInstance(toolEntry.tool) &&
              isReplaySafeToolCall(toolName, executedArgs));
          return {
            contentItems: [{ type: "inputText", text: errorMessage }],
            success: false,
            diagnosticTerminalType: executionDisposition === "blocked" ? "blocked" : "error",
            diagnosticTerminalReason:
              executionDisposition === "blocked" ? undefined : executionDisposition,
            executedArguments: executedArgs,
            executionStarted: executionBoundary.executionStarted,
            replaySafe,
            sideEffectEvidence: (executionBoundary.didStartExecution && !replaySafe) || undefined,
            terminate: finalSourceReplyDelivered || undefined,
            finalSourceReplyDelivered: finalSourceReplyDelivered || undefined,
          };
        },
      });
    },
  };
  const replacementSearch = finalized.replacementSearch;
  const freshSpecs =
    inheritedSearch && replacementSearch
      ? replaceSearchDeclaration(registeredSpecs, inheritedSearch, replacementSearch)
      : registeredSpecs;
  if (specs !== freshSpecs) {
    bridge.freshCatalog = {
      specs: freshSpecs,
      activate() {
        if (currentSearch) {
          toolMap.set(
            currentSearch.name,
            replacementSearch ? { ...currentSearch, ...replacementSearch } : currentSearch,
          );
        }
        bridge.specs = freshSpecs;
        bridge.availableSpecs = replacementSearch
          ? availableInheritedSpecs(freshSpecs)
          : availableCatalog();
        delete bridge.freshCatalog;
      },
    };
  }
  return bridge;
}

export function projectCodexExecutableDynamicTools(params: {
  tools: readonly AnyAgentTool[];
  hookContext?: CodexDynamicToolHookContext;
}): {
  availableTools: AnyAgentTool[];
} {
  const projected = projectCodexExecutableDynamicToolSurface(params.tools, params.hookContext);
  const finalized = finalizeCodexToolAvailability(projected.tools);
  return {
    availableTools: finalized.tools.map((entry) => entry.tool),
  };
}

function notifyAgentToolResult(
  observer: EmbeddedRunAttemptParams["onAgentToolResult"] | undefined,
  toolName: string,
  result: unknown,
  isError: boolean,
) {
  try {
    observer?.({
      toolName,
      result: sanitizeToolResult(result),
      isError,
    });
  } catch (error) {
    const message = formatToolExecutionErrorMessage(error, "Unknown error");
    embeddedAgentLog.warn(`onAgentToolResult handler failed: tool=${toolName} error=${message}`);
  }
}

function reportQuarantinedDynamicTools(params: {
  tools: readonly CodexDynamicToolSchemaQuarantine[];
  availableToolCount: number;
  registeredToolCount: number;
  hookContext?: CodexDynamicToolHookContext;
}): void {
  if (params.tools.length === 0) {
    return;
  }
  embeddedAgentLog.warn(
    `codex app-server quarantined ${params.tools.length} unsupported dynamic tool ${params.tools.length === 1 ? "definition" : "definitions"}: ${params.tools.map((tool) => tool.tool).join(", ")}; retained ${params.availableToolCount} available and ${params.registeredToolCount} registered tools`,
    {
      tools: params.tools.map(({ tool, violations }) => ({ tool, violations })),
      availableToolCount: params.availableToolCount,
      registeredToolCount: params.registeredToolCount,
    },
  );
  for (const tool of params.tools) {
    emitTrustedDiagnosticEvent({
      type: "tool.execution.blocked",
      agentId: params.hookContext?.agentId,
      runId: params.hookContext?.runId,
      sessionId: params.hookContext?.sessionId,
      sessionKey: params.hookContext?.sessionKey,
      toolName: tool.tool,
      deniedReason: "unsupported_tool_schema",
      reason: tool.violations.join(", "),
    });
  }
}

function toToolResultHookContext(
  ctx: CodexDynamicToolHookContext | undefined,
): CodexToolResultHookContext {
  const { agentId, sessionId, sessionKey, runId, channelId } = ctx ?? {};
  return {
    ...(agentId && { agentId }),
    ...(sessionId && { sessionId }),
    ...(sessionKey && { sessionKey }),
    ...(runId && { runId }),
    ...(channelId && { channelId }),
  };
}

function isAsyncStartedToolResult(result: AgentToolResult<unknown>): boolean {
  const details = result.details;
  return isRecord(details) && details.async === true && details.status === "started";
}
