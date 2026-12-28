import { collectChannelLegacyConfigRules } from "../../../channels/plugins/legacy-config.js";
import { configFileRecoveryInputs } from "../../../config/config-env-values.js";
import { findLegacyConfigIssues } from "../../../config/legacy.js";
import type { LegacyConfigRule } from "../../../config/legacy.shared.js";
import { captureConfigReadTarget } from "../../../config/recovery-command.js";
import type {
  ConfigFileSnapshot,
  LegacyConfigIssue,
  OpenClawConfig,
} from "../../../config/types.js";
import { withPluginMetadataSnapshotScope } from "../../../plugins/current-plugin-metadata-snapshot.js";
import {
  collectDoctorConfigRepairPluginIds,
  readPluginDoctorContracts,
  type PluginDoctorConfigContracts,
} from "../../../plugins/doctor-contract-registry.js";
import { preparePluginMetadataMachineStateAsync } from "../../../plugins/installed-plugin-index-record-state.js";
import type { PluginMetadataSnapshot } from "../../../plugins/plugin-metadata-snapshot.types.js";
import { listDoctorConfiguredChannelIds } from "./configured-channel-ids.js";
import { findLegacySystemAgentOwnerIssue } from "./legacy-config-migrations.runtime.system-agent.js";

function collectPluginLegacyConfigRules(
  contracts: PluginDoctorConfigContracts,
  raw: unknown,
  touchedPaths?: ReadonlyArray<ReadonlyArray<string>>,
): LegacyConfigRule[] {
  const channelIds = new Set(listDoctorConfiguredChannelIds(raw, { configEntryPolicy: "raw" }));
  const pluginIds = collectDoctorConfigRepairPluginIds(raw, touchedPaths).filter(
    (pluginId) => !channelIds.has(pluginId),
  );
  if (pluginIds.length === 0) {
    return [];
  }
  return contracts.legacyConfigRules(pluginIds);
}

export async function findDoctorLegacyConfigIssues(
  raw: unknown,
  sourceRaw?: unknown,
  touchedPaths?: ReadonlyArray<ReadonlyArray<string>>,
): Promise<LegacyConfigIssue[]> {
  const contracts = await readPluginDoctorContracts({
    config: raw as OpenClawConfig,
    pluginIds: collectDoctorConfigRepairPluginIds(raw, touchedPaths),
    surface: "configRepair",
  });
  return findLegacyConfigIssues(raw, sourceRaw, [
    ...collectChannelLegacyConfigRules(contracts, raw, touchedPaths),
    ...collectPluginLegacyConfigRules(contracts, raw, touchedPaths),
  ]);
}

export async function addDoctorLegacyIssues(
  snapshot: ConfigFileSnapshot,
  pluginMetadataSnapshot?: PluginMetadataSnapshot,
): Promise<ConfigFileSnapshot> {
  if (!snapshot.exists) {
    return snapshot;
  }
  if (!pluginMetadataSnapshot) {
    const activatePluginState = await preparePluginMetadataMachineStateAsync({});
    activatePluginState();
  }
  const resolvedRaw = snapshot.sourceConfig ?? snapshot.config ?? {};
  const collect = async () => {
    const sourceRaw = snapshot.parsed ?? resolvedRaw;
    const file = configFileRecoveryInputs(resolvedRaw);
    const withReadTarget = captureConfigReadTarget(process.env, file.profile);
    return withReadTarget(file.port, async () => {
      const legacyIssues = await findDoctorLegacyConfigIssues(resolvedRaw, sourceRaw);
      const ownerIssue = findLegacySystemAgentOwnerIssue(
        snapshot.sourceConfigBeforeMigrations ?? resolvedRaw,
      );
      if (ownerIssue) {
        legacyIssues.push(ownerIssue);
      }
      return legacyIssues.length === 0 ? snapshot : { ...snapshot, legacyIssues };
    });
  };
  return pluginMetadataSnapshot
    ? withPluginMetadataSnapshotScope(pluginMetadataSnapshot, collect, { config: resolvedRaw })
    : collect();
}
