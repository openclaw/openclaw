import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { resolveLoadedProviderRuntimePlugin } from "../plugins/provider-hook-runtime.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import { withPluginRuntimeGenerationScope } from "../plugins/runtime/generation-scope.js";
import type { PreparedModelCatalogWorkerInput } from "./prepared-model-catalog-worker.types.js";

/** Publish only refresh capabilities confirmed on the resolved provider owner. */
export function listCatalogOAuthRefreshProviders(
  scope: Parameters<typeof withPluginRuntimeGenerationScope>[0] & {
    pluginRegistry: PluginRegistry;
  },
  input: Pick<PreparedModelCatalogWorkerInput["input"], "config" | "workspaceDir">,
): string[] {
  return withPluginRuntimeGenerationScope(scope, () =>
    [
      ...new Set(
        scope.pluginRegistry.providers.flatMap(({ provider }) =>
          provider.refreshOAuth ? [normalizeProviderId(provider.id)] : [],
        ),
      ),
    ]
      .toSorted()
      .filter((provider) => {
        try {
          const owner = resolveLoadedProviderRuntimePlugin({
            provider,
            config: input.config,
            workspaceDir: input.workspaceDir,
          });
          return typeof owner?.refreshOAuth === "function";
        } catch {
          return false;
        }
      }),
  );
}
