import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { z } from "zod";
import type { McpCatalogTool, McpToolCatalog } from "../agents/agent-bundle-mcp-catalog.types.js";
import { peekSessionMcpRuntime } from "../agents/agent-bundle-mcp-manager-api.js";
import { completeDeferredSessionMcpRuntimeRetirement } from "../agents/agent-bundle-mcp-manager-cleanup.js";
import {
  getSessionMcpRequestSignal,
  runWithSessionMcpRequestSignal,
} from "../agents/agent-bundle-mcp-request-context.js";
import { sessionMcpRuntimeOwners } from "../agents/agent-bundle-mcp-runtime-owner.js";
import type { SessionMcpRuntime } from "../agents/agent-bundle-mcp-types.js";
import { createGatewayToolPolicyAssertion } from "../agents/gateway-tool-policy.js";
import {
  createMcpClientElicitationHandler,
  runWithMcpElicitationHandler,
} from "../agents/mcp-client-elicitation.js";
import {
  acquireMcpAppViewRequest,
  getMcpAppViewLease,
  getMcpAppViewLeaseForSession,
  type McpAppFormOrigin,
  type McpFormResourceUpload,
  type McpAppViewLease,
} from "../agents/mcp-ui-resource.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { formatErrorMessage } from "../infra/errors.js";
import { logWarn } from "../logger.js";
import { getPluginToolMeta } from "../plugins/tool-metadata.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { restoreMcpAppView } from "./mcp-app-reconstruction.js";
import { operatorRefusalText } from "./operator-refusal.js";
import { resolveGatewayOperatorRoleActor } from "./operator-role-policy.js";
import type {
  GatewayRequestContext,
  GatewayRequestHandlerOptions,
} from "./server-methods/types.js";

export function resolveMcpAppRequesterId(
  client: GatewayRequestHandlerOptions["client"],
): string | undefined {
  const actor = resolveGatewayOperatorRoleActor(client);
  return (
    client?.authenticatedUserProfile?.profileId ??
    (actor?.kind === "operator" ? actor.profileId : undefined)
  );
}

export type McpAppActiveView = NonNullable<Awaited<ReturnType<typeof restoreMcpAppView>>>;

export type McpAppPolicyContext = Pick<
  GatewayRequestContext,
  "getRuntimeConfig" | "sessionRowProjectionOwner"
>;

export class McpAppViewExpiredError extends Error {
  constructor() {
    super("MCP App view expired or is not authorized for this session");
    this.name = "McpAppViewExpiredError";
  }
}

const McpAppOperationSchema = z.discriminatedUnion("method", [
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ReadResourceRequestSchema,
]);
export type McpAppOperation = z.infer<typeof McpAppOperationSchema>;

function isAppCallableTool(
  view: Pick<McpAppViewLease, "serverName" | "allowedAppToolNames">,
  tool: McpCatalogTool,
): boolean {
  return (
    tool.serverName === view.serverName &&
    (tool.uiVisibility === undefined || tool.uiVisibility.includes("app")) &&
    (view.allowedAppToolNames === undefined || view.allowedAppToolNames.has(tool.toolName))
  );
}

function isAppCallableListedTool(tool: { _meta?: Record<string, unknown> }): boolean {
  const visibility = asOptionalRecord(tool._meta?.ui)?.visibility;
  return !Array.isArray(visibility) || visibility.includes("app");
}

export async function requireMcpAppInteraction(view: McpAppViewLease): Promise<void> {
  if (view.readOnly === true || view.allowedAppToolNames === undefined) {
    throw new Error("MCP App view is read-only");
  }
  if (view.authorizeAppInteraction && !(await view.authorizeAppInteraction())) {
    throw new Error("MCP App widget grant is no longer active");
  }
}

export async function supportsMcpAppInteraction(view: McpAppViewLease): Promise<boolean> {
  try {
    await requireMcpAppInteraction(view);
    return true;
  } catch {
    return false;
  }
}

