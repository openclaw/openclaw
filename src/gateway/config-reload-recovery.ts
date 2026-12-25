import { isDeepStrictEqual } from "node:util";
import { collectConfiguredModelRefs } from "@openclaw/model-catalog-core/configured-model-refs";
import { resolveChannelConfigActivationFacts } from "../config/channel-config-activation.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { diffConfigPaths } from "./config-diff.js";
import type { GatewayReloadPlan } from "./config-reload-plan.js";

export function shouldRefreshContextWindowCache(
  plan: GatewayReloadPlan,
  sameCatalogInputs?: boolean,
): boolean {
  return (
    plan.reloadPlugins ||
    plan.changedPaths.some(
      (path) =>
        path === "models" ||
        path.startsWith("models.") ||
        (sameCatalogInputs !== true &&
          (path === "agents" ||
            path === "agents.defaults" ||
            path === "agents.entries" ||
            path.startsWith("agents.entries.") ||
            path === "agents.defaults.workspace" ||
            path.startsWith("agents.defaults.workspace."))),
    )
  );
}

export function doesReloadAffectPluginCapabilities(
  plan: GatewayReloadPlan,
  previousConfig: OpenClawConfig,
  nextConfig: OpenClawConfig,
): boolean {
  return (
    plan.reloadPlugins ||
    !isDeepStrictEqual(
      resolveChannelConfigActivationFacts(previousConfig),
      resolveChannelConfigActivationFacts(nextConfig),
    )
  );
}

export function doesReloadAffectProviderAuth(
  plan: GatewayReloadPlan,
  previousConfig: OpenClawConfig,
  nextConfig: OpenClawConfig,
): boolean {
  return (
    doesReloadAffectPluginCapabilities(plan, previousConfig, nextConfig) ||
    resolveModelRuntimeReloadPaths(plan, previousConfig, nextConfig).some(
      isProviderAuthRelevantReloadPath,
    ) ||
    !isDeepStrictEqual(
      collectConfiguredModelRefs(previousConfig),
      collectConfiguredModelRefs(nextConfig),
    )
  );
}

export function resolveModelRuntimeReloadPaths(
  plan: GatewayReloadPlan,
  previousConfig: OpenClawConfig,
  nextConfig: OpenClawConfig,
): string[] {
  return resolveRuntimeReloadPaths(plan, diffConfigPaths(previousConfig, nextConfig));
}

export function resolveRuntimeReloadPaths(
  plan: GatewayReloadPlan,
  additionalPaths: string[] = [],
): string[] {
  const noopPluginMetadata = new Set(
    plan.noopPaths.filter((path) => path.startsWith("plugins.installs.")),
  );
  return [...plan.changedPaths, ...additionalPaths].filter((path) => !noopPluginMetadata.has(path));
}

const PROVIDER_AUTH_RELEVANT_CONFIG_ROOTS = new Set([
  "auth",
  "env",
  "models",
  "plugins",
  "secrets",
]);
const PROVIDER_AUTH_RELEVANT_AGENT_SUBFIELDS = new Set([
  "agentDir",
  "agentRuntime",
  "default",
  "id",
  "imageModel",
  "mediaModels",
  "model",
  "models",
  "modelPolicy",
  "pdfModel",
  "runtime",
  "utilityModel",
  "voiceModel",
  "workspace",
]);

function isAuthRelevantAgentSubfield(field: string | undefined, next: string | undefined): boolean {
  if (field === undefined) {
    return true;
  }
  if (PROVIDER_AUTH_RELEVANT_AGENT_SUBFIELDS.has(field)) {
    return true;
  }
  return field === "subagents" && (next === undefined || next === "model");
}

export function isProviderAuthRelevantReloadPath(path: string): boolean {
  const segments = path.split(".");
  const [head = "", second, third, fourth] = segments;
  if (PROVIDER_AUTH_RELEVANT_CONFIG_ROOTS.has(head)) {
    return true;
  }
  if (head !== "agents") {
    return false;
  }
  if (second === undefined || second === "list" || second === "ownership") {
    return true;
  }
  if (second === "defaults") {
    return (
      third === "authInheritance" ||
      third === "systemAgent" ||
      isAuthRelevantAgentSubfield(third, segments[3])
    );
  }
  if (second === "entries") {
    return isAuthRelevantAgentSubfield(fourth, segments[4]);
  }
  return false;
}

export function reloadPlanNeedsRecovery(plan: GatewayReloadPlan): boolean {
  return (
    plan.restartCron ||
    plan.restartGmailWatcher ||
    plan.reloadPlugins ||
    plan.restartChannels.size > 0 ||
    (plan.restartChannelAccounts?.size ?? 0) > 0 ||
    shouldRefreshContextWindowCache(plan)
  );
}
