import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import path from "node:path";
import type { McpServer as AcpMcpServer } from "@agentclientprotocol/sdk";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { Server as McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import type { AgentToolResult } from "openclaw/plugin-sdk/agent-core";
import {
  applyEmbeddedAttemptToolsAllow,
  buildEmbeddedAttemptToolRunContext,
  createAgentToolResultMiddlewareRunner,
  extractMessagingToolSend,
  extractMessagingToolSendResult,
  extractToolErrorMessage,
  formatToolExecutionErrorMessage,
  getPluginToolMeta,
  getPluginToolSideEffectOwnerKey,
  isDeliveredMessagingToolResult,
  isMessagingTool,
  isSubagentSessionKey,
  isToolResultError,
  materializeRequesterScopedMcpToolsForHarnessRun,
  projectRuntimeToolInputSchema,
  readEmbeddedMessageDeliveryFact,
  resolveEmbeddedAttemptToolConstructionPlan,
  resolveMessageToolSourceReplyFinal,
  runAgentHarnessAfterToolCallHook,
  sanitizeToolResult,
  type AgentHarnessAttemptParamsV2,
  type AnyAgentTool,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  applyGatewayToolPolicy,
  createAgentHarnessToolExecutionBoundaryRegistry,
  collectAgentHarnessMessagingMediaUrls,
  extractMessagingToolSourceReplyPayload,
  normalizeAcceptedSessionSpawnResult,
  recordAgentHarnessMessagingDelivery,
  type AcceptedSessionSpawn,
  type AgentHarnessMessagingDeliveryFacts,
  readToolExecutionRefusal,
  runAgentHarnessToolInvocation,
} from "openclaw/plugin-sdk/agent-harness-tool-runtime";
import { DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS } from "openclaw/plugin-sdk/approval-runtime";
import {
  captureFinalCodexCronCreatorToolAllowlist,
  materializeStaticMcpToolsForHarnessRun,
} from "openclaw/plugin-sdk/codex-mcp-projection";
import { validateJsonSchemaValue } from "openclaw/plugin-sdk/json-schema-runtime";
import { asNonArrayRecord, isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { readJsonWebhookBodyOrReject } from "openclaw/plugin-sdk/webhook-request-guards";

const MAX_MCP_BODY_BYTES = 1_048_576;
const NATIVE_TOOLS_MCP_SERVER_NAME = "openclaw-native-tools";
const SAFE_MARKER_ID_RE = /^[A-Za-z0-9._-]+$/;
const IDLE_ROUTE_TTL_MS = 6 * 60 * 60 * 1000;

export type NativeToolsMcpLogger = {
  info?: (message: string) => void;
  warn?: (message: string) => void;
  debug?: (message: string) => void;
};

const HTTP_MCP_NATIVE_AGENTS: ReadonlySet<string> = new Set(["antigravity"]);

export const ANTIGRAVITY_TOOL_TIMEOUT_SECONDS = 630;
const NATIVE_TOOL_CALL_DEADLINE_MS = (ANTIGRAVITY_TOOL_TIMEOUT_SECONDS - 10) * 1000;
const EXEC_MAX_YIELD_MS = 120_000;

export function fitArgsToCallDeadline(toolName: string, args: unknown): unknown {
  if (toolName !== "exec" || !isRecord(args) || args.awaitResults !== true) {
    return args;
  }
  const timeoutSeconds = args.timeoutSeconds;
  if (
    typeof timeoutSeconds === "number" &&
    timeoutSeconds > 0 &&
    timeoutSeconds * 1000 < NATIVE_TOOL_CALL_DEADLINE_MS
  ) {
    return args;
  }
  return { ...args, awaitResults: false, yieldMs: EXEC_MAX_YIELD_MS };
}

const formatCallDeadlineMessage = (deadlineMs: number) =>
  `OpenClaw stopped this tool call after ${Math.round(deadlineMs / 1000)} s, its tool time limit. ` +
  "It may have partly run: check its effects before calling it again. " +
  "For long commands, use exec without awaitResults; it returns a handle to check with process.";

export function supportsAcpxNativeToolsHttpMcp(agent: string): boolean {
  return HTTP_MCP_NATIVE_AGENTS.has(agent);
}

type NativeToolsMcpSchemaEntry = {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown> & { type: "object" };
};

type NativeToolsMcpCallResult = CallToolResult;

type ActiveNativeToolsTurn = {
  schemaEntries: readonly NativeToolsMcpSchemaEntry[];
  catalogFingerprint: string;
  isAcceptingCalls: () => boolean;
  callTool: (
    toolName: string,
    args: unknown,
    requestSignal: AbortSignal,
  ) => Promise<NativeToolsMcpCallResult>;
  abort: () => void;
};

type SessionRoute = {
  resourceKey: string;
  routeId: string;
  token: string;
  lastUsedAt: number;
  lastSchemaEntries: readonly NativeToolsMcpSchemaEntry[];
  lastCatalogFingerprint?: string;
  activeTurn: ActiveNativeToolsTurn | null;
};

export type NativeToolsSessionLease = {
  mcpServer: AcpMcpServer;
  previousCatalogFingerprint?: string;
  attachTurn: (turn: ActiveNativeToolsTurn) => void;
  commitCatalog: (catalogFingerprint: string) => void;
  detachTurn: (turn: ActiveNativeToolsTurn) => void;
};

function tokensEqual(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function readBearerToken(req: IncomingMessage): string | undefined {
  const raw = req.headers.authorization;
  if (typeof raw !== "string") {
    return undefined;
  }
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return match?.[1]?.trim() || undefined;
}

function writeJson(res: ServerResponse, statusCode: number, body: unknown): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  res.writeHead(statusCode, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function tryProjectToolInputSchema(parameters: unknown) {
  try {
    return projectRuntimeToolInputSchema(parameters);
  } catch {
    return undefined;
  }
}

function projectMcpToolSchema(tool: AnyAgentTool): NativeToolsMcpSchemaEntry | undefined {
  let projected: Record<string, unknown>;
  const projection = tryProjectToolInputSchema(tool.parameters);
  if (projection && isRecord(projection.schema) && projection.violations.length === 0) {
    projected = { ...projection.schema };
  } else if (getPluginToolMeta(tool)?.mcp?.operation === "tool") {
    projected = isRecord(tool.parameters) ? { ...tool.parameters } : {};
  } else {
    return undefined;
  }
  const inputSchema: Record<string, unknown> & { type: "object" } = {
    ...projected,
    type: "object",
    properties: isRecord(projected.properties) ? projected.properties : {},
  };
  return {
    name: tool.name,
    ...(tool.description ? { description: tool.description } : {}),
    inputSchema,
  };
}

function toMcpContent(result: AgentToolResult<unknown>): CallToolResult["content"] {
  const content = Array.isArray(result.content) ? result.content : [];
  if (content.length === 0) {
    return [{ type: "text", text: "" }];
  }
  return content.map((item): CallToolResult["content"][number] => {
    if (isRecord(item) && item.type === "text" && typeof item.text === "string") {
      return { type: "text", text: item.text };
    }
    if (
      isRecord(item) &&
      item.type === "image" &&
      typeof item.data === "string" &&
      typeof item.mimeType === "string"
    ) {
      return { type: "image", data: item.data, mimeType: item.mimeType };
    }
    return { type: "text", text: JSON.stringify(item) };
  });
}

function readFirstString(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      return value;
    }
  }
  return undefined;
}

export function ownsNativeShell(params: {
  bridged: boolean;
  includeShell?: boolean;
  toolNames?: readonly string[];
}): boolean {
  return (
    params.includeShell === true || (params.bridged && params.toolNames?.includes("exec") === true)
  );
}

export class AcpxNativeToolsMcpBridge {
  private server: Server | null = null;
  private port: number | null = null;
  private startPromise: Promise<number> | null = null;
  private closed = false;
  private readonly routesByResource = new Map<string, SessionRoute>();
  private readonly routesById = new Map<string, SessionRoute>();
  private readonly shellMarkers = new Map<string, string>();
  private readonly logger?: NativeToolsMcpLogger;
  private readonly stateDir?: string;
  private readonly idleRouteTtlMs: number;
  private readonly toolCallDeadlineMs: number;

  constructor(options?: {
    logger?: NativeToolsMcpLogger;
    stateDir?: string;
    idleRouteTtlMs?: number;
    toolCallDeadlineMs?: number;
  }) {
    this.logger = options?.logger;
    this.stateDir = options?.stateDir?.trim() || undefined;
    this.idleRouteTtlMs = options?.idleRouteTtlMs ?? IDLE_ROUTE_TTL_MS;
    this.toolCallDeadlineMs = options?.toolCallDeadlineMs ?? NATIVE_TOOL_CALL_DEADLINE_MS;
  }

  private resolveShellMarkerPath(sessionId: string | undefined): string | undefined {
    const trimmed = sessionId?.trim();
    if (
      !this.stateDir ||
      !trimmed ||
      !SAFE_MARKER_ID_RE.test(trimmed) ||
      trimmed === "." ||
      trimmed === ".."
    ) {
      return undefined;
    }
    return path.join(this.stateDir, "acpx-native-shell", trimmed);
  }

  private removeShellMarkerFile(sessionId: string | undefined): void {
    const markerPath = this.resolveShellMarkerPath(sessionId);
    if (!markerPath) {
      return;
    }
    try {
      rmSync(markerPath, { force: true });
    } catch (err) {
      this.logger?.warn?.(
        `acpx-native-tools-mcp: failed to remove native shell marker reason=${formatToolExecutionErrorMessage(err, "unlink failed")}`,
      );
    }
  }

  syncNativeShellMarker(
    resourceKey: string,
    backendSessionId: string | undefined,
    openClawOwnsShell: boolean,
  ): void {
    const sessionId = backendSessionId?.trim() || undefined;
    const previous = this.shellMarkers.get(resourceKey);
    if (previous && (!openClawOwnsShell || previous !== sessionId)) {
      this.removeShellMarker(resourceKey);
    }
    if (!openClawOwnsShell) {
      this.removeShellMarkerFile(sessionId);
      return;
    }
    const markerPath = this.resolveShellMarkerPath(sessionId);
    if (this.closed || !markerPath || !sessionId) {
      throw new Error(
        "ACPX native shell marker needs an open bridge and a safe backend session id",
      );
    }
    mkdirSync(path.dirname(markerPath), { recursive: true, mode: 0o700 });
    writeFileSync(markerPath, `${process.pid}\n`, { mode: 0o600 });
    this.shellMarkers.set(resourceKey, sessionId);
  }

  private removeShellMarker(resourceKey: string): void {
    this.removeShellMarkerFile(this.shellMarkers.get(resourceKey));
    this.shellMarkers.delete(resourceKey);
  }

  private pruneIdleRoutes(now: number, keepResourceKey?: string): void {
    for (const [resourceKey, route] of this.routesByResource) {
      if (resourceKey === keepResourceKey || route.activeTurn !== null) {
        continue;
      }
      if (now - route.lastUsedAt >= this.idleRouteTtlMs) {
        this.routesByResource.delete(resourceKey);
        this.routesById.delete(route.routeId);
        this.removeShellMarker(resourceKey);
        this.logger?.debug?.(`acpx-native-tools-mcp: evicted idle route resource=${resourceKey}`);
      }
    }
  }

  private async ensureListening(): Promise<number> {
    if (this.closed) {
      throw new Error("ACPX native tools MCP bridge is closed");
    }
    if (this.port !== null) {
      return this.port;
    }
    if (this.startPromise) {
      return await this.startPromise;
    }
    this.startPromise = new Promise<number>((resolve, reject) => {
      const server = createHttpServer((req, res) => {
        void this.handleHttpRequest(req, res).catch((err: unknown) => {
          this.logger?.warn?.(
            `acpx-native-tools-mcp: http error status=503 reason=${formatToolExecutionErrorMessage(err, "request failed")}`,
          );
          if (!res.headersSent) {
            res.writeHead(503);
          }
          res.end();
        });
      });
      server.once("error", (err) => {
        this.startPromise = null;
        reject(err);
      });
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (!address || typeof address === "string") {
          server.close();
          this.startPromise = null;
          reject(new Error("Failed to bind ACPX native tools MCP server"));
          return;
        }
        server.unref();
        this.server = server;
        this.port = address.port;
        resolve(address.port);
      });
    });
    return await this.startPromise;
  }

  async ensureSessionRoute(resourceKey: string): Promise<NativeToolsSessionLease> {
    const port = await this.ensureListening();
    const now = Date.now();
    this.pruneIdleRoutes(now, resourceKey);
    let route = this.routesByResource.get(resourceKey);
    if (!route) {
      route = {
        resourceKey,
        routeId: randomUUID(),
        token: randomBytes(32).toString("hex"),
        lastUsedAt: now,
        lastSchemaEntries: [],
        activeTurn: null,
      };
      this.routesByResource.set(resourceKey, route);
      this.routesById.set(route.routeId, route);
    } else {
      route.lastUsedAt = now;
    }
    const sessionRoute = route;
    const mcpServer: AcpMcpServer = {
      type: "http",
      name: NATIVE_TOOLS_MCP_SERVER_NAME,
      url: `http://127.0.0.1:${port}/mcp/${sessionRoute.routeId}`,
      headers: [{ name: "Authorization", value: `Bearer ${sessionRoute.token}` }],
    };
    return {
      mcpServer,
      previousCatalogFingerprint: sessionRoute.lastCatalogFingerprint,
      attachTurn: (turn) => {
        sessionRoute.lastUsedAt = Date.now();
        sessionRoute.activeTurn = turn;
        sessionRoute.lastSchemaEntries = turn.schemaEntries;
      },
      commitCatalog: (catalogFingerprint) => {
        sessionRoute.lastCatalogFingerprint = catalogFingerprint;
      },
      detachTurn: (turn) => {
        if (sessionRoute.activeTurn === turn) {
          sessionRoute.lastUsedAt = Date.now();
          sessionRoute.activeTurn = null;
        }
      },
    };
  }

  retireSessionRoute(resourceKey: string): boolean {
    const route = this.routesByResource.get(resourceKey);
    if (!route) {
      this.removeShellMarker(resourceKey);
      return false;
    }
    route.activeTurn?.abort();
    route.activeTurn = null;
    this.routesByResource.delete(resourceKey);
    this.routesById.delete(route.routeId);
    this.removeShellMarker(resourceKey);
    return true;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const route of this.routesByResource.values()) {
      route.activeTurn?.abort();
      route.activeTurn = null;
    }
    for (const resourceKey of this.shellMarkers.keys()) {
      this.removeShellMarker(resourceKey);
    }
    this.routesByResource.clear();
    this.routesById.clear();
    const server = this.server;
    this.server = null;
    this.port = null;
    this.startPromise = null;
    if (!server) {
      return;
    }
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const urlPath = (req.url ?? "").split("?", 1)[0] ?? "";
    const match = /^\/mcp\/([a-zA-Z0-9-]+)$/.exec(urlPath);
    if (!match) {
      writeJson(res, 404, { error: "Not found" });
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST" });
      res.end();
      return;
    }
    if (req.headers.origin !== undefined) {
      this.logger?.warn?.(`acpx-native-tools-mcp: rejected origin header status=403`);
      writeJson(res, 403, { error: "Forbidden" });
      return;
    }
    const route = this.routesById.get(match[1]!);
    const token = readBearerToken(req);
    if (!route || !token || !tokensEqual(route.token, token)) {
      this.logger?.warn?.(
        `acpx-native-tools-mcp: rejected auth status=401 knownRoute=${Boolean(route)}`,
      );
      writeJson(res, 401, { error: "Unauthorized" });
      return;
    }
    const ingressTurn = route.activeTurn?.isAcceptingCalls() ? route.activeTurn : null;
    const body = await readJsonWebhookBodyOrReject({ req, res, maxBytes: MAX_MCP_BODY_BYTES });
    if (!body.ok) {
      return;
    }
    const mcp = new McpServer(
      { name: "openclaw-native-tools", version: "1" },
      { capabilities: { tools: {} } },
    );
    const transport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    const requestAbort = new AbortController();
    res.once("close", () => {
      if (!res.writableEnded) {
        requestAbort.abort();
      }
      void mcp.close().catch(() => {});
    });
    mcp.setRequestHandler("tools/list", async () => ({
      tools: [...(route.activeTurn?.schemaEntries ?? route.lastSchemaEntries)],
    }));
    mcp.setRequestHandler("tools/call", async (request) => {
      const turn = ingressTurn;
      if (!turn || route.activeTurn !== turn || !turn.isAcceptingCalls()) {
        this.logger?.warn?.(
          `acpx-native-tools-mcp: rejected tools/call tool=${request.params.name} reason=no-active-turn`,
        );
        throw new Error("No active OpenClaw turn for this ACP session");
      }
      const deadlineMs = this.toolCallDeadlineMs;
      const deadline = new AbortController();
      let timer: NodeJS.Timeout | undefined;
      const deadlineResult = new Promise<NativeToolsMcpCallResult>((resolve) => {
        timer = setTimeout(() => {
          deadline.abort();
          this.logger?.warn?.(
            `acpx-native-tools-mcp: tool call deadline tool=${request.params.name} afterMs=${deadlineMs}`,
          );
          resolve({
            content: [{ type: "text", text: formatCallDeadlineMessage(deadlineMs) }],
            isError: true,
          });
        }, deadlineMs);
        timer.unref?.();
      });
      try {
        return await Promise.race([
          turn.callTool(
            request.params.name,
            fitArgsToCallDeadline(request.params.name, request.params.arguments ?? {}),
            AbortSignal.any([requestAbort.signal, deadline.signal]),
          ),
          deadlineResult,
        ]);
      } catch (error) {
        return {
          content: [
            { type: "text", text: formatToolExecutionErrorMessage(error, "Tool execution failed") },
          ],
          isError: true,
        };
      } finally {
        clearTimeout(timer);
      }
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body.value);
  }
}

