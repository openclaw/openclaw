import crypto from "node:crypto";
import { createServer as createHttpServer, type ServerResponse } from "node:http";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty as normalizeConcreteToolName } from "@openclaw/normalization-core/string-coerce";
import { acknowledgeInternalToolResult } from "../../packages/agent-core/src/internal-hooks.js";
import { resolveBundleMcpServerInstructions } from "../agents/agent-bundle-mcp-instructions.js";
import { resolveSessionAgentIds } from "../agents/agent-scope.js";
import { isAgentToolExecutionAvailable } from "../agents/agent-tool-availability.js";
import { validateToolExecutionParams } from "../agents/agent-tools.execution-validation.js";
import { hasMixedCliInput } from "../agents/cli-runner/input-attribution.js";
import { extractToolErrorMessage } from "../agents/embedded-agent-tool-results.js";
import { withAgentQuestionAnswerAuthority } from "../agents/harness/host-private-capabilities.js";
import { withPreparedSessionCapabilityRead } from "../agents/subagents/spawn/subagent-session-store.js";
import { readToolExecutionRefusal } from "../agents/tool-effect-receipt.js";
import { toolPolicyNames } from "../agents/tool-operation-identity.js";
import {
  formatToolExecutionGatedMessage,
  isToolExecutionAllowed,
} from "../agents/tool-policy-shared.js";
import { resolveToolResultFailureKind } from "../agents/tool-result-error.js";
import { TOOL_SEARCH_CONTROL_TOOL_NAMES } from "../agents/tool-search-protocol.js";
import { isAutomationsToolName } from "../agents/tools/automations-tool-name.js";
import {
  createAdmittedGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "../agents/tools/gateway-caller-context.js";
import { getRuntimeConfig } from "../config/io.js";
import { readResolvedSessionEntryInWorker } from "../config/sessions/session-accessor.entry.js";
import { runWithRestoredMcpTrace } from "../infra/diagnostic-trace-propagation.js";
import { formatErrorMessage } from "../infra/errors.js";
import { isRequestBodyLimitError, readRequestBodyWithLimit } from "../infra/http-body.js";
import { writeJsonWithoutCharset } from "../infra/http-json.js";
import {
  createHttpRequestAbortSignal,
  sendHttpRequestRejection,
} from "../infra/http-request-lifecycle.js";
import { logDebug, logWarn } from "../logger.js";
import { getActivePluginRegistry } from "../plugins/runtime.js";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayContextResolver,
} from "../plugins/runtime/gateway-request-scope.js";
import {
  AGENT_HARNESS_SESSION_KEY_RESERVED_MESSAGE,
  isAgentHarnessSessionKey,
  isAgentHarnessSessionStoreEntryProtected,
} from "../sessions/agent-harness-session-key.js";
import { runWithTrackedCancellation } from "../shared/async-work-resources.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { hasExplicitAcceptableMediaRange } from "./http-media-range.js";
import { revokeMcpLoopbackClientGrantsForRuntime } from "./mcp-grant-store.js";
import {
  resolveInMcpGrantRequestScope,
  runInMcpGrantRequestScope,
} from "./mcp-http.grant-generation.js";
import {
  clearActiveMcpLoopbackRuntimeByOwnerToken,
  getActiveMcpLoopbackRuntime,
  markMcpLoopbackRequestClassified,
  markMcpLoopbackRequestFinished,
  markMcpLoopbackRequestStarted,
  markMcpLoopbackToolCallFinished,
  markMcpLoopbackToolCallStarted,
  recordMcpLoopbackToolCallResult,
  resolveMcpLoopbackYieldContext,
  setActiveMcpLoopbackRuntime,
  updateMcpLoopbackToolCallCapture,
} from "./mcp-http.loopback-runtime.js";
import { jsonRpcError, jsonRpcResult, type JsonRpcRequest } from "./mcp-http.protocol.js";
import {
  logMcpLoopbackTraffic,
  resolveMcpCliCaptureKey,
  resolveMcpHttpBodyTimeoutMs,
  resolveMcpRequestContext,
  validateMcpLoopbackRequest,
} from "./mcp-http.request.js";
import type { McpLoopbackScopedTools } from "./mcp-http.runtime.js";
import { resolveMcpWorkspaceBoundRequest } from "./mcp-http.workspace-binding.js";
import { GatewayConnectionWork } from "./server-connection-work.js";