export async function resolveMcpAppAllowedToolNames(active: McpAppActiveView): Promise<string[]> {
  if (active.view.readOnly === true || active.view.allowedAppToolNames === undefined) {
    return [];
  }
  const catalog = await active.runtime.getCatalog();
  return catalog.tools
    .filter((tool) => isAppCallableTool(active.view, tool))
    .map((tool) => tool.toolName)
    .filter((toolName, index, all) => all.indexOf(toolName) === index)
    .toSorted();
}

async function getRequestCatalog(runtime: SessionMcpRuntime) {
  const signal = getSessionMcpRequestSignal();
  signal?.throwIfAborted();
  return racePromiseWithAbortSignal(runtime.getCatalog(), signal);
}

async function projectedMcpAppTool(
  catalog: McpToolCatalog,
  serverName: string,
  toolName: string,
  operation: "tool" | "resources_read" | "resources_list" = "tool",
) {
  const { buildBundleMcpToolsFromCatalog } =
    await import("../agents/agent-bundle-mcp-materialize.js");
  return buildBundleMcpToolsFromCatalog({
    catalog,
    includeSessionDenied: operation !== "tool",
    includeAppOnlyInventory: operation === "tool",
  }).find((entry) => {
    const mcp = getPluginToolMeta(entry)?.mcp;
    return (
      mcp?.operation === operation && mcp.serverName === serverName && mcp.toolName === toolName
    );
  });
}

async function assertMcpAppGatewayToolPolicy(params: {
  runtime: SessionMcpRuntime;
  serverName: string;
  toolName: string;
  input: unknown;
  config: OpenClawConfig | undefined;
  appToolPolicyNames?: ReadonlyMap<string, string>;
}): Promise<void> {
  if (!params.config?.tools?.gatewayPolicy) {
    return;
  }
  const catalog = await getRequestCatalog(params.runtime);
  const tool = catalog.tools.find(
    (entry) => entry.serverName === params.serverName && entry.toolName === params.toolName,
  );
  const policyName = params.appToolPolicyNames
    ? params.appToolPolicyNames.get(params.toolName)
    : (await projectedMcpAppTool(catalog, params.serverName, params.toolName))?.name;
  if (!tool || !policyName) {
    throw new Error(`MCP tool "${params.toolName}" is not app-callable`);
  }
  createGatewayToolPolicyAssertion(
    {
      name: policyName,
      parameters: tool.inputSchema,
    },
    params.config,
  )(params.input);
}

async function requireCallableTool(
  runtime: SessionMcpRuntime,
  view: McpAppViewLease,
  toolName: string,
): Promise<void> {
  await requireMcpAppInteraction(view);
  const catalog = await getRequestCatalog(runtime);
  const tool = catalog.tools.find(
    (entry) => entry.serverName === view.serverName && entry.toolName === toolName,
  );
  if (!tool || !isAppCallableTool(view, tool)) {
    throw new Error(`MCP tool "${toolName}" is not app-callable`);
  }
}

export async function resolveMcpAppActiveView(params: {
  sessionKey: string;
  agentId?: string;
  viewId: string;
  cfg?: OpenClawConfig;
  restore?: boolean;
  requesterId?: string;
}): Promise<McpAppActiveView> {
  const requireRequester = (active: McpAppActiveView) => {
    if (active.view.requesterId !== undefined && active.view.requesterId !== params.requesterId) {
      throw new McpAppViewExpiredError();
    }
    active.runtime.assertOwnerCurrent?.();
    return active;
  };
  if (params.cfg && params.cfg.mcp?.apps?.enabled !== true) {
    throw new Error("MCP App runtime is unavailable");
  }
  const liveView = params.agentId
    ? getMcpAppViewLeaseForSession(params.viewId, params.sessionKey, params.agentId)
    : undefined;
  if (liveView) {
    if (liveView.runtime.mcpAppsEnabled !== true) {
      throw new Error("MCP App runtime is unavailable");
    }
    return requireRequester({ runtime: liveView.runtime, view: liveView });
  }
  const existingRuntime =
    params.agentId && !parseAgentSessionKey(params.sessionKey)
      ? undefined
      : peekSessionMcpRuntime({ sessionKey: params.sessionKey });
  if (existingRuntime && existingRuntime.mcpAppsEnabled !== true) {
    throw new Error("MCP App runtime is unavailable");
  }
  const existingView = existingRuntime
    ? getMcpAppViewLease(params.viewId, existingRuntime)
    : undefined;
  const restored =
    existingRuntime?.mcpAppsEnabled === true && existingView
      ? { runtime: existingRuntime, view: existingView }
      : params.cfg && params.restore !== false
        ? await restoreMcpAppView({
            cfg: params.cfg,
            agentId: params.agentId,
            sessionKey: params.sessionKey,
            viewId: params.viewId,
          })
        : undefined;
  if (!restored) {
    throw new McpAppViewExpiredError();
  }
  return requireRequester(restored);
}