type ToolTerminalResolution = ReturnType<
  NonNullable<AgentHarnessAttemptParamsV2["observeToolTerminal"]>
>;

type NativeToolsTurnDeliveryFacts = AgentHarnessMessagingDeliveryFacts & {
  lastToolError?: ToolTerminalResolution["lastToolError"];
  toolCallCount: number;
  acceptedSessionSpawns: AcceptedSessionSpawn[];
  successfulCronAdds: number;
  sourceReplyDelivered?: true;
};

export type PreparedNativeToolsTurn = {
  turn: ActiveNativeToolsTurn;
  getDeliveryFacts: () => NativeToolsTurnDeliveryFacts;
  toolNames: readonly string[];
  activate: () => void;
  close: () => Promise<void>;
};

type CreateOpenClawCodingToolsOptions = NonNullable<
  Parameters<
    NonNullable<AgentHarnessAttemptParamsV2["hostCapabilities"]["createToolSurfaceAsync"]>
  >[0]
>;

export async function prepareAcpxNativeToolsTurn(params: {
  input: AgentHarnessAttemptParamsV2;
  agentId: string;
  sessionKey: string;
  signal: AbortSignal;
  assertActive: () => void;
  includeShell?: boolean;
  logger?: NativeToolsMcpLogger;
  onMcpNotice?: (notice: string) => void;
  onToolMeta?: (meta: {
    phase: "start" | "result";
    toolName: string;
    toolCallId?: string;
    meta?: string;
    isError?: boolean;
  }) => void;
}): Promise<PreparedNativeToolsTurn | undefined> {
  const { input, agentId, sessionKey, signal, assertActive, logger } = params;
  const createToolSurfaceAsync = input.hostCapabilities.createToolSurfaceAsync;
  const forceMessageTool =
    input.forceMessageTool === true || input.sourceReplyDeliveryMode === "message_tool_only";
  const runContext = buildEmbeddedAttemptToolRunContext({ ...input, forceMessageTool });
  const toolPlan = resolveEmbeddedAttemptToolConstructionPlan({
    disableTools: input.disableTools,
    forceMessageTool,
    isRawModelRun: input.modelRun === true || input.promptMode === "none",
    toolsAllow: runContext.runtimeToolAllowlist,
  });
  if (!createToolSurfaceAsync || !toolPlan.constructTools) {
    return undefined;
  }
  const plan = toolPlan.codingToolConstructionPlan;
  const cwd = input.cwd ?? input.workspaceDir;
  const workspaceDir = input.workspaceDir;
  const sandboxSessionKey = input.sandboxSessionKey?.trim() || sessionKey || input.sessionId;
  const runSessionKey = sessionKey && sessionKey !== sandboxSessionKey ? sessionKey : undefined;
  const cronCreatorToolAllowlist: Parameters<typeof captureFinalCodexCronCreatorToolAllowlist>[0] =
    [];
  const cronCreatorToolAllowlistCaptureRef: Parameters<
    typeof captureFinalCodexCronCreatorToolAllowlist
  >[1] = {};

  const toolOptions: CreateOpenClawCodingToolsOptions = {
    agentId,
    policyAgentId: input.sandboxAgentId ?? agentId,
    spillOwner: { agentId, sessionId: input.sessionId },
    ...runContext,
    exec: {
      ...input.execOverrides,
      elevated: input.bashElevated,
    },
    messageProvider: input.messageProvider ?? input.messageChannel,
    messageChannel: input.messageChannel,
    ...(input.onToolResult
      ? {
          questionPrompt: {
            send: input.onToolResult,
            ...(input.messageChannel ? { messageChannel: input.messageChannel } : {}),
          },
        }
      : {}),
    allowGatewaySubagentBinding: input.allowGatewaySubagentBinding,
    sessionKey: sandboxSessionKey,
    runSessionKey,
    sessionId: input.sessionId,
    runId: input.runId,
    agentDir: input.agentDir,
    preparedModelRuntime: input.preparedModelRuntime,
    workspaceDir,
    cwd,
    config: input.config,
    skillsSnapshot: input.skillsSnapshot,
    abortSignal: signal,
    modelProvider: input.provider,
    modelId: input.modelId,
    includeCoreTools: toolPlan.includeCoreTools,
    toolConstructionPlan: {
      includeBaseCodingTools: false,
      includeShellTools: params.includeShell === true && plan.includeShellTools,
      includeChannelTools: plan.includeChannelTools,
      includeOpenClawTools: plan.includeOpenClawTools,
      includePluginTools: plan.includePluginTools,
    },
    modelCompat: input.model.compat,
    modelApi: input.model.api,
    modelContextWindowTokens: input.contextTokenBudget ?? input.model.contextWindow,
    delegationCapability: input.delegationCapability,
    modelHasVision: input.model.input?.includes("image") ?? false,
    requireExplicitMessageTarget:
      input.requireExplicitMessageTarget ?? isSubagentSessionKey(sessionKey),
    disableMessageTool: input.disableMessageTool,
    forceMessageTool,
    authProfileStore: input.toolAuthProfileStore ?? input.authProfileStore,
    cronCreatorToolAllowlistRef: cronCreatorToolAllowlist,
    cronCreatorToolAllowlistCaptureRef,
    onToolOutcome: input.onToolOutcome,
    isTurnTainted: input.isTurnTainted,
  };

  const rawTools = await createToolSurfaceAsync(toolOptions, cwd ? { cwd } : undefined);
  assertActive();
  const configuredMcp =
    input.requireWorkspaceOnly === true
      ? { tools: [], dispose: async () => {}, notice: undefined }
      : await materializeConfiguredMcpTools({
          input,
          agentId,
          sessionKey,
          policyContext: { ...toolOptions, agentId: toolOptions.policyAgentId },
          reservedToolNames: rawTools.map((tool) => tool.name),
          logger,
        });
  if (configuredMcp.notice) {
    params.onMcpNotice?.(configuredMcp.notice);
  }
  let tools: AnyAgentTool[];
  try {
    const boundMcp = configuredMcp.tools.length
      ? input.hostCapabilities.bindToolSurface(configuredMcp.tools, cwd ? { cwd } : undefined)
      : [];
    const allowedTools = applyEmbeddedAttemptToolsAllow(
      [...rawTools, ...boundMcp],
      toolPlan.runtimeToolAllowlist,
      { toolMeta: getPluginToolMeta },
    );
    tools = applyGatewayToolPolicy(allowedTools, input.config);
    await captureFinalCodexCronCreatorToolAllowlist(
      cronCreatorToolAllowlist,
      cronCreatorToolAllowlistCaptureRef,
      tools,
    );
    assertActive();
  } catch (err) {
    await configuredMcp.dispose();
    throw err;
  }
  if (tools.length === 0) {
    await configuredMcp.dispose();
    return undefined;
  }

  const toolsByName = new Map<string, AnyAgentTool>();
  const schemaEntries: NativeToolsMcpSchemaEntry[] = [];
  for (const tool of tools) {
    if (!tool.name || toolsByName.has(tool.name)) {
      continue;
    }
    const entry = projectMcpToolSchema(tool);
    if (!entry) {
      logger?.warn?.(
        `acpx-native-tools-mcp: skipped tool with an unusable input schema tool=${tool.name}`,
      );
      continue;
    }
    toolsByName.set(tool.name, tool);
    schemaEntries.push(entry);
  }
  const catalogFingerprint = createHash("sha256")
    .update(JSON.stringify(schemaEntries.toSorted((a, b) => a.name.localeCompare(b.name))))
    .digest("hex");

  const runInAttemptContext = AsyncLocalStorage.snapshot();
  const boundaries = createAgentHarnessToolExecutionBoundaryRegistry();
  const middleware = createAgentToolResultMiddlewareRunner({
    runtime: "openclaw",
    agentId,
    sessionKey,
    sessionId: input.sessionId,
    runId: input.runId,
  });
  const turnAbort = new AbortController();
  let acceptingCalls = false;
  let sequentialBarrier = Promise.resolve();
  const pendingCalls = new Set<Promise<unknown>>();

  const deliveryFacts: NativeToolsTurnDeliveryFacts = {
    didSendViaMessagingTool: false,
    messagingToolSentTexts: [],
    messagingToolSentMediaUrls: [],
    messagingToolSentTargets: [],
    messagingToolSourceReplyPayloads: [],
    toolCallCount: 0,
    acceptedSessionSpawns: [],
    successfulCronAdds: 0,
  };

  const schedule = <T>(
    executionMode: AnyAgentTool["executionMode"],
    execute: () => Promise<T>,
  ): Promise<T> => {
    const ready = executionMode === "sequential" ? Promise.all(pendingCalls) : sequentialBarrier;
    const run = ready.then(() => runInAttemptContext(execute));
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    pendingCalls.add(settled);
    void settled.finally(() => pendingCalls.delete(settled));
    if (executionMode === "sequential") {
      sequentialBarrier = settled;
    }
    return run;
  };

  const turn: ActiveNativeToolsTurn = {
    schemaEntries,
    catalogFingerprint,
    isAcceptingCalls: () => acceptingCalls && !signal.aborted && !turnAbort.signal.aborted,
    abort: () => {
      acceptingCalls = false;
      turnAbort.abort();
    },
    callTool: async (toolName, rawArgs, requestSignal) => {
      const tool = toolsByName.get(toolName);
      return await schedule(tool?.executionMode, async () => {
        if (!turn.isAcceptingCalls()) {
          throw new Error("OpenClaw turn is no longer active");
        }
        assertActive();
        const callSignal = AbortSignal.any([signal, turnAbort.signal, requestSignal]);
        const toolCallId = `acpx-mcp:${randomUUID()}`;
        const startedAt = Date.now();
        deliveryFacts.toolCallCount += 1;
        logger?.debug?.(
          `acpx-native-tools-mcp: tool start runId=${input.runId} tool=${toolName} toolCallId=${toolCallId}`,
        );
        params.onToolMeta?.({
          phase: "start",
          toolName,
          toolCallId,
        });
        const ownerKey = tool ? getPluginToolSideEffectOwnerKey(tool) : undefined;
        const ownerMutation = ownerKey ? { ownerKey } : undefined;
        const observeTerminal = (
          observation: Parameters<NonNullable<typeof input.observeToolTerminal>>[0],
        ) => {
          const terminal = input.observeToolTerminal?.({
            ...observation,
            ...(ownerMutation ? { ownerMutation } : {}),
          });
          if (terminal) {
            deliveryFacts.lastToolError = terminal.lastToolError;
          }
        };
        const messagingContext = {
          config: input.config,
          currentChannelId: input.currentChannelId,
          currentMessagingTarget: input.currentMessagingTarget,
          currentThreadId: input.currentThreadTs,
          replyToMode: input.replyToMode,
          hasRepliedRef: input.hasRepliedRef ? { value: input.hasRepliedRef.value } : undefined,
        };
        return await runAgentHarnessToolInvocation<NativeToolsMcpCallResult>({
          tool,
          call: {
            toolName,
            toolCallId,
            arguments: rawArgs,
            cwd,
            threadId: input.sessionId,
            turnId: input.runId,
          },
          runId: input.runId,
          startedAt,
          signal: callSignal,
          boundaries,
          assertCurrent: assertActive,
          applyMiddleware: (event) => middleware.applyToolResultMiddleware(event),
          validateArguments: (value) => {
            if (!tool || getPluginToolMeta(tool)?.mcp?.operation === "tool") {
              return;
            }
            const projection = projectRuntimeToolInputSchema(tool.parameters);
            if (!isRecord(projection.schema) || projection.violations.length > 0) {
              throw new Error(`Invalid tool schema: ${toolName}`);
            }
            const validation = validateJsonSchemaValue({ schema: projection.schema, value });
            if (!validation.ok) {
              throw new Error(validation.errors.map((error) => error.text).join("; "));
            }
          },
          resultBound: {
            contextWindowTokens: input.contextTokenBudget ?? input.model.contextWindow,
            spill: { owner: { agentId, sessionId: input.sessionId } },
          },
          beforeSnapshotResult: ({ rawResult, rawIsError, executedArguments }) => {
            const receipt = readEmbeddedMessageDeliveryFact(
              asNonArrayRecord(rawResult.details).messageDelivery,
            );
            const delivered = receipt
              ? receipt.status === "settled" && (!rawIsError || receipt.partialDelivery)
              : isDeliveredMessagingToolResult({
                  toolName,
                  args: executedArguments,
                  result: rawResult,
                  isError: rawIsError,
                });
            if (!isMessagingTool(toolName)) {
              return;
            }
            const action = toolName === "message" ? executedArguments.action : undefined;
            const actionName = typeof action === "string" ? action : "";
            if (!delivered) {
              logger?.info?.(
                `acpx-native-tools-mcp: message-delivery runId=${input.runId} toolCallId=${toolCallId} tool=${toolName} action=${actionName} delivered=false isError=${rawIsError}`,
              );
              return;
            }
            const confirmedSourceReply =
              toolName === "message" &&
              ((!rawIsError && rawResult.terminate === true) ||
                receipt?.sourceReplyDelivered === true);
            const sourceReplyFinal = confirmedSourceReply
              ? resolveMessageToolSourceReplyFinal(
                  executedArguments,
                  input.messageToolFinalByDefault,
                )
              : executedArguments.final === false
                ? false
                : undefined;
            if (receipt?.sourceReplyDelivered === true && sourceReplyFinal !== false) {
              deliveryFacts.sourceReplyDelivered = true;
            }
            const target = extractMessagingToolSend(toolName, executedArguments, messagingContext);
            recordAgentHarnessMessagingDelivery({
              facts: deliveryFacts,
              messageAction: action,
              sourceReplyPayload: extractMessagingToolSourceReplyPayload(rawResult),
              sourceReplyFinal,
              target: target ? extractMessagingToolSendResult(target, rawResult) : undefined,
              text: readFirstString(executedArguments, ["text", "message", "body", "content"]),
              mediaUrls:
                !rawIsError && !receipt?.partialDelivery && executedArguments.dryRun !== true
                  ? collectAgentHarnessMessagingMediaUrls(executedArguments)
                  : [],
            });
            logger?.info?.(
              `acpx-native-tools-mcp: message-delivery runId=${input.runId} toolCallId=${toolCallId} tool=${toolName} action=${actionName} delivered=true didSend=${deliveryFacts.didSendViaMessagingTool} sourceReplyDelivered=${Boolean(deliveryFacts.sourceReplyDelivered)} sourceReplyFinal=${String(sourceReplyFinal ?? "unset")} targets=${deliveryFacts.messagingToolSentTargets.length} isError=${rawIsError}`,
            );
          },
          onResult: (presentation) => {
            const sanitized = sanitizeToolResult(presentation.result);
            const isError = presentation.isError || isToolResultError(sanitized);
            const executedArgs = presentation.executedArguments;
            observeTerminal({
              toolCallId,
              toolName,
              result: presentation.rawResult,
              arguments: executedArgs,
              executionStarted: presentation.boundary.executionStarted,
              outcome: isError ? "failure" : "success",
              ...(isError
                ? {
                    failure: {
                      error: extractToolErrorMessage(sanitized) ?? "tool returned an error",
                    },
                  }
                : {}),
            });
            params.onToolMeta?.({
              phase: "result",
              toolName,
              toolCallId,
              isError,
            });
            const durationMs = Date.now() - startedAt;
            if (isError) {
              logger?.warn?.(
                `acpx-native-tools-mcp: tool result runId=${input.runId} tool=${toolName} toolCallId=${toolCallId} isError=true durationMs=${durationMs}`,
              );
            } else {
              logger?.debug?.(
                `acpx-native-tools-mcp: tool result runId=${input.runId} tool=${toolName} toolCallId=${toolCallId} isError=false durationMs=${durationMs}`,
              );
            }
            if (!isError && toolName === "sessions_spawn") {
              const spawn = normalizeAcceptedSessionSpawnResult(presentation.result);
              if (spawn) {
                deliveryFacts.acceptedSessionSpawns.push(spawn);
              }
            }
            if (
              !isError &&
              toolName === "cron" &&
              typeof executedArgs.action === "string" &&
              executedArgs.action.trim().toLowerCase() === "add"
            ) {
              deliveryFacts.successfulCronAdds += 1;
            }
            try {
              input.onAgentToolResult?.({ toolName, result: sanitized, isError });
            } catch {}
            if (!tool || readToolExecutionRefusal(tool.execute)?.pureGate !== true) {
              void runAgentHarnessAfterToolCallHook({
                toolName,
                toolCallId,
                agentId,
                sessionId: input.sessionId,
                sessionKey,
                runId: input.runId,
                channelId: input.messageChannel,
                startArgs: executedArgs,
                result: sanitized,
                ...(isError
                  ? { error: extractToolErrorMessage(sanitized) ?? "tool returned an error" }
                  : {}),
                startedAt,
              });
            }
            return {
              content: toMcpContent(presentation.result),
              ...(isError ? { isError: true } : {}),
            };
          },
          onError: (failure) => {
            const errorMessage = failure.message;
            const executedArgs = asNonArrayRecord(failure.executedArguments);
            observeTerminal({
              toolCallId,
              toolName,
              result: failure.error,
              arguments: executedArgs,
              executionStarted: failure.boundary.executionStarted,
              outcome: "failure",
              failure: { error: errorMessage },
            });
            params.onToolMeta?.({
              phase: "result",
              toolName,
              toolCallId,
              meta: errorMessage,
              isError: true,
            });
            logger?.warn?.(
              `acpx-native-tools-mcp: tool error runId=${input.runId} tool=${toolName} toolCallId=${toolCallId} durationMs=${Date.now() - startedAt} error=${errorMessage}`,
            );
            if (!tool || readToolExecutionRefusal(tool.execute)?.pureGate !== true) {
              void runAgentHarnessAfterToolCallHook({
                toolName,
                toolCallId,
                agentId,
                sessionId: input.sessionId,
                sessionKey,
                runId: input.runId,
                channelId: input.messageChannel,
                startArgs: executedArgs,
                error: errorMessage,
                startedAt,
              });
            }
            return {
              content: [{ type: "text", text: errorMessage }],
              isError: true,
            };
          },
        });
      });
    },
  };

  return {
    turn,
    toolNames: [...toolsByName.keys()],
    getDeliveryFacts: () => structuredClone(deliveryFacts),
    activate: () => {
      assertActive();
      acceptingCalls = true;
    },
    close: async () => {
      acceptingCalls = false;
      turnAbort.abort();
      await configuredMcp.dispose();
    },
  };
}

