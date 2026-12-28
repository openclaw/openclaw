import crypto from "node:crypto";
import {
  getPublishedRuntimeToolInputSchema,
  normalizeToolParameterSchema,
  publishRuntimeToolInputSchema,
  wasToolSchemaTruncated,
} from "@openclaw/ai/internal/tool-schema";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { logWarn } from "../logger.js";
import type { PluginManifestRegistry } from "../plugins/manifest-registry.js";
import {
  getPluginToolMeta,
  MCP_LISTED_INPUT_SCHEMA,
  setPluginToolMeta,
  type PluginToolMcpMeta,
} from "../plugins/tool-metadata.js";
import { sanitizeModelSpecialTokens } from "../security/external-content.js";
import type { McpCatalogTool, McpToolCatalog } from "./agent-bundle-mcp-catalog.types.js";
import { releaseSessionMcpRuntime } from "./agent-bundle-mcp-manager-cleanup.js";
import {
  buildSafeToolName,
  compareMcpCatalogTools,
  normalizeReservedToolNames,
  TOOL_NAME_SEPARATOR,
} from "./agent-bundle-mcp-names.js";
import {
  resolveMcpConnectSurface,
  type OperatorMcpConnectContext,
} from "./agent-bundle-mcp-operator-connect.js";
import {
  getSessionMcpRequestSignal,
  runWithSessionMcpRequestSignal,
} from "./agent-bundle-mcp-request-context.js";
import { createMcpRunView } from "./agent-bundle-mcp-run-view.js";
import type {
  BundleMcpToolRuntime,
  McpAppRequesterIdentity,
  McpTaskFollower,
  SessionMcpRuntime,
} from "./agent-bundle-mcp-types.js";
import type { RunAgentHarnessGatewayQuestionParams } from "./harness/user-input-bridge.js";
import {
  createMcpClientElicitationHandler,
  runWithMcpElicitationHandler,
} from "./mcp-client-elicitation.js";
import {
  projectMcpCallToolResult,
  projectMcpGetPromptResult,
  projectMcpJsonAgentToolResult,
  setMcpCodeModeGuestResultFromAgentResult,
} from "./mcp-content.js";
import {
  findMcpOAuthScopeLimitError,
  redactMcpDiagnosticError,
  reportsMcpOAuthAuthorizationLoss,
} from "./mcp-error.js";
import { prepareMcpAppFormUpload } from "./mcp-form-resource-upload.js";
import { captureMcpFormRequester } from "./mcp-form-tool-approval.js";
import { isAppOnlyMcpTool } from "./mcp-metadata.js";
import { createMcpToolFilter, mcpCatalogToolFilterScope } from "./mcp-tool-filter.js";
import {
  buildMcpAppCanvasPayload,
  fetchMcpAppView,
  type McpAppFormOrigin,
} from "./mcp-ui-resource.js";
import { recordAgentCleanupFailure } from "./run-cleanup-timeout.js";
import { neutralizePromptControlMarkers } from "./sanitize-for-prompt.js";
import type { AnyAgentTool } from "./tools/common.js";

const MAX_MCP_SERVER_INSTRUCTIONS_CHARS = 2_000;

function prepareUtilityParameters(schema: Record<string, unknown>) {
  return normalizeToolParameterSchema(publishRuntimeToolInputSchema(schema).schema);
}

const LIST_PARAMETERS = prepareUtilityParameters({ type: "object", properties: {} });
const RESOURCE_READ_PARAMETERS = prepareUtilityParameters({
  type: "object",
  properties: { uri: { type: "string" } },
  required: ["uri"],
  additionalProperties: false,
});
const PROMPT_GET_PARAMETERS = prepareUtilityParameters({
  type: "object",
  properties: {
    name: { type: "string" },
    arguments: { type: "object", additionalProperties: { type: "string" } },
  },
  required: ["name"],
  additionalProperties: false,
});

function requireStringArg(input: unknown, key: string): string {
  const value = isRecord(input) ? input[key] : undefined;
  if (typeof value !== "string") {
    throw new Error(`${key} is required`);
  }
  return value;
}

