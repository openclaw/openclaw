import { vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import type { PluginDoctorStateMigration } from "../plugins/doctor-contract-module.js";

export const pluginDoctorStateMigrationEntries: {
  entries: Array<{
    pluginId: string;
    channelIds?: string[];
    trustedForDurableStores?: boolean;
    migration: PluginDoctorStateMigration;
  }>;
} = { entries: [] };

export const legacyChannelStateMigrationEntries = {
  entries: [] as Array<{ pluginId: string; migration: PluginDoctorStateMigration }>,
};

vi.mock("../plugins/doctor-contract-registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../plugins/doctor-contract-registry.js")>();
  const buildStateMigrationInventory = (params?: { config?: OpenClawConfig }) => ({
    knownPluginIds: actual.collectRelevantDoctorPluginIds(params?.config ?? {}),
    sessionStoreOwnerPluginIds: [],
    descriptors: [
      ...pluginDoctorStateMigrationEntries.entries,
      ...legacyChannelStateMigrationEntries.entries,
    ].map((entry) =>
      Object.assign(
        { pluginId: entry.pluginId, id: entry.migration.id },
        entry.migration.doctorOnly === true ? { doctorOnly: true as const } : {},
        entry.migration.phase ? { phase: entry.migration.phase } : {},
      ),
    ),
    unresolvedPluginIds: [],
  });
  return {
    ...actual,
    readPluginDoctorContracts: vi.fn(
      async (params: Parameters<typeof actual.readPluginDoctorContracts>[0]) => {
        if (params.surface === "inventory") {
          return buildStateMigrationInventory(params);
        }
        if (params.surface === "stateMigrations") {
          return [
            ...pluginDoctorStateMigrationEntries.entries,
            ...legacyChannelStateMigrationEntries.entries,
          ];
        }
        return actual.readPluginDoctorContracts(params);
      },
    ),
    resolvePluginDoctorStateMigrationInventory: vi.fn(buildStateMigrationInventory),
  };
});