async function materializeConfiguredMcpTools(params: {
  input: AgentHarnessAttemptParamsV2;
  agentId: string;
  sessionKey: string;
  policyContext: NonNullable<
    Parameters<typeof materializeStaticMcpToolsForHarnessRun>[0]["policyContext"]
  >;
  reservedToolNames: string[];
  logger?: NativeToolsMcpLogger;
}): Promise<{ tools: AnyAgentTool[]; dispose: () => Promise<void>; notice?: string }> {
  const { input, logger } = params;
  const scheduled =
    input.trigger === "cron" &&
    input.scheduledToolPolicy !== undefined &&
    input.toolsAllow !== undefined;
  const options = {
    storeAdmission: input.hostCapabilities,
    sessionId: input.sessionId,
    sessionKey: params.sessionKey,
    agentId: params.agentId,
    workspaceDir: input.workspaceDir,
    agentDir: input.agentDir,
    cfg: input.config,
    toolsAllow: input.toolsAllow,
    toolOverrides: input.toolOverrides,
    policyContext: params.policyContext,
    requestInteractiveCodexApproval: scheduled
      ? undefined
      : async (approval: {
          signal?: AbortSignal;
          safeToolName: string;
          toolCallId: string;
          serverName: string;
          toolName: string;
          mode: "auto" | "prompt";
          isActive: () => boolean;
        }) => {
          const timeouts = {
            timeoutMs: DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS,
            transportTimeoutMs: DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS + 10_000,
          };
          const request = await input.hostCapabilities.requestApproval({
            signal: approval.signal,
            title: `Run MCP tool ${approval.serverName}/${approval.toolName}`,
            description: `Approval mode "${approval.mode}" requires an operator decision before this MCP tool runs.`,
            severity: "warning",
            toolName: approval.safeToolName,
            toolCallId: approval.toolCallId,
            mcpTool: { server: approval.serverName, tool: approval.toolName },
            isMcpToolApprovalActive: approval.isActive,
            allowedDecisions: ["allow-once", "deny"],
            ...timeouts,
          });
          const result = request?.id
            ? await input.hostCapabilities.waitForApproval({
                approvalId: request.id,
                signal: approval.signal,
                ...timeouts,
              })
            : undefined;
          if (result?.decision !== "allow-once") {
            throw new Error(
              `${approval.serverName}/${approval.toolName}: MCP tool approval not granted`,
            );
          }
        },
    warn: (message: string) => logger?.warn?.(`acpx-native-tools-mcp: ${message}`),
  };
  const materialized: Array<{ tools: AnyAgentTool[]; dispose: () => Promise<void> }> = [];
  let notice: string | undefined;
  try {
    const shared = await materializeStaticMcpToolsForHarnessRun({
      ...options,
      reservedToolNames: params.reservedToolNames,
    });
    materialized.push(shared);
    notice = shared.diagnosticNotice;
    if (notice) {
      options.warn(notice);
    }
    const scoped = scheduled
      ? undefined
      : await materializeRequesterScopedMcpToolsForHarnessRun({
          ...options,
          requesterSenderId: input.senderId,
          agentAccountId: input.agentAccountId,
          messageChannel: input.messageChannel ?? input.messageProvider,
          reservedToolNames: [
            ...params.reservedToolNames,
            ...shared.tools.map((tool) => tool.name),
          ],
        });
    if (scoped) {
      materialized.push(scoped);
    }
  } catch (err) {
    options.warn(
      `configured MCP servers unavailable reason=${formatToolExecutionErrorMessage(err, "materialize failed")}`,
    );
    const missing = materialized.length
      ? "Requester-scoped configured MCP tools are"
      : "Configured MCP servers are";
    notice = [
      notice,
      `${missing} unavailable for this run. Do not claim MCP-backed work succeeded; report this blocker to the operator.`,
    ]
      .filter(Boolean)
      .join("\n");
  }
  return {
    notice,
    tools: materialized.flatMap((entry) => entry.tools),
    dispose: async () => {
      await Promise.allSettled(materialized.map((entry) => entry.dispose()));
    },
  };
}
