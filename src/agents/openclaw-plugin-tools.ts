import { randomUUID } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { getAgentToolAssistantTurnId } from "../../packages/agent-core/src/tool-execution-context.js";
import { getRuntimeConfigSnapshot, selectLiveRuntimeConfig } from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  resolveMessageActionTurnAuthorization,
  resolveMessageActionTurnCapability,
  selectMessageActionRequesterIdentity,
} from "../gateway/message-action-turn-capability.js";
import { listConnectedNodePluginTools } from "../gateway/node-plugin-tool-snapshot.js";
import {
  NODE_MCP_TOOL_CALL_GATEWAY_TIMEOUT_MS,
  NODE_MCP_TOOL_CALL_TIMEOUT_MS,
  NODE_MCP_TOOLS_CALL_COMMAND,
  NODE_PLUGIN_TOOL_CALL_GATEWAY_TIMEOUT_MS,
  NODE_PLUGIN_TOOL_CALL_TIMEOUT_MS,
} from "../infra/node-commands.js";
import { resolveAgentScopedOutboundMediaAccess } from "../media/read-capability.js";
import { resolveProviderAuthScope } from "../plugins/provider-auth-scope.js";
import { getActivePluginRegistry, getActivePluginRegistryVersion } from "../plugins/runtime.js";
import {
  getInProcessGatewayRequestContext,
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeRegistryScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { getPluginRuntimeLoadContext } from "../plugins/runtime/load-context.js";
import { createPluginToolAllowlist } from "../plugins/tool-grant-allowlist.js";
import {
  copyPluginToolMeta,
  getPluginToolMeta,
  setPluginToolMeta,
} from "../plugins/tool-metadata.js";
import type {
  OpenClawPluginToolAuthQuery,
  OpenClawPluginToolDelivery,
} from "../plugins/tool-types.js";
import { resolvePluginTools } from "../plugins/tools.js";
import type { OpenClawPluginToolContext } from "../plugins/types.js";
import { createLazyRuntimeModule } from "../shared/lazy-runtime.js";
import { sanitizeNodeIdFragment, sanitizeServerName } from "./agent-bundle-mcp-names.js";
import { gateAgentToolExecution } from "./agent-tool-availability.js";
import {
  bindAgentToolExecutionLocation,
  bindAgentToolNodeInvocation,
} from "./agent-tool-metadata.js";
import { resolveApiKeyForProfile, resolveAuthProfileOrder } from "./auth-profiles.js";
import { resolveAuthProfileOrderWithMetadata } from "./auth-profiles/order.js";
import { refreshAuthProfileQuotaReserves } from "./auth-profiles/quota-reserve-refresh.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { isKnownCoreToolId } from "./core-tool-facts.js";
import { compileGlobPatterns, matchesAnyGlobPattern } from "./glob-pattern.js";
import {
  createMcpClientElicitationHandler,
  MCP_ELICITATION_TIMEOUT_MS,
} from "./mcp-client-elicitation.js";
import {
  projectMcpCallToolResult,
  setMcpCodeModeGuestResultFromAgentResult,
} from "./mcp-content.js";
import {
  createRuntimeProviderAuthLookup,
  hasRuntimeAvailableProviderAuth,
  resolveApiKeyForProviderCore as resolveProviderAuth,
} from "./model-auth.js";
import {
  resolveOpenClawPluginToolInputs,
  type OpenClawPluginToolOptions,
} from "./openclaw-tools.plugin-context.js";
import { bindSessionExec } from "./plugin-session-exec.js";
import { preparePluginToolExecutionCapabilities } from "./plugin-tool-execution.js";
import type { PreparedModelRuntimeSnapshot } from "./prepared-model-runtime.types.js";
import type { AgentToolResult } from "./runtime/index.js";
import { markToolExecutionRefused } from "./tool-effect-receipt.js";
import { normalizeToolPolicyName } from "./tool-policy.js";
import { listsFixedToolSet } from "./tool-search-config.js";
import { jsonResult, type AnyAgentTool } from "./tools/common.js";
import { getGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";
import { readGatewayNodeInvokePolicyDenial } from "./tools/gateway-transport-errors.js";
import { callGatewayTool } from "./tools/gateway.js";
import { hasProviderAuthForTool } from "./tools/model-config.helpers.js";
import { captureAgentWorkspaceReadiness } from "./workspace-readiness.js";

const NODE_PLUGIN_TOOL_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const NODE_PLUGIN_TOOL_NAME_MAX_LENGTH = 64;
const NODE_MCP_PLUGIN_ID = "node-mcp";

type MaterializedNodeToolEntry = ReturnType<typeof listConnectedNodePluginTools>[number] & {
  command: string;
  normalizedName: string;
};

function registerNodeToolElicitation(
  nodeId: string,
  sessionKey: string | undefined,
  signal?: AbortSignal,
) {
  const caller = getGatewayToolCallerIdentity();
  if (!caller?.operationalRunInstance || caller.sessionKey !== sessionKey) {
    return undefined;
  }
  const registry = getInProcessGatewayRequestContext(caller.gatewayContextResolver)?.nodeRegistry;
  const node = registry?.get(nodeId);
  if (!registry || !node) {
    return undefined;
  }
  const stopSignal = AbortSignal.any([
    ...(caller.approvalSignals ?? []),
    ...(signal ? [signal] : []),
  ]);
  stopSignal.throwIfAborted();
  const id = randomUUID();
  const handle = createMcpClientElicitationHandler({
    sessionKey,
    agentId: caller.agentId,
    assertCurrent: () => stopSignal.throwIfAborted(),
  });
  const release = registry.mcpElicitation.register({ id, node, signal: stopSignal, handle });
  return { id, [Symbol.dispose]: release };
}

function returnNodeInvokePolicyDenialAsRefusal(
  execute: AnyAgentTool["execute"],
): AnyAgentTool["execute"] {
  return async (...args) => {
    try {
      return await execute(...args);
    } catch (error) {
      const reason = readGatewayNodeInvokePolicyDenial(error);
      if (reason === undefined) {
        throw error;
      }
      return markToolExecutionRefused(
        {
          content: [{ type: "text" as const, text: reason }],
          details: { status: "blocked", reason },
        },
        { kind: "blocked", reason },
      );
    }
  };
}

function isAgentToolResult(value: unknown): value is AgentToolResult<unknown> {
  return isRecord(value) && Array.isArray(value.content);
}

type ResolveOpenClawPluginToolsOptions = OpenClawPluginToolOptions & {
  preparedModelRuntime?: PreparedModelRuntimeSnapshot;
  pluginToolAllowlist?: string[];
  pluginToolDenylist?: string[];
  clientCaps?: string[];
  authProfileStore?: AuthProfileStore;
};

const loadMessageActionRunner = createLazyRuntimeModule(
  () => import("../infra/outbound/message-action-runner.js"),
);

function createPluginToolDelivery(params: {
  options: ResolveOpenClawPluginToolsOptions | undefined;
  context: OpenClawPluginToolContext;
  bindingConfig: OpenClawConfig | undefined;
  resolveConfig: () => OpenClawConfig | undefined;
}): OpenClawPluginToolDelivery | undefined {
  const deliveryContext = params.context.deliveryContext;
  const agentId = params.context.agentId;
  const sessionKey = params.context.sessionKey;
  const sessionId = params.context.sessionId;
  const senderIsOwner = params.context.senderIsOwner;
  const conversationReadOrigin = params.context.conversationReadOrigin;
  const runId = params.options?.runId;
  const workspaceReadiness = captureAgentWorkspaceReadiness(
    params.options?.runSessionKey ?? params.options?.agentSessionKey,
  );
  const token = params.options?.messageActionTurnCapability;
  const activeRegistry = getActivePluginRegistry();
  const activeRegistryVersion = getActivePluginRegistryVersion();
  if (
    !deliveryContext?.channel ||
    !deliveryContext.to ||
    !agentId ||
    !sessionKey ||
    !runId ||
    !token ||
    !activeRegistry
  ) {
    return undefined;
  }
  const policySessionKey = params.options?.agentSessionKey ?? sessionKey;
  const turnIdentity = {
    token,
    agentId,
    runId,
    sessionKey: policySessionKey,
    sessionId,
  };
  const bindingAuthorization = resolveMessageActionTurnAuthorization(turnIdentity);
  const bindingConfig = params.bindingConfig;
  if (!bindingAuthorization || !bindingConfig) {
    return undefined;
  }
  if (bindingAuthorization.scheduled || bindingAuthorization.deliveryAttempt) {
    return undefined;
  }
  const channelPlugin = activeRegistry.channels.find(
    (entry) => entry.plugin.id === deliveryContext.channel,
  )?.plugin;
  if (channelPlugin?.outbound?.deliveryMode === "gateway") {
    return undefined;
  }
  const route = {
    channel: deliveryContext.channel,
    to: deliveryContext.to,
    accountId: deliveryContext.accountId,
    threadId: deliveryContext.threadId,
  };

  const resolveAuthorization = () => {
    if (
      getActivePluginRegistry() !== activeRegistry ||
      getActivePluginRegistryVersion() !== activeRegistryVersion
    ) {
      throw new Error("plugin delivery capability is no longer active");
    }
    const authorization = resolveMessageActionTurnCapability(turnIdentity);
    if (!authorization) {
      throw new Error("plugin delivery capability is no longer active");
    }
    return authorization;
  };
  const resolveMediaAccess = () => {
    const caller = getGatewayToolCallerIdentity();
    return resolveAgentScopedOutboundMediaAccess({
      cfg: bindingConfig,
      agentId,
      workspaceDir: params.context.workspaceDir,
      sessionKey,
      requesterOrigin:
        caller?.agentId === agentId && caller.sessionKey === sessionKey
          ? caller.requesterOrigin
          : undefined,
      accountId: bindingAuthorization.requesterAccountId ?? route.accountId,
      requesterSenderId: bindingAuthorization.requesterSenderId,
      requesterSenderName: bindingAuthorization.requesterSenderName,
      requesterSenderUsername: bindingAuthorization.requesterSenderUsername,
      requesterSenderE164: bindingAuthorization.requesterSenderE164,
    });
  };

  return {
    send: async ({ text, mediaUrl }) => {
      resolveAuthorization();
      const mediaAccess = resolveMediaAccess();
      const { runMessageAction } = await loadMessageActionRunner();
      const authorization = resolveAuthorization();
      const cfg = params.resolveConfig();
      if (!cfg) {
        throw new Error("plugin delivery requires an active runtime config");
      }
      await withPluginRuntimeRegistryScope(activeRegistry, () =>
        runMessageAction({
          cfg,
          action: "send",
          params: {
            channel: route.channel,
            target: route.to,
            ...(route.accountId ? { accountId: route.accountId } : {}),
            ...(route.threadId != null ? { threadId: route.threadId } : {}),
            ...(text !== undefined ? { message: text } : {}),
            ...(mediaUrl !== undefined ? { mediaUrl } : {}),
          },
          defaultAccountId: route.accountId,
          ...selectMessageActionRequesterIdentity(authorization),
          messageActionAuthorization: {
            requesterAccountId: authorization.requesterAccountId,
            requesterSenderId: authorization.requesterSenderId,
            toolContext: authorization.toolContext,
          },
          senderIsOwner,
          conversationReadOrigin,
          toolContext: authorization.toolContext,
          sessionKey,
          sessionId,
          runId,
          agentId,
          mediaAccess,
          workspaceReadiness,
          onPlatformSendDispatch: async () => {
            resolveAuthorization();
          },
          forceCoreDelivery: true,
          skipQueue: true,
          dryRun: false,
        }),
      );
      resolveAuthorization();
    },
  };
}

function applySkillLibraryGrant(
  tools: AnyAgentTool[],
  options: ResolveOpenClawPluginToolsOptions | undefined,
  registry: ReturnType<typeof getActivePluginRegistry> | undefined,
  fixedListing: boolean,
): AnyAgentTool[] {
  const grant = options?.skillLibraryAuthoring;
  if (!grant) {
    return tools;
  }
  const skillAuthors = new Set(
    (registry?.plugins ?? []).flatMap((plugin) => (plugin.agentSkillsDir ? [plugin.id] : [])),
  );
  return tools.flatMap((tool) => {
    const pluginId = getPluginToolMeta(tool)?.pluginId;
    if (!pluginId || !skillAuthors.has(pluginId)) {
      return [tool];
    }
    if (grant.defaultTarget === "personal") {
      if (!fixedListing) {
        return [];
      }
      const refused = gateAgentToolExecution(
        tool,
        `${tool.name} authors the agent's shared skills, and this turn's requester authors only their personal library. Use skill_library instead.`,
      );
      copyPluginToolMeta(tool, refused);
      return [refused];
    }
    const assertWorkspaceCurrent = grant.assertWorkspaceCurrent;
    if (!assertWorkspaceCurrent) {
      return [tool];
    }
    const guarded: AnyAgentTool = {
      ...tool,
      execute: (...args) => {
        assertWorkspaceCurrent({ sandboxed: options?.sandboxed });
        return tool.execute(...args);
      },
    };
    copyPluginToolMeta(tool, guarded);
    return [guarded];
  });
}

type PluginToolOptions = {
  options?: ResolveOpenClawPluginToolsOptions;
  resolvedConfig?: OpenClawConfig;
  existingToolNames?: Set<string>;
};

export async function resolveOpenClawPluginToolsForOptionsAsync(
  params: PluginToolOptions,
): Promise<AnyAgentTool[]> {
  const prepared = preparePluginTools(params);
  const resolved = await resolvePluginTools(prepared.resolution, "async");
  prepared.resolution.assertInvocationCurrent?.();
  return finishPluginTools(prepared, resolved);
}

export function resolveOpenClawPluginToolsForOptions(params: PluginToolOptions): AnyAgentTool[] {
  const prepared = preparePluginTools(params);
  return finishPluginTools(prepared, resolvePluginTools(prepared.resolution));
}

function preparePluginTools(params: PluginToolOptions) {
  const inputConfig = params.resolvedConfig ?? params.options?.config;
  const availabilityConfig = selectLiveRuntimeConfig(inputConfig);
  const followsRuntimeConfig =
    inputConfig === undefined || availabilityConfig === getRuntimeConfigSnapshot();
  const resolveCurrentRuntimeConfig = () =>
    followsRuntimeConfig ? selectLiveRuntimeConfig() : availabilityConfig;
  const pluginToolInputs = resolveOpenClawPluginToolInputs({
    options: params.options,
    resolvedConfig: params.resolvedConfig,
    runtimeConfig: availabilityConfig,
    getRuntimeConfig: resolveCurrentRuntimeConfig,
  });
  const authProfileStore = params.options?.authProfileStore;
  const delivery = createPluginToolDelivery({
    options: params.options,
    context: pluginToolInputs.context,
    bindingConfig: availabilityConfig,
    resolveConfig: resolveCurrentRuntimeConfig,
  });
  const availabilityRuntimeLookup = authProfileStore
    ? createRuntimeProviderAuthLookup({
        cfg: availabilityConfig,
        workspaceDir: pluginToolInputs.context.workspaceDir,
        includePluginSyntheticAuth: false,
      })
    : undefined;
  const listTypedToolProfileIds = (
    providerId: string,
    cfg: OpenClawConfig | undefined,
    credentialType: NonNullable<OpenClawPluginToolAuthQuery["credentialType"]>,
    enforceQuotaReserve = false,
  ): string[] =>
    !authProfileStore ||
    resolveProviderAuthScope({
      provider: providerId,
      config: cfg,
      workspaceDir: pluginToolInputs.context.workspaceDir,
    }) === "plugin"
      ? []
      : resolveAuthProfileOrder({
          cfg,
          store: authProfileStore,
          provider: providerId,
          includePendingOAuthRefresh: true,
          enforceQuotaReserve,
        }).filter((profileId) => authProfileStore.profiles[profileId]?.type === credentialType);
  const hasAuthForProvider = authProfileStore
    ? (providerId: string, query?: OpenClawPluginToolAuthQuery) =>
        query?.credentialType
          ? listTypedToolProfileIds(providerId, availabilityConfig, query.credentialType).length > 0
          : hasProviderAuthForTool({
              provider: providerId,
              cfg: availabilityConfig,
              workspaceDir: pluginToolInputs.context.workspaceDir,
              authStore: authProfileStore,
              runtimeLookup: availabilityRuntimeLookup,
            })
    : undefined;
  const resolveApiKeyForProvider = authProfileStore
    ? async (
        providerId: string,
        query?: OpenClawPluginToolAuthQuery,
      ): Promise<string | undefined> => {
        const cfg = resolveCurrentRuntimeConfig();
        const workspaceDir = pluginToolInputs.context.workspaceDir;
        const pluginOwnsAuth =
          resolveProviderAuthScope({ provider: providerId, config: cfg, workspaceDir }) ===
          "plugin";
        if (!pluginOwnsAuth && query?.credentialType !== "api_key") {
          await refreshAuthProfileQuotaReserves({
            cfg,
            store: authProfileStore,
            agentDir: params.options?.agentDir,
            providers: [providerId],
            route: query?.credentialType
              ? { allowsCredential: (credential) => credential.type === query.credentialType }
              : undefined,
          });
        }
        if (query?.credentialType) {
          for (const profileId of listTypedToolProfileIds(
            providerId,
            cfg,
            query.credentialType,
            true,
          )) {
            const resolved = await resolveApiKeyForProfile({
              cfg,
              store: authProfileStore,
              profileId,
              agentDir: params.options?.agentDir,
            });
            if (resolved?.apiKey) {
              return resolved.apiKey;
            }
          }
          return undefined;
        }
        if (pluginOwnsAuth) {
          return undefined;
        }
        const order = resolveAuthProfileOrderWithMetadata({
          cfg,
          store: authProfileStore,
          provider: providerId,
          includePendingOAuthRefresh: true,
          enforceQuotaReserve: true,
        });
        for (const profileId of order.profileIds) {
          const resolved = await resolveApiKeyForProfile({
            cfg,
            store: authProfileStore,
            profileId,
            agentDir: params.options?.agentDir,
          });
          if (resolved?.apiKey) {
            return resolved.apiKey;
          }
        }
        const runtimeLookup = createRuntimeProviderAuthLookup({
          cfg,
          workspaceDir,
          includePluginSyntheticAuth: false,
        });
        if (
          !hasRuntimeAvailableProviderAuth({
            provider: providerId,
            cfg,
            workspaceDir,
            allowPluginSyntheticAuth: false,
            runtimeLookup,
          })
        ) {
          return undefined;
        }
        try {
          const resolved = await resolveProviderAuth({
            provider: providerId,
            cfg,
            store: authProfileStore,
            agentDir: params.options?.agentDir,
            workspaceDir,
            ...(order.quotaReserveProfileIds
              ? {}
              : { credentialPrecedence: "env-first" as const, allowAuthProfileFallback: false }),
          });
          return resolved.apiKey;
        } catch {
          return undefined;
        }
      }
    : undefined;
  const existingToolNames = new Set(params.existingToolNames ?? []);
  const preparedModelRuntime = params.options?.preparedModelRuntime;
  const requestRegistry = getPluginRuntimeGatewayRequestScope()?.pluginRegistry;
  const runtimeRegistry = requestRegistry ?? getActivePluginRegistry() ?? undefined;
  const preparedRegistry = preparedModelRuntime
    ? preparedModelRuntime.pluginRegistry
    : requestRegistry;
  const loadContext = getPluginRuntimeLoadContext(preparedRegistry);
  const metadataSnapshot = preparedModelRuntime?.metadataSnapshot ?? loadContext?.metadataSnapshot;
  const caller = getGatewayToolCallerIdentity();
  const assertCallerCurrent = caller?.operationalRunInstance
    ? () => caller.approvalSignals?.forEach((signal) => signal.throwIfAborted())
    : undefined;
  const assertRequestCurrent = params.options?.assertInvocationCurrent;
  const scopedSandbox = params.options?.pluginToolSandbox;
  const sandbox = scopedSandbox?.context ?? params.options?.sandbox;
  const bindExecutionCapabilities = preparePluginToolExecutionCapabilities({
    sandbox: sandbox?.enabled ? sandbox : undefined,
    skillsSnapshot: params.options?.pluginExecutionSkillsSnapshot,
    signal: params.options?.abortSignal,
    authority: params.options?.pluginExecutionAuthority,
    modelContextWindowTokens: params.options?.modelContextWindowTokens,
    preparedModelRuntime,
    config: availabilityConfig,
    agentId: pluginToolInputs.context.agentId,
    sessionKey: pluginToolInputs.context.sessionKey,
    sessionId: pluginToolInputs.context.sessionId,
  });
  const resolution: Parameters<typeof resolvePluginTools>[0] = {
    ...pluginToolInputs,
    bindExecutionCapabilities(assertCurrent, signal, entry) {
      const capabilities = bindExecutionCapabilities(assertCurrent, signal);
      const { pluginExecutionAuthority: authority, resolveSessionExec: resolve } =
        params.options ?? {};
      if (authority && resolve && !sandbox?.enabled && entry.workspaceAccess === "execute") {
        capabilities.sessionExec = bindSessionExec({
          owner: assertCurrent,
          authority,
          resolve,
          assertCurrent,
          signals: [signal, params.options?.abortSignal],
        });
      }
      if (
        scopedSandbox &&
        (entry.pluginId !== scopedSandbox.pluginId || !entry.names.includes(scopedSandbox.toolName))
      ) {
        delete capabilities.sandbox;
      }
      return capabilities;
    },
    context: {
      ...pluginToolInputs.context,
      ...(delivery ? { delivery } : {}),
      ...(hasAuthForProvider ? { hasAuthForProvider } : {}),
      ...(resolveApiKeyForProvider ? { resolveApiKeyForProvider } : {}),
    },
    existingToolNames,
    assertInvocationCurrent: assertRequestCurrent
      ? () => {
          assertCallerCurrent?.();
          assertRequestCurrent();
        }
      : assertCallerCurrent,
    toolAllowlist: params.options?.pluginToolAllowlist,
    toolDenylist: params.options?.pluginToolDenylist,
    allowGatewaySubagentBinding: params.options?.allowGatewaySubagentBinding,
    ...(hasAuthForProvider ? { hasAuthForProvider } : {}),
    ...(runtimeRegistry ? { runtimeRegistry } : {}),
    ...(metadataSnapshot
      ? {
          preparedRuntime: {
            loadContext,
            metadataSnapshot,
            registry: preparedRegistry,
          },
        }
      : {}),
  };
  return {
    resolution,
    options: params.options,
    availabilityConfig,
    resolveCurrentRuntimeConfig,
    existingToolNames,
    runtimeRegistry,
    nodeAgentSessionKey: pluginToolInputs.context.sessionKey,
  };
}

function finishPluginTools(
  prepared: ReturnType<typeof preparePluginTools>,
  resolved: AnyAgentTool[],
): AnyAgentTool[] {
  const {
    options,
    availabilityConfig,
    resolveCurrentRuntimeConfig,
    existingToolNames,
    runtimeRegistry,
    nodeAgentSessionKey,
  } = prepared;
  const pluginTools = applySkillLibraryGrant(
    resolved,
    options,
    runtimeRegistry,
    listsFixedToolSet(nodeAgentSessionKey),
  );
  for (const tool of pluginTools) {
    existingToolNames.add(tool.name);
  }
  const existingNormalized = new Set([...existingToolNames].map(normalizeToolPolicyName));
  const isTakenToolName = (name: string) => existingNormalized.has(name) || isKnownCoreToolId(name);
  const allowlist = createPluginToolAllowlist(options?.pluginToolAllowlist);
  const denylist = compileGlobPatterns({
    raw: options?.pluginToolDenylist,
    normalize: normalizeToolPolicyName,
  });
  const entries: MaterializedNodeToolEntry[] = [];
  const nameCounts = new Map<string, number>();
  for (const entry of listConnectedNodePluginTools()) {
    const descriptor = entry.descriptor;
    const command = descriptor.command?.trim();
    const normalizedName = normalizeToolPolicyName(descriptor.name);
    if (!command || !normalizedName) {
      continue;
    }
    entries.push({ ...entry, command, normalizedName });
    nameCounts.set(normalizedName, (nameCounts.get(normalizedName) ?? 0) + 1);
  }

  for (const entry of entries) {
    const descriptor = entry.descriptor;
    let toolName: string | undefined = descriptor.name;
    if (
      (nameCounts.get(entry.normalizedName) ?? 1) !== 1 ||
      isTakenToolName(entry.normalizedName)
    ) {
      toolName = undefined;
      const prefix = `${sanitizeNodeIdFragment(entry.nodeId)}_`;
      for (let index = 0; index < 100; index += 1) {
        const suffix = index === 0 ? "" : `_${index + 1}`;
        const maxBaseLength = Math.max(
          1,
          NODE_PLUGIN_TOOL_NAME_MAX_LENGTH - prefix.length - suffix.length,
        );
        const candidate = `${prefix}${descriptor.name.slice(0, maxBaseLength)}${suffix}`;
        const normalized = normalizeToolPolicyName(candidate);
        if (
          NODE_PLUGIN_TOOL_NAME_RE.test(candidate) &&
          normalized &&
          !isTakenToolName(normalized)
        ) {
          toolName = candidate;
          break;
        }
      }
    }
    if (!toolName) {
      continue;
    }
    const pluginId = normalizeToolPolicyName(descriptor.pluginId);
    const exposedToolName = normalizeToolPolicyName(toolName);
    if (
      matchesAnyGlobPattern(pluginId, denylist) ||
      matchesAnyGlobPattern(entry.normalizedName, denylist) ||
      matchesAnyGlobPattern(exposedToolName, denylist) ||
      matchesAnyGlobPattern("group:plugins", denylist)
    ) {
      continue;
    }
    const mcpTool = descriptor.command === NODE_MCP_TOOLS_CALL_COMMAND ? descriptor.mcp : undefined;
    const isNodeMcp = pluginId === NODE_MCP_PLUGIN_ID && Boolean(mcpTool?.server && mcpTool.tool);
    const pluginIdTrusted = entry.registered || isNodeMcp;
    if (
      !allowlist.includesDefaults &&
      !(
        (pluginIdTrusted && allowlist.allowsPlugin(pluginId)) ||
        allowlist.allowsToolName(entry.normalizedName) ||
        allowlist.allowsToolName(exposedToolName)
      )
    ) {
      continue;
    }
    existingNormalized.add(exposedToolName);
    const tool: AnyAgentTool = {
      name: toolName,
      label: toolName,
      description: `${descriptor.description} (node: ${entry.displayName?.trim() || entry.nodeId})`,
      // SAFETY: normalized paired-node JSON schemas need no TypeBox-only metadata when forwarded.
      parameters: descriptor.parameters as never,
      ...(mcpTool
        ? { executionMode: "sequential" as const, resultContentSource: "network" as const }
        : {}),
      execute: async (toolCallId, toolParams, signal) => {
        const assistantTurnId = getAgentToolAssistantTurnId();
        using elicitation =
          mcpTool && resolveCurrentRuntimeConfig()?.mcp?.apps?.enabled === true
            ? registerNodeToolElicitation(entry.nodeId, nodeAgentSessionKey, signal)
            : undefined;
        const inputAllowance = elicitation ? MCP_ELICITATION_TIMEOUT_MS : 0;
        const raw = await callGatewayTool(
          "node.invoke",
          {
            timeoutMs: mcpTool
              ? NODE_MCP_TOOL_CALL_GATEWAY_TIMEOUT_MS + inputAllowance
              : NODE_PLUGIN_TOOL_CALL_GATEWAY_TIMEOUT_MS,
          },
          {
            nodeId: entry.nodeId,
            command: entry.command,
            params: mcpTool
              ? {
                  server: mcpTool.server,
                  tool: mcpTool.tool,
                  arguments: toolParams,
                  ...(elicitation ? { elicitationId: elicitation.id } : {}),
                }
              : toolParams,
            timeoutMs: mcpTool
              ? NODE_MCP_TOOL_CALL_TIMEOUT_MS + inputAllowance
              : NODE_PLUGIN_TOOL_CALL_TIMEOUT_MS,
            idempotencyKey: assistantTurnId ? `${assistantTurnId}:${toolCallId}` : toolCallId,
            ...(nodeAgentSessionKey ? { sessionKey: nodeAgentSessionKey } : {}),
          },
          {
            scopes: ["operator.write"],
            nodeInvokeToolCallId: toolCallId,
            ...(signal ? { signal } : {}),
          },
        );
        const payload = isRecord(raw) && "payload" in raw ? raw.payload : raw;
        if (mcpTool) {
          return isRecord(payload)
            ? projectMcpCallToolResult(payload, {
                mcpServer: mcpTool.server,
                mcpTool: mcpTool.tool,
              })
            : jsonResult(payload);
        }
        const result = isAgentToolResult(payload) ? payload : jsonResult(payload);
        return descriptor.mcp ? setMcpCodeModeGuestResultFromAgentResult(result) : result;
      },
    };
    if (descriptor.mcp) {
      tool.execute = returnNodeInvokePolicyDenialAsRefusal(tool.execute);
    }
    if (mcpTool && availabilityConfig?.mcp?.apps?.enabled) {
      bindAgentToolExecutionLocation(tool, {
        kind: "gateway",
        timeout: { minimumMs: NODE_MCP_TOOL_CALL_GATEWAY_TIMEOUT_MS + MCP_ELICITATION_TIMEOUT_MS },
      });
    }
    bindAgentToolNodeInvocation(tool, { nodeId: entry.nodeId, command: entry.command });
    setPluginToolMeta(tool, {
      pluginId: descriptor.pluginId,
      optional: false,
      ...(pluginIdTrusted ? {} : { ownerUnverified: true as const }),
      ...(descriptor.mcp
        ? {
            mcp: {
              serverName: descriptor.mcp.server,
              safeServerName: sanitizeServerName(descriptor.mcp.server, new Set<string>()),
              toolName: descriptor.mcp.tool,
              operation: "tool",
              ...(isNodeMcp && mcpTool
                ? {
                    node: {
                      id: entry.nodeId,
                      ...(entry.displayName?.trim()
                        ? { displayName: entry.displayName.trim() }
                        : {}),
                    },
                  }
                : {}),
            },
          }
        : {}),
    });
    pluginTools.push(tool);
  }

  return pluginTools;
}
