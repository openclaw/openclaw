import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import type { AmbientEnvTriggerPolicy } from "../channels/config-presence.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { collectCandidateAgentDirs, mergeSecretsRuntimeEnv } from "../secrets/runtime-fast-path.js";
import { getActiveSecretsRuntimeSnapshotState } from "../secrets/runtime-state.js";
import type { GatewayStartupPluginPlan } from "./gateway-startup-plugin-contracts.js";
import { createGatewayStartupMetadataPluginIdScope } from "./gateway-startup-plugin-metadata.js";
import { resolveGatewayStartupPluginPlanFromRegistry } from "./gateway-startup-plugin-plan.js";
import {
  resolvePluginMetadataSnapshot,
  type PluginMetadataSnapshot,
} from "./plugin-metadata-snapshot.js";
import type { PluginRegistrySnapshot } from "./plugin-registry-snapshot.js";

export function resolveChannelPluginIds(params: {
  config: OpenClawConfig;
  workspaceDir?: string;
  env: NodeJS.ProcessEnv;
}): string[] {
  return [...loadGatewayStartupPluginPlan(params).channelPluginIds];
}

type GatewayStartupPluginPlanParams = {
  config: OpenClawConfig;
  activationSourceConfig?: OpenClawConfig;
  workspaceDir?: string;
  env: NodeJS.ProcessEnv;
  index?: PluginRegistrySnapshot;
  metadataSnapshot?: PluginMetadataSnapshot;
  workerProviderIds?: readonly string[];
  preparedAuthProviderIds?: ReadonlySet<string>;
  platform?: NodeJS.Platform;
  ambientEnvTriggers?: AmbientEnvTriggerPolicy;
};

function resolvePreparedAuthProviderIds(params: {
  explicit?: ReadonlySet<string>;
  config: OpenClawConfig;
  env: NodeJS.ProcessEnv;
}): ReadonlySet<string> | undefined {
  if (params.explicit !== undefined) {
    return params.explicit;
  }
  const snapshot = getActiveSecretsRuntimeSnapshotState();
  if (
    !snapshot ||
    snapshot.authStores.length === 0 ||
    snapshot.degradedOwners?.some((owner) => owner.ownerKind === "route")
  ) {
    return undefined;
  }
  const candidateDirs = collectCandidateAgentDirs(
    params.config,
    mergeSecretsRuntimeEnv(params.env),
  );
  const loadedAgentDirs = new Set(snapshot.authStores.map((entry) => entry.agentDir));
  if (candidateDirs.some((agentDir) => !loadedAgentDirs.has(agentDir))) {
    return undefined;
  }
  const providerIds = new Set<string>();
  for (const entry of snapshot.authStores) {
    for (const profile of Object.values(entry.store.profiles)) {
      const normalized = normalizeProviderId(profile.provider);
      if (normalized) {
        providerIds.add(normalized);
      }
    }
  }
  return providerIds;
}

export function loadGatewayStartupPluginPlanWithMetadata(params: GatewayStartupPluginPlanParams): {
  plan: GatewayStartupPluginPlan;
  metadataSnapshot: PluginMetadataSnapshot;
  startupPlanMs: number;
} {
  const snapshotConfig = params.activationSourceConfig ?? params.config;
  const metadataSnapshot =
    params.metadataSnapshot ??
    resolvePluginMetadataSnapshot({
      config: snapshotConfig,
      workspaceDir: params.workspaceDir,
      env: params.env,
      allowWorkspaceScopedCurrent: params.workspaceDir === undefined,
      ...(params.index ? { index: params.index } : {}),
      pluginIdScope: createGatewayStartupMetadataPluginIdScope({
        config: params.config,
        activationSourceConfig: params.activationSourceConfig,
        env: params.env,
        workerProviderIds: params.workerProviderIds ?? [],
        platform: params.platform,
        ambientEnvTriggers: params.ambientEnvTriggers,
      }),
    });
  const startupPlanStartedAt = performance.now();
  const plan = resolveGatewayStartupPluginPlanFromRegistry({
    config: params.config,
    activationSourceConfig: params.activationSourceConfig,
    env: params.env,
    index: metadataSnapshot.index,
    manifestRegistry: metadataSnapshot.manifestRegistry,
    discovery: metadataSnapshot.discovery,
    normalizePluginId: metadataSnapshot.normalizePluginId,
    workerProviderIds: params.workerProviderIds ?? [],
    preparedAuthProviderIds: resolvePreparedAuthProviderIds({
      explicit: params.preparedAuthProviderIds,
      config: snapshotConfig,
      env: params.env,
    }),
    platform: params.platform,
    ambientEnvTriggers: params.ambientEnvTriggers,
  });
  return { plan, metadataSnapshot, startupPlanMs: performance.now() - startupPlanStartedAt };
}

export function loadGatewayStartupPluginPlan(
  params: GatewayStartupPluginPlanParams,
): GatewayStartupPluginPlan {
  return loadGatewayStartupPluginPlanWithMetadata(params).plan;
}