export async function withMcpAppActiveView<T>(
  active: McpAppActiveView,
  kind: "read" | "tool",
  operation: () => Promise<T> | T,
): Promise<T> {
  active.runtime.assertOwnerCurrent?.();
  active.runtime.markUsed();
  const release = acquireMcpAppViewRequest(active.view, kind);
  const releaseRuntimeLease = active.runtime.acquireLease?.();
  try {
    return await operation();
  } finally {
    release();
    releaseRuntimeLease?.();
    await completeDeferredSessionMcpRuntimeRetirement(active.runtime).catch((error: unknown) => {
      logWarn(`mcp-app: deferred runtime cleanup failed: ${formatErrorMessage(error)}`);
    });
  }
}

async function withMcpAppReadAuthority<T>(
  active: McpAppActiveView,
  operation: () => Promise<T>,
): Promise<T> {
  return await withMcpAppActiveView(active, "read", async () => {
    await requireMcpAppInteraction(active.view);
    const result = await operation();
    await requireMcpAppInteraction(active.view);
    return result;
  });
}

async function assertMcpAppResourcePolicy(
  active: McpAppActiveView,
  operation: "resources_read" | "resources_list",
  request: Parameters<typeof executeMcpAppOperation>[2],
): Promise<void> {
  const [
    { createMcpToolFilter, mcpCatalogToolFilterScope, normalizeMcpToolFilter },
    { getSessionRowProjection },
    { refuseSessionResourceToolPolicy, resolveSessionResourceToolPolicy },
  ] = await Promise.all([
    import("../agents/mcp-tool-filter.js"),
    import("./session-row-projection-access.js"),
    import("./session-resource-tool-policy.js"),
  ]);
  const { runtime, view } = active;
  const context = request?.options ? request.options.context : request?.context;
  const client = request?.options?.client ?? null;
  const projection = getSessionRowProjection(context);
  if (!runtime.sessionKey || !context || !projection) {
    throw new Error("MCP App session policy is unavailable. Reopen the App from its conversation.");
  }
  const cfg = context.getRuntimeConfig();
  const catalog = await getRequestCatalog(runtime);
  const projected = await projectedMcpAppTool(catalog, view.serverName, operation, operation);
  request?.assertCurrent?.();
  request?.options?.signal?.throwIfAborted();
  runtime.assertOwnerCurrent?.();
  const current = projection.sharingTarget({ agentId: view.agentId, key: runtime.sessionKey });
  if (
    context.getRuntimeConfig() !== cfg ||
    cfg.mcp?.apps?.enabled !== true ||
    getSessionRowProjection(context) !== projection ||
    !current ||
    sessionMcpRuntimeOwners.get(runtime)?.isCurrent() === false ||
    (view.requesterId !== undefined && resolveMcpAppRequesterId(client) !== view.requesterId)
  ) {
    throw new Error("MCP App session changed. Reopen the App from its conversation.");
  }
  const configuredServer = cfg.mcp?.servers?.[view.serverName];
  const server = catalog.servers[view.serverName];
  if (
    !projected ||
    !server ||
    (!configuredServer && !server.pluginId && !runtime.assertOwnerCurrent) ||
    (configuredServer?.enabled === false &&
      current.entry.toolOverrides?.mcpServers?.[view.serverName] !== true) ||
    current.entry.toolOverrides?.mcpServers?.[view.serverName] === false ||
    current.entry.toolOverrides?.mcpToolsDeny?.[view.serverName]?.includes(operation) ||
    (configuredServer &&
      !createMcpToolFilter(
        normalizeMcpToolFilter(configuredServer.toolFilter),
        mcpCatalogToolFilterScope(catalog, view.serverName),
      )(operation))
  ) {
    return refuseSessionResourceToolPolicy(
      operatorRefusalText("tool-policy-denies", "access these App resources"),
    );
  }
  resolveSessionResourceToolPolicy({
    config: cfg,
    client,
    current,
    readPreparedSessionEntry: (source) => projection.sharingTarget(source)?.entry,
    toolName: projected.name,
    toolMeta: getPluginToolMeta(projected),
    assertNativeRuntimeCurrent: runtime.assertOwnerCurrent,
  });
}

