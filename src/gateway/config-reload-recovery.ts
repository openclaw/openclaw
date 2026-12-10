import { isDeepStrictEqual } from "node:util";
import { collectConfiguredModelRefs } from "@openclaw/model-catalog-core/configured-model-refs";
import { resolveChannelConfigActivationFacts } from "../config/channel-config-activation.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { diffConfigPaths } from "./config-diff.js";
import type { GatewayReloadPlan } from "./config-reload-plan.js";

export function shouldRefreshContextWindowCache(plan: GatewayReloadPlan): boolean {
  return (
    plan.reloadPlugins ||
    plan.changedPaths.some(
      (path) =>
        path === "models" ||
        path.startsWith("models.") ||
        path === "agents" ||
        path === "agents.defaults" ||
        path === "agents.entries" ||
        path.startsWith("agents.entries.") ||
        path === "agents.defaults.workspace" ||
        path.startsWith("agents.defaults.workspace."),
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

/** Auth changes must replace prepared owners instead of advancing their config in place. */
export function doesReloadAffectProviderAuth(
  plan: GatewayReloadPlan,
  previousConfig: OpenClawConfig,
  nextConfig: OpenClawConfig,
): boolean {
  const affectsAuth = (path: string) =>
    isProviderAuthRelevantReloadPath(splitModelReloadPath(path, previousConfig, nextConfig));
  return (
    doesReloadAffectPluginCapabilities(plan, previousConfig, nextConfig) ||
    plan.changedPaths.some(affectsAuth) ||
    diffConfigPaths(previousConfig, nextConfig).some(affectsAuth) ||
    !isDeepStrictEqual(
      collectConfiguredModelRefs(previousConfig),
      collectConfiguredModelRefs(nextConfig),
    )
  );
}

const PROVIDER_AUTH_RELEVANT_CONFIG_ROOTS = new Set([
  "",
  "<root>",
  "acp",
  "auth",
  "env",
  "models",
  "plugins",
  "secrets",
]);
const PROVIDER_AUTH_RELEVANT_AGENT_SUBFIELDS = new Set([
  "agentDir",
  "agentRuntime",
  "cliBackends",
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

// Nested model selectors can change providers; unrelated scheduling knobs cannot.
function isAuthRelevantAgentSubfield(field: string | undefined, next: string | undefined): boolean {
  if (field === undefined) {
    return true;
  }
  if (PROVIDER_AUTH_RELEVANT_AGENT_SUBFIELDS.has(field)) {
    return true;
  }
  return field === "subagents" && (next === undefined || next === "model");
}

export function splitModelReloadPath(
  path: string,
  previousConfig: OpenClawConfig,
  nextConfig: OpenClawConfig,
): string[] {
  const segments = path.split(".");
  if (segments[0] !== "agents" || segments[1] !== "entries" || segments.length < 4) {
    return segments;
  }
  const before = previousConfig.agents?.entries ?? {};
  const after = nextConfig.agents?.entries ?? {};
  const candidates: string[][] = [];
  for (let end = 3; end <= segments.length; end++) {
    const key = segments.slice(2, end).join(".");
    if (Object.hasOwn(before, key) || Object.hasOwn(after, key)) {
      candidates.push(["agents", "entries", key, ...segments.slice(end)]);
    }
  }
  if (candidates.length <= 1) {
    return candidates[0] ?? segments;
  }
  const changed = candidates.filter((candidate) => {
    const key = candidate[2]!;
    return diffConfigPaths(before[key], after[key], `agents.entries.${key}`).includes(path);
  });
  return changed.length === 1 ? changed[0]! : ["agents", "entries"];
}

export function isProviderAuthRelevantReloadPath(segments: readonly string[]): boolean {
  const [head = "", second, third, fourth] = segments;
  if (PROVIDER_AUTH_RELEVANT_CONFIG_ROOTS.has(head)) {
    return true;
  }
  if (head !== "agents") {
    return false;
  }
  // Legacy agent rosters are arrays, so any nested change collapses to `agents.list`.
  if (second === undefined || second === "list") {
    return true;
  }
  if (second === "defaults") {
    return isAuthRelevantAgentSubfield(third, segments[3]);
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