const MAX_MCP_BODY_BYTES = 1_048_576;
const MCP_HTTP_KEEPALIVE_MS = 15_000;
const ANTIGRAVITY_MCP_MAX_EVENT_BYTES = 16 * 1024 * 1024;
const ANTIGRAVITY_MCP_CLIENT_TOOL_TIMEOUT_MS = 180_000;
const ANTIGRAVITY_MCP_COLLECTOR_BUDGET_MS = ANTIGRAVITY_MCP_CLIENT_TOOL_TIMEOUT_MS - 30_000;

function keepMcpResponseAlive(res: ServerResponse, contentType: string, frame: string): () => void {
  const timer = setInterval(() => {
    if (res.destroyed || res.writableEnded || res.writableNeedDrain) {
      return;
    }
    if (!res.headersSent) {
      res.writeHead(200, { "Content-Type": contentType });
    }
    res.write(frame);
  }, MCP_HTTP_KEEPALIVE_MS);
  timer.unref();
  const stop = () => {
    clearInterval(timer);
    res.off("close", stop);
    res.off("finish", stop);
  };
  res.once("close", stop);
  res.once("finish", stop);
  return stop;
}

let closeActiveMcpLoopbackServer: (() => Promise<void>) | undefined;
let activeMcpLoopbackServerPromise: Promise<void> | null = null;

function parseMcpJsonBody(body: string): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch (error) {
    throw Object.assign(new Error("MCP JSON parse error"), {
      cause: error,
      code: "mcp_json_parse_error",
    });
  }
}

function readJsonRpcRequestId(message: unknown) {
  if (!isRecord(message)) {
    return null;
  }
  const id = message.id;
  return typeof id === "string" || typeof id === "number" || id === null ? id : undefined;
}

function isJsonRpcRequest(message: unknown): message is JsonRpcRequest {
  return isRecord(message) && message.jsonrpc === "2.0" && typeof message.method === "string";
}

function shouldSendJsonRpcResponse(message: unknown): boolean {
  return !isJsonRpcRequest(message) || Object.hasOwn(message, "id");
}

function collectJsonRpcResponses<T>(
  messages: unknown[],
  createResponse: (message: unknown) => T,
): T[] {
  return messages.filter(shouldSendJsonRpcResponse).map(createResponse);
}

function jsonRpcInternalError(parsed: unknown) {
  const isBatch = Array.isArray(parsed);
  const messages = isBatch ? parsed : [parsed];
  const responses = collectJsonRpcResponses(messages, (message) =>
    jsonRpcError(readJsonRpcRequestId(message), -32603, "Internal error"),
  );
  if (responses.length === 0) {
    return null;
  }
  return isBatch ? responses : responses[0];
}