export async function prepareModelCreatedAppToolCall(
  active: {
    runtime: SessionMcpRuntime;
    view: Pick<
      McpAppViewLease,
      | "serverName"
      | "sessionId"
      | "agentId"
      | "requesterId"
      | "allowedAppToolNames"
      | "appToolPolicyNames"
    >;
  },
  request: (
    | { options: GatewayRequestHandlerOptions }
    | { options?: undefined; context: McpAppPolicyContext | undefined }
  ) & {
    toolName: string;
    input: Record<string, unknown>;
    view?: McpAppViewLease;
    assertCurrent: () => void;
  },
): Promise<() => void> {
  const [
    { loadSessionMcpConfig },
    { createMcpToolFilter, mcpCatalogToolFilterScope, normalizeMcpToolFilter },
    { requiresMcpCodexToolApproval, resolveProjectedMcpCodexToolApprovalMode },
    { getSessionRowProjection },
    { resolveSessionResourceToolPolicy },
    { requestMcpAppToolApproval },
  ] = await Promise.all([
    import("../agents/agent-bundle-mcp-runtime-config.js"),
    import("../agents/mcp-tool-filter.js"),
    import("../agents/mcp-codex-tool-approval.js"),
    import("./session-row-projection-access.js"),
    import("./session-resource-tool-policy.js"),
    import("./mcp-app-tool-approval.js"),
  ]);
  request.assertCurrent();
  const { runtime, view } = active;
  const { options } = request;
  const context = options ? options.context : request.context;
  const client = options?.client ?? null;
  const sessionKey = runtime.sessionKey;
  const projection = getSessionRowProjection(context);
  if (!sessionKey || !projection || !context) {
    throw new Error("MCP App current session policy is unavailable");
  }
  const cfg = context.getRuntimeConfig();
  const query = { agentId: view.agentId, key: sessionKey };
  const requesterId = resolveMcpAppRequesterId(client);
  const current = () => {
    request.assertCurrent();
    if (
      context.getRuntimeConfig() !== cfg ||
      cfg.mcp?.apps?.enabled !== true ||
      getSessionRowProjection(context) !== projection ||
      resolveMcpAppRequesterId(client) !== requesterId ||
      (view.requesterId !== undefined && requesterId !== view.requesterId)
    ) {
      throw new Error("MCP App requester or configuration changed");
    }
    const target = projection.sharingTarget(query);
    if (
      !target ||
      target.entry.sessionId !== runtime.sessionId ||
      view.sessionId !== runtime.sessionId
    ) {
      throw new Error("MCP App session changed");
    }
    return target;
  };
  const initial = current();
  const expectedLifecycleRevision = initial.entry.lifecycleRevision;
  const { loaded } = loadSessionMcpConfig({
    workspaceDir: runtime.workspaceDir,
    cfg,
    toolOverrides: initial.entry.toolOverrides,
  });
  const rawServer = loaded.mcpServers[view.serverName];
  const catalog = runtime.peekCatalog();
  const server = catalog?.servers[view.serverName];
  const tool = catalog?.tools.find(
    (entry) => entry.serverName === view.serverName && entry.toolName === request.toolName,
  );
  if (
    !catalog ||
    !server ||
    !tool ||
    (!rawServer && !(runtime.assertOwnerCurrent && server.pluginId))
  ) {
    throw new Error("MCP App approval origin is not known to the current server/native owner");
  }
  const projected = await projectedMcpAppTool(catalog, view.serverName, request.toolName);
  const policyName = view.appToolPolicyNames
    ? view.appToolPolicyNames.get(request.toolName)
    : projected?.name;
  if (!projected || !policyName) {
    throw new Error("MCP App current tool projection is unavailable");
  }
  const expectedToolPolicy = JSON.stringify({ server, tool });
  const assertPolicy = () => {
    const live = current();
    if (live.entry.lifecycleRevision !== expectedLifecycleRevision) {
      throw new Error("MCP App session lifecycle changed");
    }
    const currentCatalog = runtime.peekCatalog();
    const currentTool = currentCatalog?.tools.find(
      (entry) => entry.serverName === view.serverName && entry.toolName === request.toolName,
    );
    if (
      !currentCatalog ||
      !currentTool ||
      !isAppCallableTool(view, currentTool) ||
      currentTool.deniedBySession ||
      JSON.stringify({ server: currentCatalog.servers[view.serverName], tool: currentTool }) !==
        expectedToolPolicy ||
      live.entry.toolOverrides?.mcpServers?.[view.serverName] === false ||
      live.entry.toolOverrides?.mcpToolsDeny?.[view.serverName]?.includes(request.toolName) ||
      (rawServer &&
        !createMcpToolFilter(
          normalizeMcpToolFilter(rawServer.toolFilter),
          mcpCatalogToolFilterScope(currentCatalog, view.serverName),
        )(request.toolName))
    ) {
      throw new Error("MCP App tool is denied by current policy");
    }
    resolveSessionResourceToolPolicy({
      config: cfg,
      client,
      current: live,
      readPreparedSessionEntry: (source) => projection.sharingTarget(source)?.entry,
      toolName: policyName,
      toolMeta: getPluginToolMeta(projected),
      assertNativeRuntimeCurrent: runtime.assertOwnerCurrent,
    });
    return requiresMcpCodexToolApproval({
      mode: rawServer
        ? resolveProjectedMcpCodexToolApprovalMode(view.serverName, rawServer)
        : "prompt",
      fullPermission: live.entry.permissionMode === "full",
      annotations: currentTool.codexAnnotations,
    });
  };
  const approvalRequired = assertPolicy();
  if (approvalRequired) {
    if (!options) {
      throw new Error("This App tool requires an authenticated request for approval");
    }
    await requestMcpAppToolApproval({
      options,
      agentId: view.agentId,
      sessionKey,
      serverName: view.serverName,
      toolName: request.toolName,
      input: request.input,
      view: request.view,
      requesterId,
      signal: options.signal,
      assertCurrent: () => {
        assertPolicy();
      },
    });
  }
  const assertExecutionCurrent = () => {
    if (assertPolicy() && !approvalRequired) {
      throw new Error("MCP App approval policy changed before execution");
    }
  };
  assertExecutionCurrent();
  return assertExecutionCurrent;
}

