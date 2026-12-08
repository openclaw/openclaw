import crypto from "node:crypto";
import { createServer as createHttpServer, type ServerResponse } from "node:http";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { acknowledgeInternalToolResult } from "../../packages/agent-core/src/internal-hooks.js";
import { resolveBundleMcpServerInstructions } from "../agents/agent-bundle-mcp-instructions.js";
import { resolveSessionAgentIds } from "../agents/agent-scope.js";
import { withAgentQuestionAnswerAuthority } from "../agents/harness/host-private-capabilities.js";
import { withPreparedSessionCapabilityRead } from "../agents/subagents/spawn/subagent-session-store.js";
import {
  formatToolExecutionGatedMessage,
  isToolExecutionAllowed,
} from "../agents/tool-policy-shared.js";
import { isAutomationsToolName } from "../agents/tools/automations-tool-name.js";
import {
  createAdmittedGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "../agents/tools/gateway-caller-context.js";
import { getRuntimeConfig } from "../config/io.js";
import { readResolvedSessionEntryInWorker } from "../config/sessions/session-accessor.entry.js";
import { formatErrorMessage } from "../infra/errors.js";
import { isRequestBodyLimitError, readRequestBodyWithLimit } from "../infra/http-body.js";
import { writeJsonWithoutCharset } from "../infra/http-json.js";
import {
  createHttpRequestAbortSignal,
  sendHttpRequestRejection,
} from "../infra/http-request-lifecycle.js";
import { logDebug, logWarn } from "../logger.js";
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
import {
  registerMcpLoopbackClientGrantRevocationListener,
  resolveMcpLoopbackClientGrant,
  revokeMcpLoopbackClientGrantsForRuntime,
  waitForMcpLoopbackClientGrantNativeToolAllowlist,
} from "./mcp-grant-store.js";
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
  resolveMcpNativeToolAllowlistWaitTimeoutMs,
  resolveMcpRequestContext,
  validateMcpLoopbackRequest,
} from "./mcp-http.request.js";
import { GatewayConnectionWork } from "./server-connection-work.js";

// Loopback MCP server exposes gateway-scoped tools to local MCP clients over a
// bearer-token HTTP endpoint bound to 127.0.0.1. Only one active server/runtime
// is registered per process.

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

