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
import { getLoadedChannelPlugin } from "../channels/plugins/registry.js";
import { getRuntimeConfig } from "../config/io.js";
import {
  captureConversationBindingFacts,
  resolveCurrentSessionPrimaryConversation,
} from "../config/sessions/conversation-registry.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { readResolvedSessionEntryInWorker } from "../config/sessions/session-accessor.entry.js";
import { captureSessionEntryCurrentCheckAsyncInternal } from "../config/sessions/session-entry-current-check.js";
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
import { normalizeAccountId, parseAgentSessionKey } from "../routing/session-key.js";
import {
  AGENT_HARNESS_SESSION_KEY_RESERVED_MESSAGE,
  isAgentHarnessSessionKey,
  isAgentHarnessSessionStoreEntryProtected,
} from "../sessions/agent-harness-session-key.js";
import { runWithTrackedCancellation } from "../shared/async-work-resources.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { sessionDeliveryOrigin } from "../utils/delivery-context.read.js";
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

    const cliCaptureKey = resolveMcpCliCaptureKey(req, auth);
    const cliRequestCaptureHandle = markMcpLoopbackRequestStarted(cliCaptureKey);
    const requestAbort = createHttpRequestAbortSignal(req, res);
    void work.track(async () => {
      let parsed: unknown;
      let stopKeepalive: (() => void) | undefined;
      let releaseBinding: (() => void) | undefined;
      let releaseSession: (() => void) | undefined;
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
        const { boundClientGrant, isAttachCurrent } = auth;
        const attachCurrent = isAttachCurrent?.();
        const attachedCalls = attachCurrent ? new Set<JsonRpcRequest>() : undefined;
        cliCaptureHandles = messages.map((message) => {
          if (!isJsonRpcRequest(message) || message.method !== "tools/call") {
            return undefined;
          }
          const { name, arguments: args } = message.params ?? {};
          const toolName = typeof name === "string" ? name : "";
          const toolArgs = isRecord(args) ? args : {};
          if (
            attachedCalls &&
            name === "message" &&
            (toolArgs.channel == null ||
              normalizeConcreteToolName(toolArgs.channel) === "telegram") &&
            (toolArgs.action === "react" || toolArgs.action === "emoji-list")
          ) {
            attachedCalls.add(message);
          }
          if (
            !cliRequestCaptureHandle ||
            (boundClientGrant?.context.toolSurfacePresentation &&
              TOOL_SEARCH_CONTROL_TOOL_NAMES.has(toolName))
          ) {
            return undefined;
          }
          return markMcpLoopbackToolCallStarted({
            requestCaptureHandle: cliRequestCaptureHandle,
            toolName,
            args: toolArgs,
          });
        });
        markMcpLoopbackRequestClassified(cliRequestCaptureHandle);
        const unauthorized = () => writeJsonWithoutCharset(res, 401, { error: "unauthorized" });
        if (attachCurrent === false || boundClientGrant?.isCurrent() === false) {
          return unauthorized();
        }
        const grantCurrent = () => boundClientGrant?.isCurrent() ?? isAttachCurrent?.() ?? true;
        const grantRow = boundClientGrant?.row;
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
            grantCurrent() &&
            lineage.isCurrent();
          const { sessionKey } = requestContext;
          const harness = isAgentHarnessSessionKey(sessionKey);
          const owner = attachedCalls?.size
            ? (requestContext.agentId ?? parseAgentSessionKey(sessionKey)?.agentId)
            : undefined;
          const store = owner && {
            agentId: owner,
            storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId: owner }),
          };
          const preparationFailed = (error: unknown) => {
            requestAbort.signal.throwIfAborted();
            if (grantCurrent() && !authorizeToolCall()) {
              throw error;
            }
            return null;
          };
          const selected = store
            ? await captureSessionEntryCurrentCheckAsyncInternal({
                ...store,
                sessionKey,
                fields: ["delivery"],
                errorMessage: "MCP tool grant is no longer current",
              }).catch(preparationFailed)
            : undefined;
          releaseSession = selected?.release;
          const session =
            harness && !selected
              ? await readResolvedSessionEntryInWorker({ cfg, sessionKey })
              : selected?.entry;
          if (
            harness &&
            (!session || isAgentHarnessSessionStoreEntryProtected(sessionKey, session))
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
          async function prepareAttachedMessage() {
            const origin = sessionDeliveryOrigin(session);
            if (!store || !selected?.entry || origin?.provider !== "telegram" || !origin.from) {
              return undefined;
            }
            const { sessionId } = selected.entry;
            const row = await resolveCurrentSessionPrimaryConversation({
              ...store,
              sessionKey,
              sessionId,
            });
            const scope = getPluginRuntimeGatewayRequestScope();
            if (
              !isAttachCurrent?.() ||
              !scope ||
              row?.channel !== "telegram" ||
              !row.routeContextObserved
            ) {
              return undefined;
            }
            const messaging = getLoadedChannelPlugin("telegram")?.messaging;
            const currentThreadTs = origin.threadId?.toString();
            const { parentConversationId: chat, conversationId: currentChannelId } =
              messaging?.resolveInboundConversation?.({
                conversationId: "telegram:" + (row.routeContext?.peerId ?? ""),
                threadId: currentThreadTs,
                isGroup: origin.chatType === "group",
              }) ?? {};
            const route = (id: string) =>
              messaging?.resolveDeliveryTarget?.({ conversationId: "telegram:" + id });
            const matchesTarget = (id: string) => {
              const target = route(id)?.to;
              return target != null && (target === chat || target === currentChannelId);
            };
            const requesterAccountId = normalizeAccountId(origin.accountId);
            if (
              normalizeAccountId(row.accountId) === requesterAccountId &&
              row.threadId === currentThreadTs &&
              chat &&
              /^-?[0-9]+$/.test(chat) &&
              currentChannelId &&
              route(currentChannelId)?.threadId === currentThreadTs &&
              matchesTarget(origin.from) &&
              matchesTarget(row.target) &&
              (origin.to == null || matchesTarget(origin.to))
            ) {
              const binding = await captureConversationBindingFacts(store, [row.conversationRef]);
              releaseBinding = () => binding.release();
              if (!isAttachCurrent()) {
                return undefined;
              }
              const assertCurrent = (args?: Record<string, unknown>) => {
                if (
                  !authorizeToolCall() ||
                  binding.currentSessionKey(row.conversationRef, sessionId) !== sessionKey
                ) {
                  throw new Error("MCP tool grant is no longer current");
                }
                requestAbort.signal.throwIfAborted();
                selected.source();
                if (!args) {
                  return;
                }
                const targets = ["target", "to", "channelId", "channel_id", "chatId", "chat_id"];
                const threads = ["threadId", "thread_id", "messageThreadId", "message_thread_id"];
                const selector = (value: unknown) => {
                  if (typeof value !== "string" && typeof value !== "number") {
                    throw new Error("Expected a Telegram selector to be a string or number");
                  }
                  return String(value).trim();
                };
                if (
                  targets.some((k) => args[k] != null && !matchesTarget(selector(args[k]))) ||
                  threads.some((k) => args[k] != null && selector(args[k]) !== currentThreadTs) ||
                  (args.account_id != null &&
                    normalizeAccountId(selector(args.account_id)) !== requesterAccountId)
                ) {
                  throw new Error(
                    "Message selector does not match the attached Telegram conversation",
                  );
                }
              };
              const toolContext = {
                currentChannelProvider: origin.provider,
                currentChannelId,
                currentThreadTs,
                sameChannelThreadRequired: true,
              };
              const attachedMessage = { requesterAccountId, toolContext, assertCurrent };
              const attachedMessageCaller = { agentId: store.agentId, sessionKey, attachedMessage };
              return { ...scope, attachedMessageCaller };
            }
            return undefined;
          }
          const attachScope = selected && (await prepareAttachedMessage().catch(preparationFailed));
          if (store && !grantCurrent()) {
            return unauthorized();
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
                  turnSourceTo: requestContext.currentChannelId,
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
                  observeMemoryImport: boundClientGrant?.observeMemoryImport,
                  getCurrentUserMessages: boundClientGrant?.getCurrentUserMessages,
                  cfg: toolCfg,
                  signal: requestAbort.signal,
                  authProfileStore: boundClientGrant?.toolAuth?.store,
                  authProfileStoreAgentDir: boundClientGrant?.toolAuth?.agentDir || undefined,
                  isGrantCurrent: authorizeToolCall,
                  onYield: yieldContext?.onYield,
                  ...(boundClientGrant?.skillLibraryAuthoring
                    ? { skillLibraryAuthoring: boundClientGrant.skillLibraryAuthoring }
                    : {}),
                  ...(boundClientGrant?.bundledTools
                    ? { bundledTools: boundClientGrant.bundledTools }
                    : {}),
                }),
              );
            const withManagementScope = boundClientGrant?.withCronManagementToolConstruction;
            if (
              frozen?.cfg === toolCfg &&
              frozen.registry === registry &&
              frozen.mixedInput === mixedInput
            ) {
              scopedTools = frozen.tools;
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
            if (!grantCurrent()) {
              return unauthorized();
            }
            throw error;
          }

          requestAbort.signal.throwIfAborted();
          if (!grantCurrent()) {
            return unauthorized();
          }
          if (grantRow && scopedTools.reusable) {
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
            stopKeepalive = keepMcpResponseAlive(res, "application/json", "\n");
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
            turnSourceTo: requestContext.currentChannelId,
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
            const unavailable = attachScope === null && attachedCalls?.has(message);
            if (
              message.method === "tools/call" &&
              (unavailable || requestContext.nativeCronCreatorToolAllowlist === null)
            ) {
              if (shouldSendJsonRpcResponse(message)) {
                responses.push(
                  jsonRpcError(
                    readJsonRpcRequestId(message),
                    -32000,
                    unavailable
                      ? "The attached Telegram conversation is unavailable. No action was taken."
                      : "Native tool authority is not initialized. Retry after native startup, or start a fresh session; no tool action was taken.",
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
                callerIdentity.assertToolAllowed = (toolName: string) => {
                  if (!servedToolNames.has(normalizeConcreteToolName(toolName))) {
                    throw new Error(
                      `${toolName} is not allowed by this conversation's tool policy`,
                    );
                  }
                };
              }
              const runRequestScope =
                boundClientGrant?.requestScope ??
                (attachedCalls?.has(message) ? attachScope : undefined);
              const handleAsCaller = () =>
                withGatewayToolCallerIdentity(callerIdentity, () =>
                  runWithTrackedCancellation(
                    AbortSignal.any([
                      requestAbort.signal,
                      work.signal,
                      ...(boundClientGrant?.abortSignal ? [boundClientGrant.abortSignal] : []),
                    ]),
                    handleRequest,
                  ),
                );
              const handleInRequestScope = () =>
                runRequestScope
                  ? runInMcpGrantRequestScope(runRequestScope, handleAsCaller)
                  : handleAsCaller();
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

          const payload = JSON.stringify(Array.isArray(parsed) ? responses : responses[0]);
          if (!res.headersSent) {
            res.writeHead(200, { "Content-Type": "application/json" });
          }
          res.end(payload, () => {
            if (res.writableFinished) {
              responses.forEach(acknowledgeInternalToolResult);
            }
          });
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
        if (res.headersSent && !res.destroyed && !res.writableEnded) {
          res.end(JSON.stringify(jsonRpcInternalError(parsed)));
        } else if (!res.headersSent) {
          if (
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
        }
      } finally {
        releaseBinding?.();
        releaseSession?.();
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