export async function executeMcpAppOperation(
  active: McpAppActiveView,
  operation: McpAppOperation,
  request?:
    | { options: GatewayRequestHandlerOptions; assertCurrent: () => void }
    | { options?: undefined; assertCurrent?: undefined; context: McpAppPolicyContext | undefined },
): Promise<unknown> {
  const { runtime, view } = active;
  if (operation.method === "tools/call") {
    return await withMcpAppActiveView(active, "tool", async () => {
      await requireCallableTool(runtime, view, operation.params.name);
      await requireMcpAppInteraction(view);
      const input = operation.params.arguments ?? {};
      await assertMcpAppGatewayToolPolicy({
        runtime,
        serverName: view.serverName,
        toolName: operation.params.name,
        input,
        appToolPolicyNames: view.appToolPolicyNames,
        config: request?.options
          ? request.options.context.getRuntimeConfig()
          : request?.context?.getRuntimeConfig(),
      });
      const assertViewCurrent = () => {
        request?.assertCurrent?.();
        runtime.assertOwnerCurrent?.();
        request?.options?.signal?.throwIfAborted();
        if (
          getMcpAppViewLease(view.viewId, runtime) !== view ||
          view.readOnly ||
          view.allowedAppToolNames === undefined
        ) {
          throw new McpAppViewExpiredError();
        }
      };
      let assertPreparedPolicy: void | (() => void);
      const assertCurrent = () => {
        assertViewCurrent();
        if (assertPreparedPolicy) {
          assertPreparedPolicy();
        }
      };
      if (view.prepareToolCall) {
        if (!request?.options) {
          throw new Error("This App tool requires an authenticated request for approval");
        }
        assertPreparedPolicy = await view.prepareToolCall({
          options: request.options,
          toolName: operation.params.name,
          input,
          view,
          assertCurrent: assertViewCurrent,
          signal: request.options.signal,
        });
        assertCurrent();
      } else {
        assertPreparedPolicy = await prepareModelCreatedAppToolCall(active, {
          ...(request?.options ? { options: request.options } : { context: request?.context }),
          toolName: operation.params.name,
          input,
          view,
          assertCurrent: assertViewCurrent,
        });
      }
      await requireMcpAppInteraction(view);
      if (request?.options) {
        if (!runtime.sessionKey) {
          throw new Error("MCP App session is unavailable");
        }
        return await callMcpAppToolWithElicitation({
          options: request.options,
          origin: {
            runtime,
            serverName: view.serverName,
            agentId: view.agentId,
            sessionKey: runtime.sessionKey,
            requesterId: resolveMcpAppRequesterId(request.options.client),
            assertCurrent,
            appToolPolicyNames: view.appToolPolicyNames,
            prepareToolCall: view.prepareToolCall,
          },
          toolName: operation.params.name,
          input,
          assertCurrent,
          uploadResources: view.uploadResources,
          ...(view.hostFile
            ? {
                _meta: {
                  "openai/resource": { path: path.join(view.hostFile.rootDir, view.hostFile.path) },
                },
              }
            : {}),
        });
      }
      if (view.hostFile) {
        return await runtime.callTool(view.serverName, operation.params.name, input, {
          _meta: {
            "openai/resource": { path: path.join(view.hostFile.rootDir, view.hostFile.path) },
          },
          assertCurrent,
        });
      }
      return await runtime.callTool(view.serverName, operation.params.name, input, {
        assertCurrent,
      });
    });
  }
  return await withMcpAppReadAuthority(active, async () => {
    if (operation.method !== "tools/list") {
      await assertMcpAppResourcePolicy(
        active,
        operation.method === "resources/read" ? "resources_read" : "resources_list",
        request,
      );
    }
    switch (operation.method) {
      case "tools/list": {
        if (!runtime.listTools) {
          throw new Error("MCP tools/list is unavailable");
        }
        const [listed, catalog] = await Promise.all([
          runtime.listTools(
            view.serverName,
            operation.params?.cursor !== undefined
              ? { cursor: operation.params.cursor }
              : undefined,
          ),
          getRequestCatalog(runtime),
        ]);
        const allowed = new Set(
          catalog.tools
            .filter((tool) => isAppCallableTool(view, tool))
            .map((tool) => tool.toolName),
        );
        return {
          ...listed,
          tools: listed.tools.filter(
            (tool) => allowed.has(tool.name.trim()) && isAppCallableListedTool(tool),
          ),
        };
      }
      case "resources/list": {
        if (!runtime.listResources) {
          throw new Error("MCP resources/list is unavailable");
        }
        const resources = await runtime.listResources(view.serverName);
        return Array.isArray(resources) ? { resources } : resources;
      }
      case "resources/templates/list":
        if (!runtime.listResourceTemplates) {
          throw new Error("MCP resources/templates/list is unavailable");
        }
        return await runtime.listResourceTemplates(
          view.serverName,
          operation.params?.cursor !== undefined ? { cursor: operation.params.cursor } : undefined,
        );
      case "resources/read":
        if (!runtime.readResource) {
          throw new Error("MCP resources/read is unavailable");
        }
        return await runtime.readResource(view.serverName, operation.params.uri);
      default: {
        const unsupported: never = operation;
        throw new Error(`Unsupported MCP App operation: ${String(unsupported)}`);
      }
    }
  });
}

