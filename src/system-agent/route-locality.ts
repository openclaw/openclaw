import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { isLocalProviderBaseUrl } from "../agents/model-provider-local.js";
import {
  findConfiguredProviderModel,
  resolveMergedModelProviderConfig,
} from "../config/model-provider-config.js";
import { resolvePluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import type { SystemAgentConfiguredRoute } from "./inference-route.js";

/**
 * Local servers may load a model before answering, so their system-agent turns
 * get a longer budget than remote APIs. An explicit remote relay stays remote;
 * otherwise only unclassified routes infer locality from the endpoint.
 */
export function isLocalSystemAgentRoute(
  route: Pick<
    SystemAgentConfiguredRoute,
    "runConfig" | "agentId" | "provider" | "model" | "modelLabel"
  >,
): boolean {
  const provider = resolveMergedModelProviderConfig(route.runConfig, route.provider);
  if (provider?.remote === true) {
    return false;
  }
  try {
    const workspaceDir = resolveAgentWorkspaceDir(route.runConfig, route.agentId);
    const snapshot = resolvePluginMetadataSnapshot({
      config: route.runConfig,
      workspaceDir,
      env: process.env,
      allowWorkspaceScopedCurrent: true,
    });
    const providers = new Set([
      normalizeProviderId(route.provider),
      normalizeProviderId(route.modelLabel.split("/", 1)[0] ?? ""),
    ]);
    let hosted = false;
    for (const plugin of snapshot.plugins) {
      for (const [id, pricing] of Object.entries(plugin.modelPricing?.providers ?? {})) {
        if (!providers.has(normalizeProviderId(id))) {
          continue;
        }
        if (pricing.external === false) {
          return true;
        }
        hosted ||= pricing.external === true;
      }
    }
    if (hosted) {
      return false;
    }
  } catch {
    // The configured endpoint still provides locality when plugin metadata is unavailable.
  }
  if (!provider) {
    return false;
  }
  const model = findConfiguredProviderModel(provider, route.provider, route.model);
  return isLocalProviderBaseUrl(model?.baseUrl ?? provider.baseUrl);
}