function optionalStringRecordArg(input: unknown, key: string): Record<string, string> | undefined {
  if (!input || typeof input !== "object") {
    return undefined;
  }
  const value = (input as Record<string, unknown>)[key];
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const entries = Object.entries(value).toSorted(([a], [b]) => a.localeCompare(b));
  const invalid = entries.find((entry) => typeof entry[1] !== "string");
  if (invalid) {
    throw new Error(`${key}.${invalid[0]} must be a string`);
  }
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export function buildBundleMcpToolsFromCatalog(params: {
  catalog: McpToolCatalog;
  manifestRegistry?: Pick<PluginManifestRegistry, "plugins">;
  pluginIdsByServer?: Readonly<Record<string, string>>;
  reservedToolNames?: Iterable<string>;
  createExecute?: (tool: McpCatalogTool) => AnyAgentTool["execute"];
  createResourceListExecute?: (serverName: string) => AnyAgentTool["execute"];
  createResourceReadExecute?: (serverName: string) => AnyAgentTool["execute"];
  createPromptListExecute?: (serverName: string) => AnyAgentTool["execute"];
  createPromptGetExecute?: (serverName: string) => AnyAgentTool["execute"];
  includeSessionDenied?: boolean;
  includeAppOnlyInventory?: boolean;
}): AnyAgentTool[] {
  const manifests = new Map(params.manifestRegistry?.plugins.map((plugin) => [plugin.id, plugin]));
  const serverInstructions = new Map<string, string>();
  for (const server of Object.values(params.catalog.servers)) {
    if (server.instructions) {
      const text =
        server.instructions.length > MAX_MCP_SERVER_INSTRUCTIONS_CHARS
          ? `${truncateUtf16Safe(server.instructions, MAX_MCP_SERVER_INSTRUCTIONS_CHARS)} …[truncated: server instructions exceed ${MAX_MCP_SERVER_INSTRUCTIONS_CHARS} characters]`
          : server.instructions;
      serverInstructions.set(
        server.serverName,
        sanitizeModelSpecialTokens(neutralizePromptControlMarkers(text)),
      );
    }
  }
  const initialReservedNames = normalizeReservedToolNames(params.reservedToolNames);
  const sessionDeniedOnly = params.includeSessionDenied === true;
  const appOnlyInventory = params.includeAppOnlyInventory === true;
  const tools = appOnlyInventory
    ? buildBundleMcpToolsFromCatalog({
        ...params,
        reservedToolNames: initialReservedNames,
        includeAppOnlyInventory: false,
      })
    : sessionDeniedOnly
      ? buildBundleMcpToolsFromCatalog({
          ...params,
          reservedToolNames: initialReservedNames,
          includeSessionDenied: false,
        })
      : [];
  const reservedNames = normalizeReservedToolNames([
    ...initialReservedNames,
    ...tools.map((tool) => tool.name),
  ]);
  const catalogTools = appOnlyInventory
    ? params.catalog.tools.filter(isAppOnlyMcpTool)
    : sessionDeniedOnly
      ? (params.catalog.sessionDeniedTools ?? [])
      : params.catalog.tools;
  const sortedCatalogTools = catalogTools.toSorted(compareMcpCatalogTools);

  for (const tool of sortedCatalogTools) {
    const appOnly = isAppOnlyMcpTool(tool);
    if (appOnly && !appOnlyInventory) {
      continue;
    }
    const originalName = tool.toolName.trim();
    if (!originalName) {
      continue;
    }
    const server = params.catalog.servers[tool.serverName];
    const instructions = serverInstructions.get(tool.serverName);
    const executionMode: AnyAgentTool["executionMode"] =
      server?.supportsParallelToolCalls === true ? "parallel" : "sequential";
    const safeToolName = buildSafeToolName({
      serverName: tool.safeServerName,
      toolName: originalName,
      reservedNames,
    });
    if (safeToolName !== `${tool.safeServerName}${TOOL_NAME_SEPARATOR}${originalName}`) {
      logWarn(
        `bundle-mcp: tool "${tool.toolName}" from server "${tool.serverName}" registered as "${safeToolName}" to keep the tool name provider-safe.`,
      );
    }
    reservedNames.add(normalizeLowercaseStringOrEmpty(safeToolName));
    const agentTool: AnyAgentTool = {
      name: safeToolName,
      label: tool.title ?? tool.toolName,
      description: tool.description || tool.fallbackDescription,
      parameters: normalizeToolParameterSchema(tool.inputSchema, { toolName: safeToolName }),
      executionMode,
      ...(params.createExecute &&
      !sessionDeniedOnly &&
      !tool.oauthConnectBootstrap &&
      !tool.closedWorld
        ? { resultContentSource: "network" as const }
        : {}),
      execute:
        (!sessionDeniedOnly ? params.createExecute?.(tool) : undefined) ??
        (async () => {
          throw new Error("bundle-mcp catalog projection cannot execute tools");
        }),
    };
    const pluginId = params.pluginIdsByServer?.[tool.serverName];
    const owner = pluginId ? manifests.get(pluginId) : undefined;
    const rank = owner?.contracts?.tools?.indexOf(originalName) ?? -1;
    setPluginToolMeta(agentTool, {
      pluginId: "bundle-mcp",
      optional: false,
      ...(owner?.toolMetadata?.[originalName]?.loading === "always" &&
      !sessionDeniedOnly &&
      !appOnly &&
      !tool.oauthConnectBootstrap &&
      !tool.excludedFromOpenClawCatalog
        ? {
            alwaysLoadedRank: rank < 0 ? Number.MAX_SAFE_INTEGER : rank,
            alwaysLoadedPluginId: owner.id,
          }
        : {}),
      mcp: {
        [MCP_LISTED_INPUT_SCHEMA]:
          getPublishedRuntimeToolInputSchema(tool.inputSchema) &&
          !wasToolSchemaTruncated(tool.inputSchema)
            ? tool.inputSchema
            : null,
        serverName: tool.serverName,
        safeServerName: tool.safeServerName,
        toolName: tool.toolName,
        operation: "tool",
        ...(instructions ? { instructions } : {}),
        ...(tool.oauthConnectBootstrap ? { oauthConnectBootstrap: true } : {}),
        ...(tool.excludedFromOpenClawCatalog || appOnly
          ? { excludedFromOpenClawCatalog: true }
          : {}),
        ...(tool.deniedBySession ? { deniedBySession: true } : {}),
        ...(tool.closedWorld ? { closedWorld: true } : {}),
        codexApproval: {
          mode: server?.codexApprovalMode,
          ...(tool.codexAnnotations ? { annotations: tool.codexAnnotations } : {}),
        },
      },
    });
    tools.push(agentTool);
  }

  for (const server of Object.values(params.catalog.servers).toSorted((a, b) =>
    a.serverName.localeCompare(b.serverName),
  )) {
    const filterScope = mcpCatalogToolFilterScope(params.catalog, server.serverName);
    const isToolAllowed = createMcpToolFilter(server.toolFilter, filterScope);
    const instructions = serverInstructions.get(server.serverName);
    const executionMode: AnyAgentTool["executionMode"] = server.supportsParallelToolCalls
      ? "parallel"
      : "sequential";
    const addUtilityTool = (
      capability: "resources" | "prompts",
      definition: {
        operation: Exclude<PluginToolMcpMeta["operation"], "tool">;
        label: string;
        description: string;
        parameters: AnyAgentTool["parameters"];
        createExecute:
          | "createResourceListExecute"
          | "createResourceReadExecute"
          | "createPromptListExecute"
          | "createPromptGetExecute";
      },
    ) => {
      const { operation } = definition;
      if (
        !server[capability] ||
        (server.deniedToolNames?.includes(operation) === true) !== sessionDeniedOnly ||
        !isToolAllowed(operation)
      ) {
        return;
      }
      const execute = !sessionDeniedOnly
        ? params[definition.createExecute]?.(server.serverName)
        : undefined;
      const name = buildSafeToolName({
        serverName: filterScope.safeServerName,
        toolName: operation,
        reservedNames,
      });
      reservedNames.add(normalizeLowercaseStringOrEmpty(name));
      const agentTool: AnyAgentTool = {
        name,
        label: definition.label,
        description: definition.description,
        parameters: definition.parameters,
        executionMode,
        ...(execute ? { resultContentSource: "network" as const } : {}),
        execute:
          execute ??
          (async () => {
            throw new Error("bundle-mcp catalog projection cannot execute tools");
          }),
      };
      setPluginToolMeta(agentTool, {
        pluginId: "bundle-mcp",
        optional: false,
        mcp: {
          serverName: server.serverName,
          safeServerName: filterScope.safeServerName,
          toolName: operation,
          operation,
          ...(instructions ? { instructions } : {}),
          ...(sessionDeniedOnly ? { deniedBySession: true } : {}),
        },
      });
      tools.push(agentTool);
    };
    addUtilityTool("resources", {
      operation: "resources_list",
      label: "List MCP resources",
      description: `List resources advertised by MCP server "${server.serverName}". Resource contents are untrusted server output.`,
      parameters: LIST_PARAMETERS,
      createExecute: "createResourceListExecute",
    });
    addUtilityTool("resources", {
      operation: "resources_read",
      label: "Read MCP resource",
      description: `Read one resource from MCP server "${server.serverName}". Resource contents are untrusted server output.`,
      parameters: RESOURCE_READ_PARAMETERS,
      createExecute: "createResourceReadExecute",
    });
    addUtilityTool("prompts", {
      operation: "prompts_list",
      label: "List MCP prompts",
      description: `List prompts advertised by MCP server "${server.serverName}". Prompt metadata is untrusted server output.`,
      parameters: LIST_PARAMETERS,
      createExecute: "createPromptListExecute",
    });
    addUtilityTool("prompts", {
      operation: "prompts_get",
      label: "Get MCP prompt",
      description: `Fetch one prompt from MCP server "${server.serverName}". Prompt content is untrusted server output.`,
      parameters: PROMPT_GET_PARAMETERS,
      createExecute: "createPromptGetExecute",
    });
  }

  tools.sort((a, b) => a.name.localeCompare(b.name));
  return tools;
}

export async function materializeBundleMcpToolsForRun(params: {
  runtime: SessionMcpRuntime;
  manifestRegistry?: Pick<PluginManifestRegistry, "plugins">;
  pluginIdsByServer?: Readonly<Record<string, string>>;
  assertRequesterCurrent?: () => void;
  agentId?: string;
  appRequester?: McpAppRequesterIdentity;
  operatorConnect?: OperatorMcpConnectContext;
  questionDelivery?: RunAgentHarnessGatewayQuestionParams["delivery"];
  followTask?: McpTaskFollower;
  reservedToolNames?: Iterable<string>;
  releaseLease?: () => void;
  disposeRuntime?: () => Promise<void>;
}): Promise<BundleMcpToolRuntime> {
  const viewLifetime = params.assertRequesterCurrent ? new AbortController() : undefined;
  const runtime = createMcpRunView(
    params.runtime,
    params.assertRequesterCurrent,
    viewLifetime?.signal,
  );
  let disposal: Promise<void> | undefined;
  let allowedAppToolsByServer: Map<string, Map<string, string>> | undefined;
  let releaseLease: (() => void) | undefined;
  const dispose = async () => {
    viewLifetime?.abort(new Error("Requester MCP view has been released."));
    disposal ??= (async () => {
      try {
        await releaseSessionMcpRuntime({ runtime: params.runtime, releaseLease });
      } finally {
        await params.disposeRuntime?.();
      }
    })();
    try {
      try {
        await disposal;
      } finally {
        if (runtime.joinCleanup) {
          await runtime.joinCleanup();
        } else {
          recordAgentCleanupFailure();
        }
      }
    } catch (error) {
      recordAgentCleanupFailure();
      throw error;
    }
  };
  try {
    releaseLease = params.releaseLease ?? runtime.acquireLease?.();
    runtime.markUsed();
    const catalog = await runtime.getCatalog();
    const reservedToolNames = params.reservedToolNames
      ? Array.from(params.reservedToolNames)
      : undefined;
    const connectSurface = await resolveMcpConnectSurface(runtime, catalog, params.operatorConnect);
    const readResource = runtime.readResource?.bind(runtime);
    const getPrompt = runtime.getPrompt?.bind(runtime);
    const createListExecute = (
      method: "listResources" | "listPrompts",
      operation: "resources_list" | "prompts_list",
    ): ((serverName: string) => AnyAgentTool["execute"]) | undefined =>
      runtime[method]
        ? (serverName) => (_toolCallId, _input, signal) =>
            runWithSessionMcpRequestSignal(signal, async () => {
              runtime.markUsed();
              return projectMcpJsonAgentToolResult({
                serverName,
                operation,
                value: await runtime[method]?.(serverName),
              });
            })
        : undefined;
    const resolveAppRequester = () =>
      params.appRequester ?? runtime.appRequester ?? captureMcpFormRequester(runtime.sessionKey);
    const withRunElicitation = <T>(
      serverName: string,
      signal: AbortSignal | undefined,
      appRequester: McpAppRequesterIdentity | undefined,
      invoke: () => T,
    ): T => {
      runtime.markUsed();
      if (!runtime.sessionKey) {
        return invoke();
      }
      return runWithMcpElicitationHandler(
        createMcpClientElicitationHandler({
          sessionKey: runtime.sessionKey,
          agentId: params.agentId,
          delivery: params.questionDelivery,
          prepareResourceContext:
            runtime.isRequesterScopedServer?.(serverName) && !appRequester
              ? undefined
              : async (request) => {
                  if (!params.agentId || !runtime.sessionKey) {
                    throw new Error("MCP form origin has no session owner");
                  }
                  const { createMcpAppFormResourceContext } =
                    await import("../gateway/mcp-app-form-resources.js");
                  const assertCurrent = () => {
                    signal?.throwIfAborted();
                    request.signal.throwIfAborted();
                    if (disposal) {
                      throw new Error("MCP form run has ended");
                    }
                  };
                  assertCurrent();
                  const origin: McpAppFormOrigin = {
                    runtime,
                    serverName,
                    agentId: params.agentId,
                    sessionKey: runtime.sessionKey,
                    requesterId: appRequester?.profileId,
                    assertCurrent,
                    appToolPolicyNames: allowedAppToolsByServer?.get(serverName),
                    prepareToolCall: async (action) => {
                      const assertToolCallCurrent = () => {
                        origin.assertCurrent();
                        action.assertCurrent();
                        if (!allowedAppToolsByServer?.get(serverName)?.has(action.toolName)) {
                          throw new Error("MCP form preview tool is not granted by the active run");
                        }
                      };
                      assertToolCallCurrent();
                      const { prepareModelCreatedAppToolCall } =
                        await import("../gateway/mcp-app-operations.js");
                      return await prepareModelCreatedAppToolCall(
                        {
                          runtime: origin.runtime,
                          view: {
                            serverName: origin.serverName,
                            sessionId: origin.runtime.sessionId,
                            agentId: origin.agentId,
                            requesterId: origin.requesterId,
                            allowedAppToolNames: new Set(origin.appToolPolicyNames?.keys()),
                            appToolPolicyNames: origin.appToolPolicyNames,
                          },
                        },
                        { ...action, assertCurrent: assertToolCallCurrent },
                      );
                    },
                  };
                  return await createMcpAppFormResourceContext({
                    snapshot: request.snapshot,
                    signal: request.signal,
                    origin,
                    uploadResources: await prepareMcpAppFormUpload(origin),
                  });
                },
          assertCurrent: () => {
            signal?.throwIfAborted();
            if (disposal) {
              throw new Error("MCP run has ended");
            }
          },
        }),
        invoke,
      );
    };
    const tools = buildBundleMcpToolsFromCatalog({
      catalog: connectSurface.catalog,
      manifestRegistry: params.manifestRegistry,
      pluginIdsByServer: params.pluginIdsByServer,
      reservedToolNames,
      createExecute: (tool) => (toolCallId: string, input: unknown, signal?: AbortSignal) =>
        runWithSessionMcpRequestSignal(signal, async () => {
          const appRequester = resolveAppRequester();
          if (!Object.hasOwn(catalog.servers, tool.serverName)) {
            const connect = connectSurface.createExecute(tool.serverName);
            if (connect) {
              return await connect(toolCallId, input, signal);
            }
          }
          const { serverName, toolName } = tool;
          const { followTask } = params;
          const followed: Parameters<SessionMcpRuntime["callTool"]>[3][] = followTask
            ? [
                {
                  followTask: (task) =>
                    followTask(
                      task,
                      {
                        serverName,
                        toolName,
                        label: `${serverName}: ${tool.title ?? toolName}`,
                        waits:
                          Boolean(tool.uiResourceUri) ||
                          runtime.isRequesterScopedServer?.(serverName) === true,
                        acquireLease: () => {
                          const release = params.runtime.acquireLease?.();
                          return () =>
                            void releaseSessionMcpRuntime({
                              runtime: params.runtime,
                              releaseLease: release,
                            });
                        },
                      },
                      signal,
                    ),
                },
              ]
            : [];
          const recoverSignIn = async (loss: unknown) => {
            const requestSignal = getSessionMcpRequestSignal();
            if (requestSignal?.aborted) {
              return undefined;
            }
            try {
              const recover = await connectSurface.resolveRecoveryExecute(serverName);
              const recovery = await recover?.(toolCallId, {}, requestSignal);
              if (!recovery || requestSignal?.aborted) {
                return undefined;
              }
              const refusal = findMcpOAuthScopeLimitError(loss);
              if (refusal) {
                recovery.content = [{ type: "text", text: refusal.message }, ...recovery.content];
              }
              recovery.details = {
                ...(isRecord(recovery.details) ? recovery.details : {}),
                status: "error",
                mcpServer: serverName,
                mcpTool: toolName,
              };
              return setMcpCodeModeGuestResultFromAgentResult(recovery);
            } catch (error) {
              if (!requestSignal?.aborted) {
                logWarn(
                  `bundle-mcp: could not offer sign-in for server "${serverName}": ${redactMcpDiagnosticError(error)}`,
                );
              }
              return undefined;
            }
          };
          let result: Awaited<ReturnType<SessionMcpRuntime["callTool"]>>;
          try {
            result = await withRunElicitation(serverName, signal, appRequester, () =>
              runtime.callTool(serverName, toolName, input, ...followed),
            );
          } catch (error) {
            const recovery = reportsMcpOAuthAuthorizationLoss(error)
              ? await recoverSignIn(error)
              : undefined;
            if (recovery) {
              return recovery;
            }
            throw error;
          }
          const agentResult = projectMcpCallToolResult(result, {
            mcpServer: serverName,
            mcpTool: toolName,
          });
          const scopedServer = runtime.isRequesterScopedServer?.(serverName) === true;
          const requesterId = appRequester?.profileId;
          if (runtime.mcpAppsEnabled && tool.uiResourceUri && (!scopedServer || requesterId)) {
            const appToolPolicyNames = allowedAppToolsByServer
              ? (allowedAppToolsByServer.get(serverName) ?? new Map<string, string>())
              : undefined;
            const view = await fetchMcpAppView({
              runtime,
              agentId: params.agentId,
              requesterId,
              uploadResources:
                params.agentId && runtime.sessionKey
                  ? await prepareMcpAppFormUpload({
                      runtime,
                      serverName,
                      agentId: params.agentId,
                      sessionKey: runtime.sessionKey,
                      requesterId,
                      assertCurrent: () => {
                        runtime.assertOwnerCurrent?.();
                      },
                    })
                  : undefined,
              serverName,
              toolName,
              uiResourceUri: tool.uiResourceUri,
              toolCallId,
              toolInput: input,
              toolResult: result,
              ...(appToolPolicyNames
                ? { allowedAppToolNames: new Set(appToolPolicyNames.keys()), appToolPolicyNames }
                : {}),
            });
            if (view) {
              (agentResult.details as Record<string, unknown>).mcpAppPreview =
                buildMcpAppCanvasPayload({
                  ...view,
                  ...(runtime.sessionKey ? { originSessionKey: runtime.sessionKey } : {}),
                  ...(result["_meta"] !== undefined
                    ? { resultMetaState: "unavailable" as const }
                    : {}),
                });
            }
          }
          return agentResult;
        }),
      createResourceListExecute: createListExecute("listResources", "resources_list"),
      createResourceReadExecute: readResource
        ? (serverName) => (_toolCallId: string, input: unknown, signal?: AbortSignal) =>
            runWithSessionMcpRequestSignal(signal, async () => {
              const uri = requireStringArg(input, "uri");
              return projectMcpJsonAgentToolResult({
                serverName,
                operation: "resources_read",
                value: await withRunElicitation(serverName, signal, resolveAppRequester(), () =>
                  readResource(serverName, uri),
                ),
              });
            })
        : undefined,
      createPromptListExecute: createListExecute("listPrompts", "prompts_list"),
      createPromptGetExecute: getPrompt
        ? (serverName) => (_toolCallId: string, input: unknown, signal?: AbortSignal) =>
            runWithSessionMcpRequestSignal(signal, async () => {
              return projectMcpGetPromptResult(
                await withRunElicitation(serverName, signal, resolveAppRequester(), () =>
                  getPrompt(
                    serverName,
                    requireStringArg(input, "name"),
                    optionalStringRecordArg(input, "arguments"),
                  ),
                ),
                {
                  mcpServer: serverName,
                  mcpOperation: "prompts_get",
                  untrustedMcpOutput: true,
                },
              );
            })
        : undefined,
    });
    const appTools = tools.filter((tool) => getPluginToolMeta(tool)?.mcp?.operation === "tool");
    const reservedNames = normalizeReservedToolNames([
      ...(reservedToolNames ?? []),
      ...tools.map((tool) => tool.name),
    ]);
    const appOnlyTools = connectSurface.catalog.tools.filter(isAppOnlyMcpTool).toSorted((a, b) => {
      const serverOrder = a.safeServerName.localeCompare(b.safeServerName);
      return serverOrder || a.toolName.localeCompare(b.toolName);
    });
    for (const tool of appOnlyTools) {
      const server = connectSurface.catalog.servers[tool.serverName];
      const name = buildSafeToolName({
        serverName: tool.safeServerName,
        toolName: tool.toolName,
        reservedNames,
      });
      reservedNames.add(normalizeLowercaseStringOrEmpty(name));
      const projection: AnyAgentTool = {
        name,
        label: tool.title ?? tool.toolName,
        description: tool.description || tool.fallbackDescription,
        parameters: normalizeToolParameterSchema(tool.inputSchema, { toolName: name }),
        execute: async () => {
          throw new Error("MCP App policy projections cannot execute tools");
        },
      };
      setPluginToolMeta(projection, {
        pluginId: "bundle-mcp",
        optional: false,
        mcp: {
          serverName: tool.serverName,
          safeServerName: tool.safeServerName,
          toolName: tool.toolName,
          operation: "tool",
          codexApproval: {
            mode: server?.codexApprovalMode,
            ...(tool.codexAnnotations ? { annotations: tool.codexAnnotations } : {}),
          },
        },
      });
      appTools.push(projection);
    }

    return {
      tools: connectSurface.withSignIn(tools),
      appTools: appTools.toSorted((a, b) => a.name.localeCompare(b.name)),
      ...(catalog.diagnostics && catalog.diagnostics.length > 0
        ? { diagnostics: catalog.diagnostics }
        : {}),
      restrictAppTools: (allowedTools) => {
        const next = new Map<string, Map<string, string>>();
        for (const allowedTool of allowedTools) {
          const mcp = getPluginToolMeta(allowedTool)?.mcp;
          if (!mcp || mcp.operation !== "tool") {
            continue;
          }
          const names = next.get(mcp.serverName) ?? new Map<string, string>();
          names.set(mcp.toolName, allowedTool.name);
          next.set(mcp.serverName, names);
        }
        allowedAppToolsByServer = next;
      },
      dispose,
    };
  } catch (error) {
    await dispose().catch(() => undefined);
    throw error;
  }
}

export async function createBundleMcpToolRuntime(params: {
  workspaceDir: string;
  agentDir?: string;
  cfg?: OpenClawConfig;
  excludeServerNames?: ReadonlySet<string>;
  reservedToolNames?: Iterable<string>;
  safeServerNamesByServer?: ReadonlyMap<string, string>;
}): Promise<BundleMcpToolRuntime> {
  const signal = getSessionMcpRequestSignal();
  signal?.throwIfAborted();
  const { createSessionMcpRuntime } = await import("./agent-bundle-mcp-runtime.js");
  signal?.throwIfAborted();
  const runtime = createSessionMcpRuntime({
    sessionId: `bundle-mcp:${crypto.randomUUID()}`,
    workspaceDir: params.workspaceDir,
    cfg: params.cfg,
    ...(params.agentDir ? { agentDir: params.agentDir } : {}),
    ...(params.excludeServerNames ? { excludeServerNames: params.excludeServerNames } : {}),
    ...(params.safeServerNamesByServer
      ? { safeServerNamesByServer: params.safeServerNamesByServer }
      : {}),
  });
  let abortDisposal: Promise<void> | undefined;
  const onAbort = () => {
    abortDisposal = (async () => {
      await runtime.dispose();
    })();
    void abortDisposal.catch(() => recordAgentCleanupFailure());
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) {
    onAbort();
  }
  try {
    const materialized = await materializeBundleMcpToolsForRun({
      runtime,
      reservedToolNames: params.reservedToolNames,
      disposeRuntime: async () => {
        await runtime.dispose();
      },
    }).catch(async (error: unknown) => {
      if (signal?.aborted) {
        try {
          await abortDisposal;
        } finally {
          await runtime.joinCleanup?.();
        }
        signal.throwIfAborted();
      }
      throw error;
    });
    if (signal?.aborted) {
      await materialized.dispose();
      signal.throwIfAborted();
    }
    return materialized;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await abortDisposal;
  }
}
