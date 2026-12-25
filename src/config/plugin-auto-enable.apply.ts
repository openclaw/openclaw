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

function lookupAutoEnable(params: AutoEnableParams) {
  const { config, discovery, manifestRegistry, runtimePreparation: runtime } = params;
  const key = runtime?.metadataKey ?? discovery;
  if (!config || !manifestRegistry || !key) {
    return undefined;
  }
  const envCache = getOrCreateWeakMap(
    runtime?.cache ?? (sameTurnApplyCache ??= new WeakMap()),
    config,
  );
  const registryCache = getOrCreateWeakMap(envCache, runtime?.envKey ?? params.env ?? process.env);
  const entries = getOrCreateWeakMap(registryCache, manifestRegistry);
  const cached = entries.get(key);
  const result =
    cached &&
    cached.capturedConfig === runtime?.capturedConfig &&
    cached.candidates === discovery?.candidates &&
    cached.plugins === manifestRegistry.plugins &&
    cached.ambientEnvTriggers === (params.ambientEnvTriggers ?? "allow")
      ? cached.result
      : undefined;
  return { entries, key, result };
}

export function applyPluginAutoEnable(params: AutoEnableParams): PluginAutoEnableResult {
  return applyAutoEnablePlan(params, lookupAutoEnable(params));
}

function applyAutoEnablePlan(
  params: AutoEnableParams,
  cache: ReturnType<typeof lookupAutoEnable>,
  prepared?: ReturnType<typeof planPluginAutoEnableCandidates>,
): PluginAutoEnableResult {
  if (cache?.result) {
    return cache.result;
  }
  const { config, runtimePreparation: runtime } = params;
  const capturedConfig = runtime?.capturedConfig;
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
  if (cache && params.manifestRegistry) {
    cache.entries.set(cache.key, {
      capturedConfig,
      candidates: params.discovery?.candidates,
      plugins: params.manifestRegistry.plugins,
      ambientEnvTriggers: params.ambientEnvTriggers ?? "allow",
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
      let cache = lookupAutoEnable(params);
      if (cache?.result) {
        return cache.result;
      }
      const config = params.runtimePreparation?.capturedConfig ?? params.config;
      const plan = planPluginAutoEnableCandidates({ ...params, config });
      if (plan.setup) {
        // A turn or inventory may end while the worker prepares the remaining probes.
        // Check the inventory and reacquire the result cache before publication.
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
        cache = lookupAutoEnable(params);
      }
      return applyAutoEnablePlan(params, cache, plan);
    },
  );
}