export function parseMcpAppOperation(value: unknown): McpAppOperation | undefined {
  const parsed = McpAppOperationSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export async function callMcpAppToolWithElicitation(params: {
  options: GatewayRequestHandlerOptions;
  origin: McpAppFormOrigin;
  toolName: string;
  input: Record<string, unknown>;
  assertCurrent: () => void;
  signal?: AbortSignal;
  uploadResources?: McpFormResourceUpload;
  _meta?: Record<string, unknown>;
}) {
  const signals = [params.options.signal, params.signal, getSessionMcpRequestSignal()].filter(
    (signal): signal is AbortSignal => signal !== undefined,
  );
  const signal = signals.length ? AbortSignal.any(signals) : new AbortController().signal;
  const assertCurrent = () => {
    signal.throwIfAborted();
    params.assertCurrent();
    params.origin.assertCurrent();
  };
  assertCurrent();
  await assertMcpAppGatewayToolPolicy({
    runtime: params.origin.runtime,
    serverName: params.origin.serverName,
    toolName: params.toolName,
    input: params.input,
    appToolPolicyNames: params.origin.appToolPolicyNames,
    config: params.options.context.getRuntimeConfig(),
  });
  const questions = new Map<string, import("./question-manager.js").QuestionObservation>();
  const retireQuestions = () => {
    const manager = params.options.context.questionManager;
    for (const [id, observation] of questions) {
      try {
        if (manager && observation.isCurrent() && observation.record.status === "pending") {
          manager.cancel(id, "mcp-app-request-retired");
        }
      } catch (error) {
        logWarn(`mcp-app: question cleanup failed: ${formatErrorMessage(error)}`);
      }
      questions.delete(id);
    }
  };
  signal.addEventListener("abort", retireQuestions, { once: true });
  const gatewayCall: import("../agents/harness/gateway-question-dispatch.js").AgentQuestionDispatcher =
    {
      version: 2,
      call: async ({ method, params: requestParams, signal: requestSignal, authority }) => {
        const assertDispatchCurrent = () => {
          assertCurrent();
          if (authority.kind === "source-bound") {
            authority.assertCurrent();
          }
        };
        assertDispatchCurrent();
        const { handleGatewayRequest } = await import("./server-methods.js");
        assertDispatchCurrent();
        return await new Promise<unknown>((resolve, reject) => {
          void handleGatewayRequest({
            req: { type: "req", id: randomUUID(), method, params: requestParams },
            client: params.options.client,
            context: params.options.context,
            methodRegistry: params.options.context.getGatewayMethodRegistry?.(),
            isWebchatConnect: params.options.isWebchatConnect,
            signal: requestSignal ?? signal,
            sessionMutationCommitGuard: assertDispatchCurrent,
            hasCurrentClientAuthority: params.options.hasCurrentClientAuthority,
            respond: (ok, result, error) => {
              if (!ok) {
                reject(new Error(error?.message ?? "App question request failed"));
                return;
              }
              if (method === "question.request") {
                const id = asOptionalRecord(result)?.id;
                const observation =
                  typeof id === "string"
                    ? params.options.context.questionManager?.observe(id)
                    : undefined;
                if (observation && typeof id === "string") {
                  questions.set(id, observation);
                  if (signal.aborted) {
                    retireQuestions();
                  }
                }
              }
              resolve(result);
            },
          }).catch(reject);
        });
      },
    };
  const handler = createMcpClientElicitationHandler({
    sessionKey: params.origin.sessionKey,
    agentId: params.origin.agentId,
    assertCurrent,
    gatewayCall,
    prepareResourceContext: async (request) => {
      const { createMcpAppFormResourceContext } = await import("./mcp-app-form-resources.js");
      assertCurrent();
      return createMcpAppFormResourceContext({
        snapshot: request.snapshot,
        signal: request.signal,
        origin: params.origin,
        uploadResources: params.uploadResources,
      });
    },
  });
  try {
    return await runWithSessionMcpRequestSignal(signal, () =>
      runWithMcpElicitationHandler(handler, () =>
        params.origin.runtime.callTool(params.origin.serverName, params.toolName, params.input, {
          ...(params._meta ? { _meta: params._meta } : {}),
          assertCurrent,
        }),
      ),
    );
  } finally {
    signal.removeEventListener("abort", retireQuestions);
    retireQuestions();
  }
}
