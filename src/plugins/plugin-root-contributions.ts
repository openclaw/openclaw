import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolvePluginActivationStateShared } from "./config-activation-shared.js";
import { normalizePluginsConfigWithResolverCore } from "./config-normalization-shared.js";
import { resolveMemorySlotDecision } from "./config-state.js";
import { isPluginEnabledByDefaultForPlatform } from "./default-enablement.js";
import type { PluginManifestRecord } from "./manifest-registry.types.js";
import type { PluginMetadataSnapshot } from "./plugin-metadata-snapshot.types.js";
import { hasKind } from "./slots.js";

/** Select active root contributions while leaving path validation and publication to consumers. */
export function* iteratePluginRootContributions(params: {
  metadataSnapshot: Pick<PluginMetadataSnapshot, "manifestRegistry" | "normalizePluginId">;
  config?: OpenClawConfig;
  contribution: "skills" | "hooks" | "agentSkillsDir";
  /** Availability is checked after activation and before claiming a memory slot. */
  isAvailable?: (record: PluginManifestRecord) => boolean;
}): IterableIterator<{ record: PluginManifestRecord; roots: string[] }> {
  const rootsOf = (record: PluginManifestRecord) =>
    params.contribution === "agentSkillsDir"
      ? record.agentSkillsDir
        ? [record.agentSkillsDir]
        : []
      : (record[params.contribution] ?? []);
  for (const record of iterateActivePluginRecords({
    ...params,
    contributes: (candidate) => rootsOf(candidate).length > 0,
    // Skill roots honor manifest defaults; hook roots leave that activation input unset.
    enabledByDefault: params.contribution !== "hooks",
  })) {
    yield { record, roots: rootsOf(record) };
  }
}

export function* iterateActivePluginRecords(params: {
  metadataSnapshot: Pick<PluginMetadataSnapshot, "manifestRegistry" | "normalizePluginId">;
  config?: OpenClawConfig;
  contributes: (record: PluginManifestRecord) => boolean;
  enabledByDefault: boolean;
  isAvailable?: (record: PluginManifestRecord) => boolean;
}): IterableIterator<PluginManifestRecord> {
  const normalizedPlugins = normalizePluginsConfigWithResolverCore(
    params.config?.plugins,
    params.metadataSnapshot.normalizePluginId,
  );
  const memorySlot = normalizedPlugins.slots.memory;
  let selectedMemoryPluginId: string | null = null;
  for (const record of params.metadataSnapshot.manifestRegistry.plugins) {
    if (!params.contributes(record)) {
      continue;
    }
    const activationState = resolvePluginActivationStateShared({
      id: record.id,
      origin: record.origin,
      channelIds: record.channels,
      config: normalizedPlugins,
      rootConfig: params.config,
      ...(params.enabledByDefault
        ? { enabledByDefault: isPluginEnabledByDefaultForPlatform(record) }
        : {}),
    });
    if (!activationState.activated || (params.isAvailable && !params.isAvailable(record))) {
      continue;
    }
    const memoryDecision = resolveMemorySlotDecision({
      id: record.id,
      kind: record.kind,
      slot: memorySlot,
      selectedId: selectedMemoryPluginId,
    });
    if (!memoryDecision.enabled) {
      continue;
    }
    if (memoryDecision.selected && hasKind(record.kind, "memory")) {
      selectedMemoryPluginId = record.id;
    }
    yield record;
  }
}
