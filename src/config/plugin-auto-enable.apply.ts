import type { PluginManifestRegistry } from "../plugins/manifest-registry.js";
import { registerPluginMetadataProcessMemoLifecycleClear } from "../plugins/plugin-metadata-lifecycle.js";
import { withPluginSetupPreparation } from "../plugins/plugin-setup-module.js";
import { resolvePluginSetupRegistryAsync } from "../plugins/setup-registry.js";
import { freezeJsonSnapshot } from "../shared/immutable-data.js";
import {
  finishPluginAutoEnableDetection,
  planPluginAutoEnableCandidates,
} from "./plugin-auto-enable.detect.js";
import { materializePluginAutoEnableCandidatesInternal } from "./plugin-auto-enable.materialize.js";
import { resolvePluginAutoEnableManifestRegistry } from "./plugin-auto-enable.shared.js";
import type {
  PluginAutoEnableCandidate,
  PluginAutoEnableConfigCache,
  PluginAutoEnableDiscoveryCache,
  PluginAutoEnableResult,
  PluginAutoEnableRuntimePreparation,
} from "./plugin-auto-enable.types.js";
import type { OpenClawConfig } from "./types.openclaw.js";

let sameTurnApplyCache: PluginAutoEnableConfigCache | undefined;
let sameTurnApplyCacheClearScheduled = false;

registerPluginMetadataProcessMemoLifecycleClear(() => {
  sameTurnApplyCache = undefined;
});

function scheduleSameTurnApplyCacheClear(): void {
  if (sameTurnApplyCacheClearScheduled) {
    return;
  }
  sameTurnApplyCacheClearScheduled = true;
  const handle = setImmediate(() => {
    sameTurnApplyCache = undefined;
    sameTurnApplyCacheClearScheduled = false;
  });
  handle.unref?.();
}

function getOrCreateWeakMap<K extends object, ChildKey extends object, V>(
  parent: WeakMap<K, WeakMap<ChildKey, V>>,
  key: K,
): WeakMap<ChildKey, V> {
  let child = parent.get(key);
  if (!child) {
    child = new WeakMap();
    parent.set(key, child);
  }
  return child;
}

export function materializePluginAutoEnableCandidates(params: {
  config?: OpenClawConfig;
  candidates: readonly PluginAutoEnableCandidate[];
  env?: NodeJS.ProcessEnv;
  manifestRegistry?: PluginManifestRegistry;
}): PluginAutoEnableResult {
  const env = params.env ?? process.env;
  const config = params.config ?? {};
  const entries = config.plugins?.entries;
  const hasRestrictiveAllowlistWithEntries =
    Array.isArray(config.plugins?.allow) &&
    config.plugins.allow.length > 0 &&
    entries !== undefined &&
    typeof entries === "object";
  if (params.candidates.length === 0 && !hasRestrictiveAllowlistWithEntries) {
    return { config, changes: [], autoEnabledReasons: {} };
  }
  const manifestRegistry = resolvePluginAutoEnableManifestRegistry({
    config,
    env,
    manifestRegistry: params.manifestRegistry,
  });
  return materializePluginAutoEnableCandidatesInternal({
    config,
    candidates: params.candidates,
    env,
    manifestRegistry,
  });
}

type AutoEnableParams = Parameters<typeof planPluginAutoEnableCandidates>[0] & {
  runtimePreparation?: PluginAutoEnableRuntimePreparation;
};

export function applyPluginAutoEnable(params: AutoEnableParams): PluginAutoEnableResult {
  return applyAutoEnablePlan(params);
}

function applyAutoEnablePlan(
  params: AutoEnableParams,
  prepared?: ReturnType<typeof planPluginAutoEnableCandidates>,
): PluginAutoEnableResult {
  const config = params.config;
  const ambientEnvTriggers = params.ambientEnvTriggers ?? "allow";
  const env = params.env ?? process.env;
  const runtime = params.runtimePreparation;
  const capturedConfig = runtime?.capturedConfig;
  const discoveryKey = runtime?.metadataKey ?? params.discovery;
  let discoveryCache: PluginAutoEnableDiscoveryCache | undefined;
  if (config && params.manifestRegistry && discoveryKey) {
    const envCache = getOrCreateWeakMap(
      runtime?.cache ?? (sameTurnApplyCache ??= new WeakMap()),
      config,
    );
    const registryCache = getOrCreateWeakMap(envCache, runtime?.envKey ?? env);
    discoveryCache = getOrCreateWeakMap(registryCache, params.manifestRegistry);
    const cached = discoveryCache.get(discoveryKey);
    if (
      cached &&
      cached.capturedConfig === capturedConfig &&
      cached.candidates === params.discovery?.candidates &&
      cached.plugins === params.manifestRegistry.plugins &&
      cached.ambientEnvTriggers === ambientEnvTriggers
    ) {
      return cached.result;
    }
  }

  const preparationConfig = capturedConfig ?? config;
  const plan = prepared ?? planPluginAutoEnableCandidates({ ...params, config: preparationConfig });
  const result = materializePluginAutoEnableCandidates({
    config: preparationConfig,
    candidates: finishPluginAutoEnableDetection(plan),
    env: params.env,
    manifestRegistry: plan.manifestRegistry,
  });
  if (runtime) {
    if (result.config === capturedConfig) {
      result.config = config!;
    } else {
      freezeJsonSnapshot(result.config);
    }
  }
  if (discoveryCache && discoveryKey && params.manifestRegistry) {
    discoveryCache.set(discoveryKey, {
      capturedConfig,
      candidates: params.discovery?.candidates,
      plugins: params.manifestRegistry.plugins,
      ambientEnvTriggers,
      result,
    });
    if (!runtime) {
      scheduleSameTurnApplyCacheClear();
    }
  }
  return result;
}

export async function applyPluginAutoEnableAsync(
  params: AutoEnableParams & { assertCurrent?: () => void },
): Promise<PluginAutoEnableResult> {
  return withPluginSetupPreparation(
    { assertCurrent: params.assertCurrent },
    async ({ assertCurrent }) => {
      const config = params.runtimePreparation?.capturedConfig ?? params.config;
      const plan = planPluginAutoEnableCandidates({ ...params, config });
      if (plan.setup) {
        // Prepare just the probes left after manifest matching. Do not carry a same-turn
        // cache entry across the await or publish this plan against a replacement inventory.
        const plugins = plan.manifestRegistry?.plugins;
        const candidates = params.discovery?.candidates;
        const assertPlanCurrent = () => {
          assertCurrent();
          if (
            plugins !== plan.manifestRegistry?.plugins ||
            candidates !== params.discovery?.candidates
          ) {
            throw new Error("Plugin auto-enable inventory changed during setup");
          }
        };
        plan.setup.prepared = await resolvePluginSetupRegistryAsync({
          ...plan.setup,
          assertCurrent: assertPlanCurrent,
        });
        assertPlanCurrent();
      }
      return applyAutoEnablePlan(params, plan);
    },
  );
}
