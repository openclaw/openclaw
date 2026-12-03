import {
  findNormalizedProviderValue,
  normalizeProviderId,
} from "@openclaw/model-catalog-core/provider-id";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { isLocalProviderBaseUrl } from "../agents/model-provider-local.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolvePluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";

/**
 * Local servers may load a model before answering, so their system-agent turns
 * get a longer budget than remote APIs. Prefer plugin pricing metadata
 * (`external: false`), then a configured local endpoint. Unknown means remote.
 */
export function isLocalSystemAgentRoute(route: {
  runConfig: OpenClawConfig;
  agentId: string;
  provider: string;
  modelLabel: string;
}): boolean {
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
    if (
      snapshot.plugins.some((plugin) =>
        Object.entries(plugin.modelPricing?.providers ?? {}).some(
          ([provider, pricing]) =>
            providers.has(normalizeProviderId(provider)) && pricing.external === false,
        ),
      )
    ) {
      return true;
    }
  } catch {
    // The configured endpoint still provides locality when plugin metadata is unavailable.
  }
  const providers = route.runConfig.models?.providers;
  const provider =
    providers?.[route.provider] ?? findNormalizedProviderValue(providers, route.provider);
  return Boolean(provider && provider.remote !== true && isLocalProviderBaseUrl(provider.baseUrl));
}
