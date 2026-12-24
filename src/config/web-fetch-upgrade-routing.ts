import type { ConfigFileSnapshot, OpenClawConfig } from "./types.openclaw.js";

export function isVerifiedFreshFetchSource(
  snapshot: ConfigFileSnapshot,
  state?: { targets?: readonly unknown[]; legacySources?: boolean },
) {
  return snapshot.valid && state?.targets?.length === 0 && state.legacySources === false;
}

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
