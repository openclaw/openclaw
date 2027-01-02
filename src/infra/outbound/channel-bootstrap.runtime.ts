import {
  resolveAgentWorkspaceDir,
  tryResolveAmbientOwnerAgentId,
} from "../../agents/agent-scope.js";
import { hasChannelMessageSender } from "../../channels/message/adapter.js";
import { findChannelRegistration } from "../../channels/plugins/registry-loader.js";
import type { ChannelMessageActionName } from "../../channels/plugins/types.public.js";
import { cloneEnvWithPlatformSemantics } from "../../config/config-env-vars.js";
import { applyPluginAutoEnable } from "../../config/plugin-auto-enable.js";
import { resolveStateDir } from "../../config/state-dir.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { withActivatedPluginIds } from "../../plugins/activation-context.js";
import { prepareBundledDiscoveryMode } from "../../plugins/bundled-discovery-state.js";
import { resolveDiscoverableScopedChannelPluginIds } from "../../plugins/channel-plugin-ids.js";
import { preparePersistedInstalledPluginIndexCacheEntry } from "../../plugins/installed-plugin-index-record-state.js";
import { loadPluginRegistryHandle } from "../../plugins/loader.js";
import { getPluginCache, withPluginCache } from "../../plugins/plugin-cache.js";
import type { PluginRegistry } from "../../plugins/registry.js";
import { getActivePluginRegistry } from "../../plugins/runtime.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import {
  hasMessageActionPollSender,
  hasChannelMessageActionHandler,
} from "./channel-action-support.js";

function resolveRegistrationPlan(
  registry: PluginRegistry | null | undefined,
  params: OutboundChannelBootstrapParams,
): Extract<OutboundChannelBootstrapPlan, { kind: "resolved" }> | undefined {
  const plugin = findChannelRegistration(registry, params.channel)?.plugin;
  if (
    hasChannelMessageActionHandler(plugin, params.action) ||
    (params.action
      ? hasChannelMessageSender(plugin) || hasMessageActionPollSender(plugin, params.action)
      : (plugin?.outbound?.sendText ?? plugin?.message?.send?.text))
  ) {
    return { kind: "resolved", registry: registry ?? undefined };
  }
  if (params.action && plugin?.actions?.handleAction) {
    params.onActionDeclined?.();
    return { kind: "resolved", registry: undefined };
  }
  return undefined;
}

type OutboundChannelBootstrapParams = {
  channel: string;
  cfg?: OpenClawConfig;
  agentId?: string;
  action?: ChannelMessageActionName;
  onActionDeclined?: () => void;
  onActionBootstrap?: (registry: PluginRegistry) => void;
};

type OutboundChannelBootstrapPlan =
  | { kind: "resolved"; registry: PluginRegistry | undefined }
  | {
      kind: "cold";
      actionOwner?: string;
      cfg: OpenClawConfig;
      agentId: string | undefined;
    };

function resolveBootstrapPlan(
  params: OutboundChannelBootstrapParams,
): OutboundChannelBootstrapPlan {
  const cfg = params.cfg;
  if (!cfg) {
    return { kind: "resolved", registry: undefined };
  }

  const scopedRegistry = getPluginRuntimeGatewayRequestScope()?.pluginRegistry;
  const scopedEntry = findChannelRegistration(scopedRegistry, params.channel);
  const activeRegistry = scopedEntry ? scopedRegistry : getActivePluginRegistry();
  const activePlan = resolveRegistrationPlan(activeRegistry, params);
  if (activePlan) {
    return activePlan;
  }

  const agentId = tryResolveAmbientOwnerAgentId(cfg, params.agentId);
  const actionOwner = params.action
    ? (scopedEntry ?? findChannelRegistration(activeRegistry, params.channel))?.pluginId
    : undefined;
  return { kind: "cold", cfg, agentId, actionOwner };
}

function loadBootstrapPlan(
  params: OutboundChannelBootstrapParams,
  plan: Extract<OutboundChannelBootstrapPlan, { kind: "cold" }>,
  discovery?: { env: NodeJS.ProcessEnv; workspaceDir: string | undefined },
): PluginRegistry | undefined {
  const { cfg, agentId, actionOwner } = plan;
  const env = discovery?.env;
  const autoEnabled = applyPluginAutoEnable({ config: cfg, ...(env ? { env } : {}) });
  const workspaceDir = discovery
    ? discovery.workspaceDir
    : agentId === undefined
      ? undefined
      : resolveAgentWorkspaceDir(cfg, agentId);
  const eligible = resolveDiscoverableScopedChannelPluginIds({
    config: autoEnabled.config,
    activationSourceConfig: cfg,
    channelIds: [params.channel],
    workspaceDir,
    env: env ?? process.env,
  });
  if (actionOwner && !eligible.includes(actionOwner)) {
    params.onActionDeclined?.();
    return undefined;
  }
  const pluginIds = actionOwner ? [actionOwner] : eligible;
  const activatedConfig =
    withActivatedPluginIds({ config: autoEnabled.config, pluginIds }) ?? autoEnabled.config;
  const activatedSourceConfig = withActivatedPluginIds({ config: cfg, pluginIds }) ?? cfg;
  let registry: PluginRegistry;
  try {
    registry = loadPluginRegistryHandle({
      config: activatedConfig,
      activationSourceConfig: activatedSourceConfig,
      autoEnabledReasons: autoEnabled.autoEnabledReasons,
      onlyPluginIds: pluginIds,
      workspaceDir,
      ...(env ? { env } : {}),
      runtimeOptions: {
        allowGatewaySubagentBinding: true,
      },
    });
  } catch {
    return undefined;
  }
  const registration = actionOwner ? findChannelRegistration(registry, params.channel) : undefined;
  if (registration && registration.pluginId !== actionOwner) {
    params.onActionDeclined?.();
    return undefined;
  }
  const selected = resolveRegistrationPlan(registry, params)?.registry;
  if (selected && params.action) {
    params.onActionBootstrap?.(selected);
  }
  return selected;
}

export function bootstrapOutboundChannelPlugin(
  params: OutboundChannelBootstrapParams,
): PluginRegistry | undefined {
  const plan = resolveBootstrapPlan(params);
  return plan.kind === "resolved" ? plan.registry : loadBootstrapPlan(params, plan);
}

export async function bootstrapOutboundChannelPluginAsync(
  params: OutboundChannelBootstrapParams & { assertCurrent?: () => void },
): Promise<PluginRegistry | undefined> {
  params.assertCurrent?.();
  const initial = resolveBootstrapPlan(params);
  if (initial.kind === "resolved") {
    return initial.registry;
  }
  const cache = getPluginCache();
  const env = cloneEnvWithPlatformSemantics(process.env);
  env.OPENCLAW_STATE_DIR = resolveStateDir(env);
  const discovery = {
    env,
    workspaceDir:
      initial.agentId === undefined
        ? undefined
        : resolveAgentWorkspaceDir(initial.cfg, initial.agentId, env),
  };
  return withPluginCache(cache, async () => {
    const activateDiscovery = await prepareBundledDiscoveryMode(env);
    await preparePersistedInstalledPluginIndexCacheEntry({ env });
    params.assertCurrent?.();
    activateDiscovery();
    return loadBootstrapPlan(params, initial, discovery);
  });
}
