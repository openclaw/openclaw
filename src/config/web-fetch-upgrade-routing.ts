import type { OpenClawConfig } from "./types.openclaw.js";

export function completeWebFetchProviderMigration(config: OpenClawConfig): OpenClawConfig {
  return {
    ...config,
    meta: { ...config.meta, migrations: { ...config.meta?.migrations, webFetchProvider: true } },
  };
}

export function requiresGatewayOnlyWebFetch(config?: OpenClawConfig): boolean {
  return (
    !config?.meta?.migrations?.webFetchProvider && !config?.tools?.web?.fetch?.provider?.trim()
  );
}
