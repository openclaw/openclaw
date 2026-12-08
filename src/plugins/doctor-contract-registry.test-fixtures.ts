/** Test-only controls for plugin doctor contract loading. */
import type { PluginDoctorConfigContracts } from "./doctor-contract-registry.js";
import { clearPluginMetadataLifecycleCaches } from "./plugin-metadata-lifecycle.js";

export function clearPluginDoctorContractRegistryCache(): void {
  clearPluginMetadataLifecycleCaches();
}

/** Prepared empty contracts for tests whose subject is not plugin contract loading. */
export function createPluginDoctorConfigContractsFixture(
  overrides: Partial<PluginDoctorConfigContracts> = {},
): PluginDoctorConfigContracts {
  return {
    legacyConfigRules: () => [],
    providerRenames: [],
    isDeferred: () => false,
    applyCompatibilityMigrations: (config) => ({ config, changes: [] }),
    ...overrides,
  };
}
