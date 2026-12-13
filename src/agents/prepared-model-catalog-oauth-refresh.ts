import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { resolveLoadedProviderRuntimePlugin } from "../plugins/provider-hook-runtime.js";
import { withPluginRuntimeGenerationScope } from "../plugins/runtime/generation-scope.js";
import type { PreparedModelCatalogWorkerInput } from "./prepared-model-catalog-worker.types.js";

/** Publish only refresh capabilities that require no additional plugin-owned configuration. */
export function listCatalogOAuthRefreshProviders(
  scope: Parameters<typeof withPluginRuntimeGenerationScope>[0],
  input: Pick<PreparedModelCatalogWorkerInput, "config" | "workspaceDir">,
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
          return typeof owner?.refreshOAuth === "function" && !owner.isOAuthRefreshConfigured;
        } catch {
          return false;
        }
      }),
  );
}
