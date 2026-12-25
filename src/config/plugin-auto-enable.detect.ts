import type { AmbientEnvTriggerPolicy } from "../channels/config-presence.js";
import type { PluginDiscoveryResult } from "../plugins/discovery.js";
import type { PluginManifestRegistry } from "../plugins/manifest-registry.js";
import { resolvePluginSetupAutoEnableReasons } from "../plugins/setup-registry.js";
import {
  planConfiguredPluginAutoEnable,
  resolvePluginAutoEnableReadiness,
  resolvePluginAutoEnableManifestRegistry,
} from "./plugin-auto-enable.shared.js";
import type { PluginAutoEnableCandidate } from "./plugin-auto-enable.types.js";
import type { OpenClawConfig } from "./types.openclaw.js";

type AutoEnablePlan = {
  candidates: PluginAutoEnableCandidate[];
  manifestRegistry?: PluginManifestRegistry;
  setup?: Parameters<typeof resolvePluginSetupAutoEnableReasons>[0];
};

export function detectPluginAutoEnableCandidates(
  params: Parameters<typeof planPluginAutoEnableCandidates>[0],
): PluginAutoEnableCandidate[] {
  return finishPluginAutoEnableDetection(planPluginAutoEnableCandidates(params));
}

export function finishPluginAutoEnableDetection({ candidates, setup }: AutoEnablePlan) {
  if (setup) {
    for (const { pluginId, reason } of resolvePluginSetupAutoEnableReasons(setup)) {
      candidates.push({ pluginId, kind: "setup-auto-enable", reason });
    }
  }
  return candidates;
}

export function planPluginAutoEnableCandidates(params: {
  config?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  manifestRegistry?: PluginManifestRegistry;
  discovery?: PluginDiscoveryResult;
  ambientEnvTriggers?: AmbientEnvTriggerPolicy;
}): AutoEnablePlan {
  const env = params.env ?? process.env;
  const config = params.config ?? {};
  const readiness = resolvePluginAutoEnableReadiness(
    config,
    env,
    params.discovery,
    params.ambientEnvTriggers,
  );
  if (!readiness.mayNeedAutoEnable) {
    return { candidates: [], manifestRegistry: params.manifestRegistry };
  }
  const registry = resolvePluginAutoEnableManifestRegistry({
    config,
    env,
    manifestRegistry: params.manifestRegistry,
  });
  return {
    ...planConfiguredPluginAutoEnable({
      config,
      env,
      registry,
      configuredChannelIds: readiness.configuredChannelIds,
    }),
    manifestRegistry: registry,
  };
}