async function startMcpLoopbackServer(work: GatewayConnectionWork): Promise<() => Promise<void>> {
  const [
    { executeMcpLoopbackToolCall, handleMcpJsonRpc },
    { resolveMcpLoopbackScopedTools },
    { assertCompletionGrantLineage, createCompletionGrantLineageAdmission },
    { createMcpLoopbackToolSearchSurface },
  ] = await Promise.all([
    import("./mcp-http.handlers.js"),
    import("./mcp-http.runtime.js"),
    import("./tool-resolution-completion.js"),
    import("./mcp-http.tool-search.js"),
  ]);
  const ownerToken = crypto.randomBytes(32).toString("hex");
  const grantTools = new WeakMap<
    object,
    {
      cfg: object;
      registry: ReturnType<typeof getActivePluginRegistry>;
      mixedInput: boolean;
      tools: McpLoopbackScopedTools;
    }
  >();
  const activeSseResponses = new Set<ServerResponse>();

  const trackSseResponse = (res: ServerResponse): void => {
    activeSseResponses.add(res);
    keepMcpResponseAlive(res, "text/event-stream", ":\n\n");
    const cleanup = () => {
      activeSseResponses.delete(res);
      res.off("close", cleanup);
      res.off("finish", cleanup);
    };
    res.once("close", cleanup);
    res.once("finish", cleanup);
  };

  const closeActiveSseResponses = (): void => {
    for (const res of activeSseResponses) {
      if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
    }
  };

  const httpServer = createHttpServer((req, res) => {
    res.setHeader("Connection", "close");
    const auth = validateMcpLoopbackRequest({
      req,
      res,
      ownerToken,
      onSseResponse: trackSseResponse,
    });
    if (!auth) {
      return;
    }

    const isAntigravity = auth.boundClientGrant?.context.modelProvider === "acp-antigravity";
    const collectorWaitDeadlineMs = isAntigravity
      ? performance.now() + ANTIGRAVITY_MCP_COLLECTOR_BUDGET_MS
      : undefined;
    const cliCaptureKey = resolveMcpCliCaptureKey(req, auth);
    const cliRequestCaptureHandle = markMcpLoopbackRequestStarted(cliCaptureKey);
    const requestAbort = createHttpRequestAbortSignal(req, res);
    void work.track(async () => {
      let parsed: unknown;
      let stopKeepalive: (() => void) | undefined;
      let antigravitySseAtMs: number | undefined;
      function endResponse(body: unknown, delivered?: object[]) {
        if (res.destroyed || res.writableEnded) {
          return;
        }
        const payload = JSON.stringify(body);
        const sendEvent =
          antigravitySseAtMs !== undefined &&
          performance.now() >= antigravitySseAtMs &&
          Buffer.byteLength(payload) + "data: \n\n".length <= ANTIGRAVITY_MCP_MAX_EVENT_BYTES;
        if (!res.headersSent) {
          res.writeHead(200, {
            "Content-Type": sendEvent ? "text/event-stream" : "application/json",
          });
        }
        res.end(sendEvent ? `data: ${payload}\n\n` : payload, () => {
          if (res.writableFinished) {
            delivered?.forEach(acknowledgeInternalToolResult);
          }
        });
      }
      let cliCaptureHandles: Array<ReturnType<typeof markMcpLoopbackToolCallStarted>> = [];
      try {
        const body = await readRequestBodyWithLimit(req, {
          maxBytes: MAX_MCP_BODY_BYTES,
          timeoutMs: resolveMcpHttpBodyTimeoutMs(),
          destroyOnLimit: false,
        });
        parsed = parseMcpJsonBody(body);
        if (Array.isArray(parsed) && parsed.length === 0) {
          markMcpLoopbackRequestClassified(cliRequestCaptureHandle);
          writeJsonWithoutCharset(res, 200, jsonRpcError(null, -32600, "Invalid Request"));
          return;
        }
        const workspaceRequest = resolveMcpWorkspaceBoundRequest(
          Array.isArray(parsed) ? parsed : [parsed],
          auth.boundClientGrant,
        );
        if (!workspaceRequest) {
          markMcpLoopbackRequestClassified(cliRequestCaptureHandle);
          writeJsonWithoutCharset(res, 401, { error: "unauthorized_workspace" });
          return;
        }
        const messages = workspaceRequest.messages;
        auth.boundClientGrant = workspaceRequest.grant;
        cliCaptureHandles = messages.map((message) => {
          if (
            !cliRequestCaptureHandle ||
            !isJsonRpcRequest(message) ||
            message.method !== "tools/call"
          ) {
            return undefined;
          }
          const admittedToolName =
            isRecord(message.params) && typeof message.params.name === "string"
              ? message.params.name
              : "";
          if (
            auth.boundClientGrant?.context.toolSurfacePresentation &&
            TOOL_SEARCH_CONTROL_TOOL_NAMES.has(admittedToolName)
          ) {
            return undefined;
          }
          const toolArgs =
            isRecord(message.params) && isRecord(message.params.arguments)
              ? message.params.arguments
              : {};
          return markMcpLoopbackToolCallStarted({
            requestCaptureHandle: cliRequestCaptureHandle,
            toolName: admittedToolName,
            args: toolArgs,
          });
        });
        markMcpLoopbackRequestClassified(cliRequestCaptureHandle);
        const { boundClientGrant } = auth;
        const grantRow = boundClientGrant?.row;
        if (boundClientGrant && !boundClientGrant.isCurrent()) {
          writeJsonWithoutCharset(res, 401, { error: "unauthorized" });
          return;
        }
        const cfg = getRuntimeConfig();
        const requestContext = resolveMcpRequestContext(req, cfg, auth);
        await withPreparedSessionCapabilityRead(
          () => {
            assertCompletionGrantLineage({ cfg, context: requestContext });
            return handlePreparedRequest();
          },
          { retain: true },
        );
        async function handlePreparedRequest() {
          const lineage = createCompletionGrantLineageAdmission({ cfg, context: requestContext });
          const authorizeToolCall = () =>
            !work.isClosing &&
            getActiveMcpLoopbackRuntime()?.ownerToken === ownerToken &&
            (boundClientGrant?.isCurrent() ?? true) &&
            lineage.isCurrent();
          const harnessEntry = isAgentHarnessSessionKey(requestContext.sessionKey)
            ? await readResolvedSessionEntryInWorker({ cfg, sessionKey: requestContext.sessionKey })
            : undefined;
          if (
            isAgentHarnessSessionKey(requestContext.sessionKey) &&
            (!harnessEntry ||
              isAgentHarnessSessionStoreEntryProtected(requestContext.sessionKey, harnessEntry))
          ) {
            const errors = collectJsonRpcResponses(messages, (message) =>
              jsonRpcError(
                readJsonRpcRequestId(message),
                -32600,
                AGENT_HARNESS_SESSION_KEY_RESERVED_MESSAGE,
              ),
            );
            if (errors.length === 0) {
              res.writeHead(202);
              res.end();
              return;
            }
            const payload = JSON.stringify(Array.isArray(parsed) ? errors : errors[0]);
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(payload);
            return;
          }
          const yieldContext = resolveMcpLoopbackYieldContext(cliRequestCaptureHandle);
          const createCallerIdentity = (
            agentId: string | undefined,
            phase: "construction" | "execution",
          ) => {
            const callerIdentity = boundClientGrant
              ? createAdmittedGatewayToolCallerIdentity({
                  admittedRunContext: boundClientGrant.admittedRunContext,
                  receiptAdmission: lineage.admission,
                  approvalSignals: boundClientGrant.abortSignal && [boundClientGrant.abortSignal],
                  mintCronRequesterGrant:
                    phase === "execution" ? boundClientGrant.mintCronRequesterGrant : undefined,
                  agentId,
                  sessionKey: requestContext.sessionKey,
                  sessionEventModel: requestContext.requesterModel,
                  requesterOrigin: requestContext.requesterOrigin,
                  turnSourceChannel: requestContext.messageProvider,
                  turnSourceLocal:
                    !requestContext.messageProvider &&
                    requestContext.cronCreatorCallerOrigin?.kind === "local"
                      ? true
                      : undefined,
                  turnSourceTo:
                    requestContext.currentMessagingTarget ?? requestContext.currentChannelId,
                  turnSourceAccountId: requestContext.accountId,
                  turnSourceThreadId: requestContext.currentThreadTs,
                })
              : undefined;
            if (callerIdentity && boundClientGrant?.userTurnEntryId) {
              callerIdentity.userTurnEntryId = boundClientGrant.userTurnEntryId;
            }
            if (callerIdentity && boundClientGrant?.personalToolParticipants) {
              callerIdentity.personalToolParticipants = boundClientGrant.personalToolParticipants;
            }
            if (callerIdentity && boundClientGrant?.sessionEventSteerNarrowed) {
              callerIdentity.sessionEventSteerNarrowed = true;
            }
            return callerIdentity;
          };
          const toolCfg = boundClientGrant?.toolPolicyConfig ?? cfg;
          const registry = getActivePluginRegistry();
          const mixedInput = hasMixedCliInput(
            boundClientGrant?.admittedRunContext.operationalRunInstance,
          );
          const frozen = grantRow && grantTools.get(grantRow);
          const frozenTools =
            frozen?.cfg === toolCfg &&
            frozen.registry === registry &&
            frozen.mixedInput === mixedInput
              ? frozen.tools
              : undefined;
          const reuseFrozenTools =
            frozenTools?.pairedComputerUseAvailabilityKey !== undefined ? frozenTools : undefined;
          // Revalidate paired-computer tools through normal tool resolution so the
          // live node catalog check runs in the grant's caller scope.
          let scopedTools: McpLoopbackScopedTools;
          try {
            const restoreExecRequest = boundClientGrant?.withExecRequestTurn;
            const resolveTools = () =>
              restoreExecRequest ? restoreExecRequest(resolveToolsInScope) : resolveToolsInScope();
            const resolveToolsInScope = () =>
              withAgentQuestionAnswerAuthority(boundClientGrant?.questionAnswerAuthority, () =>
                resolveMcpLoopbackScopedTools({
                  context: requestContext,
                  admittedRunContext: boundClientGrant?.admittedRunContext,
                  sessionEventSourcePolicy: boundClientGrant?.sessionEventSourcePolicy,
                  sessionEventSteerEligible: boundClientGrant?.sessionEventSteerEligible,
                  sessionEventSteerNarrowed: boundClientGrant?.sessionEventSteerNarrowed,
                  preparedSandbox: boundClientGrant?.preparedSandbox,
                  messageActionTurnCapability: boundClientGrant?.messageActionTurnCapability,
                  memoryAudience: boundClientGrant?.memoryAudience,
                  skillsSnapshot: boundClientGrant?.skillsSnapshot,
                  skillEnv: boundClientGrant?.skillEnv,
                  observeMemoryImport: boundClientGrant?.observeMemoryImport,
                  getCurrentUserMessages: boundClientGrant?.getCurrentUserMessages,
                  cfg: toolCfg,
                  signal: requestAbort.signal,
                  authProfileStore: boundClientGrant?.toolAuth?.store,
                  authProfileStoreAgentDir: boundClientGrant?.toolAuth?.agentDir || undefined,
                  isGrantCurrent: authorizeToolCall,
                  onYield: yieldContext?.onYield,
                  ...(reuseFrozenTools ? { reuseTools: reuseFrozenTools } : {}),
                  ...(boundClientGrant?.skillLibraryAuthoring
                    ? { skillLibraryAuthoring: boundClientGrant.skillLibraryAuthoring }
                    : {}),
                  ...(boundClientGrant?.bundledTools
                    ? { bundledTools: boundClientGrant.bundledTools }
                    : {}),
                }),
              );
            const withManagementScope = boundClientGrant?.withCronManagementToolConstruction;
            if (frozenTools && !reuseFrozenTools) {
              scopedTools = frozenTools;
            } else if (boundClientGrant && withManagementScope) {
              const agentId = resolveSessionAgentIds({
                config: boundClientGrant.toolPolicyConfig,
                sessionKey: requestContext.sessionKey,
                agentId: requestContext.agentId,
              }).sessionAgentId;
              const constructAsCaller = () =>
                withGatewayToolCallerIdentity(createCallerIdentity(agentId, "construction"), () =>
                  withManagementScope(resolveTools),
                );
              scopedTools = await (boundClientGrant.requestScope
                ? resolveInMcpGrantRequestScope(
                    boundClientGrant.requestScope,
                    constructAsCaller,
                    requestAbort.signal,
                  )
                : constructAsCaller());
            } else {
              scopedTools = await resolveTools();
            }
          } catch (error) {
            requestAbort.signal.throwIfAborted();
            if (boundClientGrant && !boundClientGrant.isCurrent()) {
              writeJsonWithoutCharset(res, 401, { error: "unauthorized" });
              return;
            }
            throw error;
          }

          requestAbort.signal.throwIfAborted();
          if (boundClientGrant && !boundClientGrant.isCurrent()) {
            writeJsonWithoutCharset(res, 401, { error: "unauthorized" });
            return;
          }
          if (
            grantRow &&
            (scopedTools.reusable || scopedTools.pairedComputerUseAvailabilityKey !== undefined)
          ) {
            grantTools.set(grantRow, { cfg: toolCfg, registry, mixedInput, tools: scopedTools });
          }

          logMcpLoopbackTraffic("request", {
            batchSize: messages.length,
            methods: messages.map((message) =>
              isJsonRpcRequest(message) ? message.method : undefined,
            ),
            sessionKey: requestContext.sessionKey,
            inboundEventKind: requestContext.inboundEventKind,
            senderIsOwner: requestContext.senderIsOwner,
            toolCount: scopedTools.toolSchema.length,
            cronVisible: scopedTools.toolSchema.some((tool) => isAutomationsToolName(tool.name)),
          });
          if (messages.some(shouldSendJsonRpcResponse)) {
            if (
              isAntigravity &&
              isJsonRpcRequest(parsed) &&
              parsed.method === "tools/call" &&
              req.headers["mcp-protocol-version"] === "2025-03-26" &&
              hasExplicitAcceptableMediaRange(req.headers.accept, "text/event-stream")
            ) {
              antigravitySseAtMs = performance.now() + MCP_HTTP_KEEPALIVE_MS;
            } else {
              stopKeepalive = keepMcpResponseAlive(res, "application/json", "\n");
            }
          }
          const responses: object[] = [];
          const servedToolNames = new Set(
            scopedTools.tools
              .filter(isAgentToolExecutionAvailable)
              .flatMap((tool) => toolPolicyNames(tool).map(normalizeConcreteToolName)),
          );
          const serverInstructions = resolveBundleMcpServerInstructions(
            boundClientGrant?.bundledTools,
            new Set(scopedTools.toolSchema.map((entry) => entry.name)),
          );
          const executionAllow = requestContext.toolExecutionAllow;
          if (
            requestContext.nativeCronCreatorToolAllowlist?.includes("web_search") &&
            (!executionAllow || isToolExecutionAllowed(executionAllow, "web_search"))
          ) {
            servedToolNames.add("web_search");
          }
          const hookContext = {
            agentId: scopedTools.agentId,
            config: cfg,
            ...(scopedTools.workspaceDir ? { workspaceDir: scopedTools.workspaceDir } : {}),
            sessionKey: requestContext.sessionKey,
            sessionId: requestContext.sessionId,
            runId: requestContext.runId,
            ...(requestContext.requester ? { requester: requestContext.requester } : {}),
            ...(requestContext.trigger ? { trigger: requestContext.trigger } : {}),
            approvalReviewerDeviceId: requestContext.approvalReviewerDeviceId,
            channelId: requestContext.currentChannelId,
            turnSourceChannel: requestContext.messageProvider,
            turnSourceTo: requestContext.currentMessagingTarget ?? requestContext.currentChannelId,
            turnSourceAccountId: requestContext.accountId,
            turnSourceThreadId: requestContext.currentThreadTs,
          };
          const catalog = requestContext.toolSurfacePresentation
            ? createMcpLoopbackToolSearchSurface({
                presentation: requestContext.toolSurfacePresentation,
                tools: scopedTools.tools,
                toolSchema: scopedTools.toolSchema,
                config: toolCfg,
                context: requestContext,
                signal: requestAbort.signal,
                execute: async (tool, { toolName, toolCallId, input, signal }) => {
                  if (executionAllow && !isToolExecutionAllowed(executionAllow, toolName)) {
                    throw new Error(formatToolExecutionGatedMessage(toolName, executionAllow));
                  }
                  const toolArgs = isRecord(input) ? input : {};
                  const captureHandle = markMcpLoopbackToolCallStarted({
                    requestCaptureHandle: cliRequestCaptureHandle,
                    toolName,
                    args: toolArgs,
                  });
                  try {
                    const execution = await executeMcpLoopbackToolCall({
                      tool,
                      toolName,
                      toolArgs,
                      toolCallId,
                      hookContext,
                      signal,
                      authorizeToolCall,
                      onToolCallPrepared: captureHandle
                        ? (call) => updateMcpLoopbackToolCallCapture(captureHandle, call)
                        : undefined,
                      onToolCallResult: captureHandle
                        ? (result) => recordMcpLoopbackToolCallResult({ captureHandle, ...result })
                        : undefined,
                      validateFinalArgs: (args) => validateToolExecutionParams(toolCallId, args),
                      present: (result, isError) => ({ result, isError }),
                    });
                    if ("message" in execution) {
                      throw new Error(execution.message);
                    }
                    const { result, isError } = execution.value;
                    if (isError && !resolveToolResultFailureKind(result)) {
                      throw new Error(
                        readToolExecutionRefusal(result)?.reason ??
                          extractToolErrorMessage(result) ??
                          `${toolName} was refused`,
                      );
                    }
                    return result;
                  } finally {
                    markMcpLoopbackToolCallFinished(captureHandle);
                  }
                },
              })
            : undefined;
          const instructions =
            [serverInstructions, catalog?.instructions].filter(Boolean).join("\n\n") || undefined;
          for (const [messageIndex, message] of messages.entries()) {
            if (!isJsonRpcRequest(message)) {
              responses.push(
                jsonRpcError(readJsonRpcRequestId(message), -32600, "Invalid Request"),
              );
              continue;
            }
            if (
              message.method === "tools/call" &&
              boundClientGrant?.toolCallsAllowed?.() === false
            ) {
              if (shouldSendJsonRpcResponse(message)) {
                responses.push(
                  jsonRpcError(
                    readJsonRpcRequestId(message),
                    -32000,
                    "Native session setup is still in progress.",
                  ),
                );
              }
              continue;
            }
            if (
              message.method === "tools/call" &&
              requestContext.nativeCronCreatorToolAllowlist === null
            ) {
              if (shouldSendJsonRpcResponse(message)) {
                responses.push(
                  jsonRpcError(
                    readJsonRpcRequestId(message),
                    -32000,
                    "Native tool authority is not initialized. Retry after native startup, or start a fresh session; no tool action was taken.",
                  ),
                );
              }
              continue;
            }
            const calledTool =
              message.method === "tools/call" && isRecord(message.params)
                ? String(message.params.name)
                : undefined;
            if (
              calledTool !== undefined &&
              executionAllow &&
              !(catalog && TOOL_SEARCH_CONTROL_TOOL_NAMES.has(calledTool)) &&
              !isToolExecutionAllowed(executionAllow, calledTool)
            ) {
              if (shouldSendJsonRpcResponse(message)) {
                responses.push(
                  jsonRpcResult(readJsonRpcRequestId(message), {
                    content: [
                      {
                        type: "text",
                        text: formatToolExecutionGatedMessage(calledTool, executionAllow),
                      },
                    ],
                    isError: true,
                  }),
                );
              }
              continue;
            }
            const cliCaptureHandle = cliCaptureHandles[messageIndex];
            let response: object | null;
            try {
              const handleRequest = async (signal: AbortSignal) =>
                await handleMcpJsonRpc({
                  message,
                  tools: catalog?.tools ?? scopedTools.tools,
                  toolSchema: catalog?.toolSchema ?? scopedTools.toolSchema,
                  ...(instructions ? { serverInstructions: instructions } : {}),
                  hookContext,
                  signal,
                  authorizeToolCall,
                  onToolCallPrepared: cliCaptureHandle
                    ? ({ toolName: preparedToolName, args }) => {
                        updateMcpLoopbackToolCallCapture(cliCaptureHandle, {
                          toolName: preparedToolName,
                          args,
                        });
                      }
                    : undefined,
                  onToolCallResult: cliCaptureHandle
                    ? (result) => {
                        recordMcpLoopbackToolCallResult({
                          captureHandle: cliCaptureHandle,
                          ...result,
                        });
                      }
                    : undefined,
                });
              const callerIdentity = createCallerIdentity(scopedTools.agentId, "execution");
              if (callerIdentity) {
                callerIdentity.collectorWaitDeadlineMs = collectorWaitDeadlineMs;
                callerIdentity.assertToolAllowed = (toolName: string) => {
                  if (!servedToolNames.has(normalizeConcreteToolName(toolName))) {
                    throw new Error(
                      `${toolName} is not allowed by this conversation's tool policy`,
                    );
                  }
                };
              }
              const runRequestScope = boundClientGrant?.requestScope;
              const handleAsCaller = () =>
                withGatewayToolCallerIdentity(callerIdentity, () =>
                  runWithTrackedCancellation(
                    AbortSignal.any([
                      requestAbort.signal,
                      work.signal,
                      ...(boundClientGrant?.abortSignal ? [boundClientGrant.abortSignal] : []),
                    ]),
                    (signal) =>
                      runWithRestoredMcpTrace(
                        message.method === "tools/call"
                          ? boundClientGrant?.activeCaptureTrace
                          : undefined,
                        () => handleRequest(signal),
                      ),
                  ),
                );
              const handleInGroupThread = () =>
                boundClientGrant?.withGroupThreadTurn?.(handleAsCaller) ?? handleAsCaller();
              const handleInRequestScope = () =>
                runRequestScope
                  ? runInMcpGrantRequestScope(runRequestScope, handleInGroupThread)
                  : handleInGroupThread();
              response = await (boundClientGrant?.withExecRequestTurn
                ? boundClientGrant.withExecRequestTurn(handleInRequestScope)
                : handleInRequestScope());
            } finally {
              markMcpLoopbackToolCallFinished(cliCaptureHandle);
            }
            if (response !== null && shouldSendJsonRpcResponse(message)) {
              const responseToolName =
                message.method === "tools/call" && isRecord(message.params)
                  ? message.params.name
                  : undefined;
              const isError =
                isRecord(response) && isRecord(response.result) && response.result.isError === true;
              logMcpLoopbackTraffic("response", {
                method: message.method,
                toolName: typeof responseToolName === "string" ? responseToolName : undefined,
                isError,
              });
              responses.push(response);
            }
          }
          catalog?.cleanup();

          if (responses.length === 0) {
            res.writeHead(202);
            res.end();
            return;
          }

          endResponse(Array.isArray(parsed) ? responses : responses[0], responses);
        }
      } catch (error) {
        const message = isRequestBodyLimitError(error)
          ? {
              PAYLOAD_TOO_LARGE: `Request body exceeds ${MAX_MCP_BODY_BYTES} bytes`,
              REQUEST_BODY_TIMEOUT: "Request body timed out",
              CONNECTION_CLOSED: "Request body connection closed",
            }[error.code]
          : formatErrorMessage(error);
        logWarn(`mcp-loopback: request handling failed: ${message}`);
        logMcpLoopbackTraffic("request-failed", { message });
        if (res.headersSent || antigravitySseAtMs !== undefined) {
          endResponse(jsonRpcInternalError(parsed));
        } else if (
          isRequestBodyLimitError(error, "PAYLOAD_TOO_LARGE") ||
          isRequestBodyLimitError(error, "REQUEST_BODY_TIMEOUT")
        ) {
          const tooLarge = error.code === "PAYLOAD_TOO_LARGE";
          void sendHttpRequestRejection(
            req,
            res,
            tooLarge ? 413 : 408,
            JSON.stringify({ error: tooLarge ? "payload_too_large" : "request_body_timeout" }),
            "application/json",
          );
        } else if (isRecord(error) && error.code === "mcp_json_parse_error") {
          writeJsonWithoutCharset(res, 400, jsonRpcError(null, -32700, "Parse error"));
        } else {
          const internalError = jsonRpcInternalError(parsed);
          if (internalError === null) {
            res.writeHead(202);
            res.end();
          } else {
            writeJsonWithoutCharset(res, 500, internalError);
          }
        }
      } finally {
        stopKeepalive?.();
        requestAbort.cleanup();
        for (const captureHandle of cliCaptureHandles) {
          markMcpLoopbackToolCallFinished(captureHandle);
        }
        markMcpLoopbackRequestFinished(cliRequestCaptureHandle);
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", () => {
      httpServer.removeListener("error", reject);
      resolve();
    });
  });

  const address = httpServer.address();
  if (!address || typeof address === "string") {
    throw new Error("mcp loopback did not bind to a TCP port");
  }
  setActiveMcpLoopbackRuntime({ port: address.port, ownerToken });
  logDebug(`mcp loopback listening on 127.0.0.1:${address.port}`);

  let cleanupDone = false;
  const cleanup = () => {
    if (cleanupDone) {
      return;
    }
    cleanupDone = true;
    clearActiveMcpLoopbackRuntimeByOwnerToken(ownerToken);
    revokeMcpLoopbackClientGrantsForRuntime(ownerToken);
  };

  const close = async () => {
    cleanup();
    work.beginClose();
    try {
      await new Promise<void>((resolve, reject) => {
        httpServer.close((error) => (error ? reject(error) : resolve()));
        closeActiveSseResponses();
      });
    } finally {
      await work.drain();
    }
  };
  const handleUnexpectedClose = () => {
    cleanup();
    if (closeActiveMcpLoopbackServer === close) {
      closeActiveMcpLoopbackServer = undefined;
      logWarn("mcp-loopback: listener closed unexpectedly; the next run will restart it");
    }
    void work.drain().catch((error: unknown) => {
      logWarn(`mcp-loopback: unexpected server close drain failed: ${String(error)}`);
    });
  };
  httpServer.once("close", handleUnexpectedClose);
  return close;
}

export async function ensureMcpLoopbackServer(): Promise<void> {
  if (closeActiveMcpLoopbackServer) {
    return;
  }
  if (!activeMcpLoopbackServerPromise) {
    const work = new GatewayConnectionWork();
    const resolveGatewayContext = getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext;
    activeMcpLoopbackServerPromise = runInDetachedAsyncContext(() =>
      withPluginRuntimeGatewayContextResolver(
        resolveGatewayContext,
        () => work.run(() => startMcpLoopbackServer(work)),
        { inheritRequestScope: false },
      ),
    )
      .then((close) => {
        closeActiveMcpLoopbackServer = close;
      })
      .catch(async (error: unknown) => {
        await work.drain();
        throw error;
      })
      .finally(() => {
        activeMcpLoopbackServerPromise = null;
      });
  }
  return activeMcpLoopbackServerPromise;
}

export async function closeMcpLoopbackServer(): Promise<void> {
  if (activeMcpLoopbackServerPromise) {
    await activeMcpLoopbackServerPromise;
  }
  const close = closeActiveMcpLoopbackServer;
  closeActiveMcpLoopbackServer = undefined;
  await close?.();
}
