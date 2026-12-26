import {
  assignMcpCatalogSafeServerNames,
  prepareHarnessNativeMcpAppPreview,
  loadAgentHarnessMcpConfig,
  type McpToolCatalog,
  type SessionMcpRuntime,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  createHarnessMcpFormResourceContext,
  createMcpSessionKeyRedactor,
  captureMcpClientElicitation,
  normalizeMcpCodexToolAnnotations,
  redactFailedMcpToolResult,
  requiresMcpCodexToolApproval,
  resolveProjectedMcpCodexToolApprovalMode,
} from "openclaw/plugin-sdk/codex-mcp-projection";
import {
  asOptionalRecord,
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import type { CodexRunAttemptParams } from "./attempt-params.js";
import { protectCodexAppServerLiveThread } from "./client-runtime.js";
import type { CodexAppServerClient } from "./client.js";
import { jsonObjectSchema, jsonValueSchema } from "./json-schema.js";
import { listCodexMcpServerStatuses } from "./mcp-server-status.js";
import {
  assertLiveMcpSessionKeyConsent,
  nativeMcpRuntimeFingerprint,
  type McpSessionKeyOrigins,
} from "./mcp-session-key-consent.js";
import {
  projectCodexMcpServerMetadata,
  projectCodexMcpToolMetadata,
  readCodexMcpToolConnectorId,
  readCodexMcpToolUiVisibility,
} from "./mcp-tool-metadata.js";
import { requestPluginApprovalOutcome } from "./plugin-approval-roundtrip.js";
import type { ToolCallResult } from "./protocol-mcp.js";
import type { CodexMcpServerStatus, CodexThreadItem, JsonObject, JsonValue } from "./protocol.js";
import { redactCodexAppServerRpcError } from "./rpc-error.js";
import {
  captureCodexAppServerClientLifetime,
  retainSharedCodexAppServerClientIfCurrent,
} from "./shared-client.js";
import { getCodexAppServerTurnRouter } from "./turn-router.js";

const CODEX_APPS_MCP_SERVER = "codex_apps";

function readMcpToolResult(item: CodexThreadItem): ToolCallResult | undefined {
  const result = asOptionalRecord(item.result);
  if (!result || !Array.isArray(result.content)) {
    return undefined;
  }
  const resultMeta = asOptionalRecord(result["_meta"]);
  return {
    content: result.content as JsonValue[],
    ...(result.structuredContent !== undefined
      ? { structuredContent: result.structuredContent as JsonValue }
      : {}),
    ...(result.isError === true ? { isError: true } : {}),
    ...(resultMeta ? { _meta: resultMeta as JsonValue } : {}),
  };
}

function createSessionKeyRedactor(params: {
  mcpSessionKeyOrigins?: McpSessionKeyOrigins;
  attempt: Pick<CodexRunAttemptParams, "sessionKey">;
}) {
  return params.mcpSessionKeyOrigins && params.attempt.sessionKey
    ? createMcpSessionKeyRedactor(params.attempt.sessionKey)
    : undefined;
}

function statusTools(status: CodexMcpServerStatus): Array<Record<string, unknown>> {
  return Object.entries(status.tools).map(([name, value]) =>
    Object.assign({}, asOptionalRecord(value) ?? {}, { name }),
  );
}

export function createNativeMcpRuntime(params: {
  client: CodexAppServerClient;
  threadId: string;
  attempt: Pick<
    CodexRunAttemptParams,
    "sessionId" | "sessionKey" | "workspaceDir" | "senderId" | "config" | "toolOverrides"
  >;
  originCallId: string;
  appRequester?: SessionMcpRuntime["appRequester"];
  connectorId?: string;
  mcpSessionKeyOrigins?: McpSessionKeyOrigins;
  assertCurrent?: () => void;
}): SessionMcpRuntime {
  const { mcpSessionKeyOrigins } = params;
  const assertRuntimeCurrent = () => {
    params.assertCurrent?.();
    assertLiveMcpSessionKeyConsent(mcpSessionKeyOrigins, params.attempt.config);
  };
  const redact = createSessionKeyRedactor(params);
  const withRedactedErrors = async <T>(request: Promise<T>): Promise<T> => {
    try {
      return await request;
    } catch (error) {
      throw redact ? redactCodexAppServerRpcError(error, redact) : error;
    }
  };
  let catalog: McpToolCatalog | null = null;
  let statuses: CodexMcpServerStatus[] | undefined;
  const createdAt = Date.now();
  let localFileOwner: (() => void) | undefined;
  try {
    localFileOwner = captureCodexAppServerClientLifetime(params.client, "native-process");
  } catch {}
  let localServerNames: Set<string> | undefined;
  const loadStatuses = async () => {
    assertRuntimeCurrent();
    if (statuses) {
      return statuses;
    }
    statuses = await listCodexMcpServerStatuses(
      async (cursor) => {
        const response = await withRedactedErrors(
          params.client.request(
            "mcpServerStatus/list",
            {
              threadId: params.threadId,
              detail: "full",
              ...(cursor ? { cursor } : {}),
            },
            { assertCurrent: assertRuntimeCurrent },
          ),
        );
        assertRuntimeCurrent();
        return response;
      },
      {
        repeatedCursor: "Native MCP status cursor repeated",
        pageLimit: "Native MCP status exceeded the page limit",
      },
    );
    return statuses;
  };
  const getCatalog = async (): Promise<McpToolCatalog> => {
    if (catalog) {
      return catalog;
    }
    const loaded = [
      ...new Map((await loadStatuses()).map((status) => [status.name, status] as const)).values(),
    ].toSorted((left, right) => left.name.localeCompare(right.name));
    const safeNames = assignMcpCatalogSafeServerNames(loaded.map((status) => status.name));
    if (localFileOwner && !localServerNames) {
      const configured = await loadAgentHarnessMcpConfig({
        workspaceDir: params.attempt.workspaceDir,
        cfg: params.attempt.config,
        toolOverrides: params.attempt.toolOverrides,
      });
      assertRuntimeCurrent();
      localFileOwner();
      localServerNames = new Set(
        Object.entries(configured.config.mcpServers)
          .filter(
            ([, server]) =>
              (normalizeLowercaseStringOrEmpty(server.transport) || "stdio") === "stdio" &&
              typeof server.command === "string",
          )
          .map(([name]) => name),
      );
    }
    catalog = {
      version: 1,
      generatedAt: Date.now(),
      servers: Object.fromEntries(
        loaded.map((status) => {
          const resources = asOptionalRecord(
            asOptionalRecord(status.serverCapabilities)?.resources,
          );
          return [
            status.name,
            {
              ...projectCodexMcpServerMetadata(status),
              safeServerName: safeNames.get(status.name) ?? status.name,
              ...(resources
                ? {
                    resources:
                      typeof resources.listChanged === "boolean"
                        ? { listChanged: resources.listChanged }
                        : {},
                  }
                : {}),
            },
          ];
        }),
      ),
      tools: loaded.flatMap((status) =>
        statusTools(status).map((tool) => {
          const uiVisibility = readCodexMcpToolUiVisibility(tool);
          return Object.assign(
            {
              serverName: status.name,
              safeServerName: safeNames.get(status.name) ?? status.name,
              toolName: String(tool.name),
              inputSchema: (asOptionalRecord(tool.inputSchema) ?? { type: "object" }) as never,
            },
            projectCodexMcpToolMetadata(String(tool.name), tool),
            uiVisibility ? { uiVisibility } : {},
          );
        }),
      ),
    };
    return catalog;
  };
  const runtime: SessionMcpRuntime = {
    sessionId: params.attempt.sessionId,
    sessionKey: params.attempt.sessionKey,
    workspaceDir: params.attempt.workspaceDir,
    configFingerprint: nativeMcpRuntimeFingerprint(params.client.getInstanceId(), params.threadId),
    mcpAppsEnabled: true,
    ...(params.appRequester ? { appRequester: params.appRequester } : {}),
    assertOwnerCurrent: assertRuntimeCurrent,
    canReadLocalFiles: (serverName) => {
      assertRuntimeCurrent();
      if (!localFileOwner || !localServerNames?.has(serverName)) {
        return false;
      }
      localFileOwner();
      return true;
    },
    createdAt,
    lastUsedAt: createdAt,
    acquireLease: () => {
      assertRuntimeCurrent();
      const releaseClient = retainSharedCodexAppServerClientIfCurrent(params.client);
      if (!releaseClient) {
        throw new Error("Native MCP App client is no longer current");
      }
      const unprotect = protectCodexAppServerLiveThread(params.client, params.threadId);
      return () => {
        unprotect();
        releaseClient();
      };
    },
    getCatalog,
    peekCatalog: () => catalog,
    markUsed: () => {
      runtime.lastUsedAt = Date.now();
    },
    callTool: async (serverName, toolName, input, options) => {
      const assertCurrent = () => {
        assertRuntimeCurrent();
        options?.assertCurrent?.();
      };
      assertCurrent();
      const elicitation = captureMcpClientElicitation();
      const call = async () => {
        const result = await withRedactedErrors(
          params.client.request(
            "mcpServer/tool/call",
            {
              threadId: params.threadId,
              server: serverName,
              tool: toolName,
              arguments: (asOptionalRecord(input) ?? {}) as JsonObject,
              ...(options?._meta ? { _meta: jsonObjectSchema.parse(options._meta) } : {}),
            },
            { signal: elicitation?.signal, assertCurrent },
          ),
        );
        return (redact ? redactFailedMcpToolResult(result, redact) : result) as never;
      };
      if (!elicitation) {
        return await call();
      }
      return await getCodexAppServerTurnRouter(params.client).withMcpToolCall(
        {
          threadId: params.threadId,
          serverName,
          signal: elicitation.signal,
          onRequest: async (request, _scope, signal) => {
            assertCurrent();
            const elicitationInput = asOptionalRecord(request.params);
            if (!elicitationInput) {
              throw new Error("Invalid native MCP elicitation");
            }
            const rich =
              elicitationInput.mode === "openai/form" || elicitationInput.mode === "openaiForm";
            const result = await elicitation.handle({
              method: rich ? "openai/elicitation/create" : "elicitation/create",
              requestId: request.id,
              params: elicitationInput,
              signal,
            });
            assertCurrent();
            return jsonValueSchema.parse(result);
          },
        },
        call,
      );
    },
    listTools: async (serverName) => {
      const status = (await loadStatuses()).find((entry) => entry.name === serverName);
      return { tools: status ? statusTools(status) : [] } as never;
    },
    readResource: async (serverName, uri, options) => {
      assertRuntimeCurrent();
      if (options?._meta && Object.keys(options._meta).length > 0) {
        throw new Error(
          "This Codex connection does not support metadata-selected remote resource representations",
        );
      }
      const isCodexAppsServer = serverName === CODEX_APPS_MCP_SERVER;
      const response = await withRedactedErrors(
        params.client.request(
          "mcpServer/resource/read",
          {
            threadId: params.threadId,
            ...(isCodexAppsServer ? { originCallId: params.originCallId } : {}),
            server: serverName,
            uri,
            ...(params.connectorId ? { connectorId: params.connectorId } : {}),
          },
          { assertCurrent: assertRuntimeCurrent },
        ),
      );
      if (isCodexAppsServer && response.originCallId !== params.originCallId) {
        throw new Error(
          `Codex MCP resource response originCallId mismatch: expected ${params.originCallId}, received ${response.originCallId}`,
        );
      }
      return response;
    },
    listResources: async (serverName) => {
      const status = (await loadStatuses()).find((entry) => entry.name === serverName);
      return { resources: status?.resources ?? [] };
    },
    listResourceTemplates: async (serverName) => {
      const status = (await loadStatuses()).find((entry) => entry.name === serverName);
      return { resourceTemplates: status?.resourceTemplates ?? [] } as never;
    },
    joinCleanup: async () => {},
    dispose: async () => {},
  };
  return runtime;
}

export function createCodexNativeMcpAppResultDetailsPreparer(params: {
  client: CodexAppServerClient;
  threadId: string;
  mcpSessionKeyOrigins?: McpSessionKeyOrigins;
  attempt: CodexRunAttemptParams;
}): ((item: CodexThreadItem) => Promise<unknown>) | undefined {
  if (params.attempt.config?.mcp?.apps?.enabled !== true) {
    return undefined;
  }
  const redact = createSessionKeyRedactor(params);
  return async (item) => {
    const serverName = normalizeOptionalString(item.server);
    const toolName = normalizeOptionalString(item.tool);
    const appContext = asOptionalRecord(item.appContext);
    const uiResourceUri =
      normalizeOptionalString(appContext?.resourceUri) ??
      normalizeOptionalString(item.mcpAppResourceUri);
    const connectorId = normalizeOptionalString(appContext?.connectorId);
    const toolResult = readMcpToolResult(item);
    if (!serverName || !toolName || !uiResourceUri?.startsWith("ui://") || !toolResult) {
      return undefined;
    }
    if (serverName === CODEX_APPS_MCP_SERVER && !connectorId) {
      return undefined;
    }
    const runtime = createNativeMcpRuntime({
      ...params,
      originCallId: item.id,
      assertCurrent: captureCodexAppServerClientLifetime(params.client, "connection"),
      ...(connectorId ? { connectorId } : {}),
    });
    const tools = (await runtime.listTools?.(serverName))?.tools ?? [];
    const allowedAppToolNames = new Set(
      tools
        .filter((tool) => {
          const uiVisibility = readCodexMcpToolUiVisibility(tool);
          return (
            (uiVisibility === undefined || uiVisibility.includes("app")) &&
            (serverName !== CODEX_APPS_MCP_SERVER ||
              readCodexMcpToolConnectorId(tool) === connectorId)
          );
        })
        .map((tool) => tool.name),
    );
    if (!allowedAppToolNames.has(toolName)) {
      return undefined;
    }
    await runtime.getCatalog();
    return await prepareHarnessNativeMcpAppPreview({
      runtime,
      agentId: params.attempt.agentId,
      serverName,
      toolName,
      uiResourceUri,
      toolCallId: item.id,
      toolInput: item.arguments ?? {},
      toolResult: (redact ? redactFailedMcpToolResult(toolResult, redact) : toolResult) as never,
      allowedAppToolNames,
      ...(toolResult["_meta"] !== undefined ? { resultMetaState: "unavailable" as const } : {}),
    });
  };
}

export async function prepareCodexNativeMcpFormResourceContext(params: {
  client: CodexAppServerClient;
  threadId: string;
  mcpSessionKeyOrigins?: McpSessionKeyOrigins;
  attempt: CodexRunAttemptParams;
  request: { requestId: string | number; snapshot: Record<string, unknown>; signal: AbortSignal };
  readOrigin: (serverName: string) => { id: string; server: string; tool: string } | undefined;
}) {
  const serverName =
    typeof params.request.snapshot.serverName === "string"
      ? params.request.snapshot.serverName
      : "";
  const origin = params.readOrigin(serverName);
  const { agentId, sessionKey } = params.attempt;
  if (!origin || !sessionKey || !agentId) {
    throw new Error("Native MCP form has no unambiguous live origin");
  }
  const assertCurrent = () => {
    params.attempt.hostCapabilities.assertActive();
    if (params.readOrigin(serverName)?.id !== origin.id) {
      throw new Error("Native MCP form origin expired");
    }
    params.request.signal.throwIfAborted();
  };
  assertCurrent();
  const initial = createNativeMcpRuntime({
    client: params.client,
    threadId: params.threadId,
    mcpSessionKeyOrigins: params.mcpSessionKeyOrigins,
    attempt: params.attempt,
    originCallId: origin.id,
    assertCurrent,
  });
  const tools = (await initial.listTools?.(origin.server))?.tools ?? [];
  assertCurrent();
  const source = tools.find((tool) => tool.name === origin.tool);
  if (!source) {
    throw new Error("Native MCP form origin is no longer listed");
  }
  const connectorId = readCodexMcpToolConnectorId(source);
  if (origin.server === CODEX_APPS_MCP_SERVER && !connectorId) {
    throw new Error("Native MCP form connector is unavailable");
  }
  const runtime = createNativeMcpRuntime({
    client: params.client,
    threadId: params.threadId,
    mcpSessionKeyOrigins: params.mcpSessionKeyOrigins,
    attempt: params.attempt,
    originCallId: origin.id,
    connectorId,
    assertCurrent,
  });
  await runtime.getCatalog();
  assertCurrent();
  return await createHarnessMcpFormResourceContext({
    version: 1,
    requestId: params.request.requestId,
    snapshot: params.request.snapshot,
    signal: params.request.signal,
    origin: {
      runtime,
      serverName: origin.server,
      agentId,
      sessionKey,
      requesterId: runtime.appRequester?.profileId,
      assertCurrent,
      prepareToolCall: async (request) => {
        assertCurrent();
        request.assertCurrent();
        const target = tools.find((tool) => tool.name === request.toolName);
        if (
          !target ||
          params.attempt.toolOverrides?.mcpServers?.[origin.server] === false ||
          params.attempt.toolOverrides?.mcpToolsDeny?.[origin.server]?.includes(request.toolName) ||
          readCodexMcpToolUiVisibility(target)?.includes("app") === false ||
          (origin.server === CODEX_APPS_MCP_SERVER &&
            readCodexMcpToolConnectorId(target) !== connectorId)
        ) {
          throw new Error("Native form preview tool is not authorized");
        }
        const server = params.attempt.config?.mcp?.servers?.[origin.server];
        if (
          requiresMcpCodexToolApproval({
            mode: server
              ? resolveProjectedMcpCodexToolApprovalMode(origin.server, server)
              : "prompt",
            fullPermission: params.attempt.permissionMode === "full",
            annotations: normalizeMcpCodexToolAnnotations(target.annotations),
          })
        ) {
          const description = JSON.stringify({
            server: origin.server,
            tool: request.toolName,
            arguments: request.input,
          });
          if (description.length > 512) {
            throw new Error("Native form preview arguments exceed the approval display limit");
          }
          const outcome = await requestPluginApprovalOutcome({
            hostCapabilities: params.attempt.hostCapabilities,
            signal: request.signal ?? params.request.signal,
            title: "Run MCP form preview?",
            description,
            toolName: request.toolName,
            allowedDecisions: ["allow-once", "deny"],
          });
          if (outcome !== "approved-once") {
            throw new Error("Native MCP form preview was not approved");
          }
        }
        assertCurrent();
        request.assertCurrent();
      },
    },
  });
}