/** Starts a new MCP loopback HTTP server and registers its bearer tokens. */
async function startMcpLoopbackServer(work: GatewayConnectionWork): Promise<() => Promise<void>> {
  // Shutdown preloads this module even when no MCP listener is needed.
  const [
    { handleMcpJsonRpc },
    { McpLoopbackToolCache },
    { assertCompletionGrantLineage, createCompletionGrantLineageAdmission },
  ] = await Promise.all([
    import("./mcp-http.handlers.js"),
    import("./mcp-http.runtime.js"),
    import("./tool-resolution-completion.js"),
  ]);
  const ownerToken = crypto.randomBytes(32).toString("hex");
  const toolCache = new McpLoopbackToolCache();
  // GET notification streams are intentionally long-lived; shutdown must end
  // them itself before waiting for httpServer.close() to drain active responses.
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
    // Close after the complete response so pooled clients cannot race an idle timeout.
    // Active JSON/SSE streams remain open until res.end().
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

    // Bind the request before body parsing/tool resolution. A CLI may exit while
    // an accepted request is still uploading, and retries must not outrun it.
    const cliCaptureKey = resolveMcpCliCaptureKey(req, auth);
    const cliRequestCaptureHandle = markMcpLoopbackRequestStarted(cliCaptureKey);
    const requestAbort = createHttpRequestAbortSignal(req, res);
    void work.track(async () => {
      let parsed: unknown;
      let stopKeepalive: (() => void) | undefined;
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
        const messages = Array.isArray(parsed) ? parsed : [parsed];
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
        const { boundGrantToken } = auth;
        let boundClientGrant = auth.boundClientGrant;
        if (boundClientGrant && !boundClientGrant.isCurrent()) {
          writeJsonWithoutCharset(res, 401, { error: "unauthorized" });
          return;
        }
        const cfg = getRuntimeConfig();
        // `auth` is narrowed to non-null here, but not inside the hoisted
        // `handlePreparedRequest` declaration below; pin the narrowed value.
        const requestAuth = auth;
        let requestContext = resolveMcpRequestContext(req, cfg, auth);
        await withPreparedSessionCapabilityRead(
          () => {
            assertCompletionGrantLineage({ cfg, context: requestContext });
            return handlePreparedRequest();
          },
          { retain: true },
        );
        async function handlePreparedRequest() {
          // A completion grant is current only while its grant row and requester lineage
          // verify. Each tool call checks both at dispatch; a started call finishes, and
          // Stop reaches it through the grant's abort signal.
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
          // A batched `tools/call` can arrive while a native CLI backend's tool
          // authority is still mid-handshake (nativeCronCreatorToolAllowlist ===
          // null): the gateway genuinely cannot know the real allowlist yet, so
          // this is not a bug to route around by guessing. But rejecting it
          // outright forces every caller to notice and retry by hand, which an
          // automated caller (heartbeat, courier) silently never does. Wait,
          // bounded, before resolving tool scope below — scopedTools is built
          // from requestContext, so waiting first (rather than only at the
          // per-message gate later in this handler) ensures both the tool
          // schema and the gate see the same, live value instead of the null
          // snapshot frozen at auth time. Only requests that actually carry a
          // tools/call pay this cost; tools/list keeps working immediately.
          if (
            boundGrantToken &&
            boundClientGrant &&
            requestContext.nativeCronCreatorToolAllowlist === null &&
            messages.some((message) => isJsonRpcRequest(message) && message.method === "tools/call")
          ) {
            const admittedBeforeWait = boundClientGrant.admittedRunContext;
            await waitForMcpLoopbackClientGrantNativeToolAllowlist({
              token: boundGrantToken,
              timeoutMs: resolveMcpNativeToolAllowlistWaitTimeoutMs(),
            });
            // Re-resolve rather than trust anything captured before the wait
            // began. This matters for two separate reasons: (1) the allowlist
            // itself may have changed, and (2) waiting is itself what makes a
            // capture landing (and therefore replacing the grant row) likely
            // to happen mid-request — and this codebase already treats any
            // grant-row replacement observed after an async gap as making an
            // earlier-resolved `isCurrent` stale ("fencing even same-reference
            // reuse", see isMcpLoopbackClientGrantCurrent). Re-resolving here
            // picks up that same fresh row — a live `isCurrent` bound to it,
            // and its live (possibly still-null, if the wait timed out)
            // allowlist — instead of the wait's own success getting rejected
            // moments later by the pre-existing liveness re-check below.
            const refreshedGrant = resolveMcpLoopbackClientGrant({
              token: boundGrantToken,
              runtimeOwnerToken: ownerToken,
              captureKey: boundClientGrant.captureKey,
            });
            // Warm turns reuse the bearer and capture key, so a successor turn can
            // occupy this token while the request waits. Only the turn this request
            // was admitted under may continue; a different admission means the
            // original turn lost the token and must not run under the successor.
            if (!refreshedGrant || refreshedGrant.admittedRunContext !== admittedBeforeWait) {
              writeJsonWithoutCharset(res, 401, { error: "unauthorized" });
              return;
            }
            boundClientGrant = refreshedGrant;
            // Rebuild through the same resolver the request started with, so the
            // refreshed context keeps every field that resolution adds on top of
            // the grant row (notably `currentConversationOrigin`).
            requestContext = resolveMcpRequestContext(req, cfg, {
              ...requestAuth,
              boundClientGrant: refreshedGrant,
            });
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
                  // Management binding needs the admitted identity, not execution's issuer.
                  mintCronRequesterGrant:
                    phase === "execution" ? boundClientGrant.mintCronRequesterGrant : undefined,
                  agentId,
                  sessionKey: requestContext.sessionKey,
                  // Same run model the coding tools carry; spawn completions wake on it.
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
            return callerIdentity;
          };
          // Tools capture their creator at construction, not the later HTTP execution scope.
          let scopedTools: Awaited<ReturnType<typeof toolCache.resolve>>;
          try {
            const restoreExecRequest = boundClientGrant?.withExecRequestTurn;
            const resolveTools = () =>
              restoreExecRequest ? restoreExecRequest(resolveToolsInScope) : resolveToolsInScope();
            const resolveToolsInScope = () =>
              withAgentQuestionAnswerAuthority(boundClientGrant?.questionAnswerAuthority, () =>
                toolCache.resolve({
                  context: requestContext,
                  admittedRunContext: boundClientGrant?.admittedRunContext,
                  sessionEventSourcePolicy: boundClientGrant?.sessionEventSourcePolicy,
                  messageActionTurnCapability: boundClientGrant?.messageActionTurnCapability,
                  // Only a run-bound CLI grant carries a verified turn sender's audience.
                  memoryAudience: boundClientGrant?.memoryAudience,
                  skillsSnapshot: boundClientGrant?.skillsSnapshot,
                  cfg: boundClientGrant?.toolPolicyConfig ?? cfg,
                  signal: requestAbort.signal,
                  authProfileStore: boundClientGrant?.toolAuth?.store,
                  authProfileStoreAgentDir: boundClientGrant?.toolAuth?.agentDir || undefined,
                  ...(boundGrantToken ? { grantToken: boundGrantToken } : {}),
                  // Same liveness check `authorizeToolCall` applies after the hook,
                  // handed to run-contract tools so a revocation that lands while a
                  // call is in flight also fails the durable write.
                  isGrantCurrent: authorizeToolCall,
                  yieldContextCacheKey: yieldContext?.cacheKey,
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
            if (boundClientGrant && withManagementScope) {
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

          // Discovery may outlive the requesting connection or grant.
          requestAbort.signal.throwIfAborted();
          if (boundClientGrant && !boundClientGrant.isCurrent()) {
            writeJsonWithoutCharset(res, 401, { error: "unauthorized" });
            return;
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
          // Keep the existing single JSON response: leading whitespace prevents
          // HTTP header/body idle timeouts without completing or replaying the tool.
          // Notifications still receive an empty 202, so they must not start a body.
          if (messages.some(shouldSendJsonRpcResponse)) {
            stopKeepalive = keepMcpResponseAlive(res, "application/json", "\n");
          }
          const responses: object[] = [];
          const serverInstructions = resolveBundleMcpServerInstructions(
            boundClientGrant?.bundledTools,
            new Set(scopedTools.toolSchema.map((entry) => entry.name)),
          );
          for (const [messageIndex, message] of messages.entries()) {
            if (!isJsonRpcRequest(message)) {
              responses.push(
                jsonRpcError(readJsonRpcRequestId(message), -32600, "Invalid Request"),
              );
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
            const executionAllow = requestContext.toolExecutionAllow;
            if (
              calledTool !== undefined &&
              executionAllow &&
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
                  tools: scopedTools.tools,
                  toolSchema: scopedTools.toolSchema,
                  ...(serverInstructions ? { serverInstructions } : {}),
                  hookContext: {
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
                  },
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
              // The grant's caller supplies the permission ceiling and live connection check.
              const runRequestScope = boundClientGrant?.requestScope;
              const handleAsCaller = () =>
                withGatewayToolCallerIdentity(callerIdentity, () =>
                  runWithTrackedCancellation(
                    // Runtime shutdown must reach a cooperating tool while it still holds the
                    // response open; the request signal alone waits for the socket to close.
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
            // Ending queues bytes; only a completed write owns result delivery.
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
          // Capture settles when rejection is queued; the transport owner joins socket cleanup.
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
  const unregisterGrantRevocation = registerMcpLoopbackClientGrantRevocationListener((event) => {
    if (event.runtimeOwnerToken === ownerToken) {
      toolCache.evictGrant(event.token);
    }
  });
  // Register tokens only after the TCP listener is live so clients never learn
  // a bearer token for a server that failed to bind.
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
    unregisterGrantRevocation();
    toolCache.clear();
  };

  const close = async () => {
    // Stop admitting this runtime's child grants before draining accepted
    // requests. A delayed old-server close cannot revoke a successor runtime.
    cleanup();
    // Abort in-flight request work as soon as shutdown starts; do not wait on
    // the socket layer to finish draining before signaling cancellation.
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

/** Waits for the process-owned MCP loopback server, starting one if needed. */
export async function ensureMcpLoopbackServer(): Promise<void> {
  if (closeActiveMcpLoopbackServer) {
    return;
  }
  if (!activeMcpLoopbackServerPromise) {
    // Retain Gateway workers through the work owner; HTTP callbacks must not inherit the turn.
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

/** Closes the active MCP loopback server if one has been started. */
export async function closeMcpLoopbackServer(): Promise<void> {
  if (activeMcpLoopbackServerPromise) {
    await activeMcpLoopbackServerPromise;
  }
  // Claim after startup so concurrent shutdown waiters cannot close the same
  // listener twice. A later call owns only the then-current server, not drains.
  const close = closeActiveMcpLoopbackServer;
  closeActiveMcpLoopbackServer = undefined;
  await close?.();
}
