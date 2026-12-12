import { withArtifactPreservingStateReads } from "../state/artifact-preserving-state-reads.js";
import {
  readPluginDoctorContracts,
  type LiveDoctorInventoryParams,
  type PluginDoctorRegistryParams,
  type PluginDoctorStateMigrationInventory,
} from "./doctor-contract-registry.js";
import {
  preparePluginDoctorMigrationResources,
  type PluginDoctorMigrationResourceCollectionParams,
} from "./doctor-migration-resources.js";
import { withPluginSetupPreparation } from "./plugin-setup-module.js";
import { withPluginSourceCaptureStorage } from "./plugin-source-capture-context.js";

export async function preparePluginDoctorSessionStoreAgentIds(
  params: PluginDoctorRegistryParams,
): Promise<string[]> {
  return await readPluginDoctorContracts({ ...params, surface: "resolveSessionStoreAgentIds" });
}

/** Keep the exact selected records through preparation and descriptor validation. */
export async function prepareLivePluginDoctorStateMigrationInventory(
  params: LiveDoctorInventoryParams & { assertCurrent?: () => void },
): Promise<PluginDoctorStateMigrationInventory> {
  return await readPluginDoctorContracts({
    ...params,
    surface: "inventory",
    artifactPreservingReadOnly: true,
  });
}

/** Inspect plugin-owned migration paths before the updater captures its recovery set. */
export async function preparePluginDoctorMigrationBackupResources(
  params: PluginDoctorMigrationResourceCollectionParams,
) {
  return await withPluginSetupPreparation(params, ({ assertCurrent }) =>
    withArtifactPreservingStateReads(() =>
      withPluginSourceCaptureStorage(
        { stateDir: params.stateDir, placement: "temporary" },
        async () => {
          const entries = await readPluginDoctorContracts({
            ...params,
            surface: "stateMigrations",
            artifactPreservingReadOnly: true,
            assertCurrent,
          });
          assertCurrent();
          return await preparePluginDoctorMigrationResources(entries, params, assertCurrent);
        },
      ),
    ),
  );
}
