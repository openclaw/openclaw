import { runtimeConfigPublication } from "../config/runtime-config-publication.js";
import type { OpenClawConfig } from "../config/types.js";
import { resolvePluginConfigObject } from "../plugins/config-state.js";
import { freezeJsonSnapshot, isDeeplyFrozenPlainData } from "../shared/immutable-data.js";

export {
  createNormalizedPluginsConfig as normalizePluginsConfig,
  resolveEffectiveEnableState,
  resolvePluginConfigObject,
} from "../plugins/config-state.js";
export { mergeDeep } from "../infra/deep-merge.js";

export function createPluginConfigParser<T>(
  pluginId: string,
  parse: (value: unknown) => T,
): (value: unknown) => T {
  const parsed = new WeakMap<object, { revision: object | undefined; value: T }>();
  return (value) => {
    if (!value || typeof value !== "object") {
      return parse(value);
    }
    const current = runtimeConfigPublication.current;
    const revision =
      current && resolvePluginConfigObject(current.config, pluginId) === value
        ? current.revision
        : undefined;
    if (!revision && !isDeeplyFrozenPlainData(value)) {
      return parse(value);
    }
    const cached = parsed.get(value);
    if (cached && cached.revision === revision) {
      return cached.value;
    }
    const result = freezeJsonSnapshot(parse(value));
    parsed.set(value, { revision, value: result });
    return result;
  };
}

export function requireRuntimeConfig(config: OpenClawConfig, context: string): OpenClawConfig {
  if (config) {
    return config;
  }
  throw new Error(
    `${context} requires a resolved runtime config. Load and resolve config at the command or gateway boundary, then pass cfg through the runtime path.`,
  );
}

export function resolveLivePluginConfigObject(
  runtimeConfigLoader: (() => OpenClawConfig | undefined) | undefined,
  pluginId: string,
  startupPluginConfig?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (typeof runtimeConfigLoader !== "function") {
    return startupPluginConfig;
  }
  return resolvePluginConfigObject(runtimeConfigLoader(), pluginId);
}
